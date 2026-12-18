import '@/providers';

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import * as sdkModule from '@anthropic-ai/claude-agent-sdk';
import { createProviderExecutionContractCases } from '@test/helpers/providerExecutionContractRunner';
import { createProviderRecoveryTestHarness } from '@test/unit/features/chat/execution/ProviderRecoveryTestHarness';

import type {
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderInteractionPort,
  ProviderSessionConfig,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
} from '@/core/execution';
import type { McpServerManager } from '@/core/mcp/McpServerManager';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { Conversation } from '@/core/types';
import type { ClaudeWorkspaceServices } from '@/providers/claude/app/ClaudeWorkspaceServices';
import { ClaudeExecutionBackend } from '@/providers/claude/execution/ClaudeExecutionBackend';
import { ClaudeConversationHistoryService } from '@/providers/claude/history/ClaudeConversationHistoryService';
import * as historyStore from '@/providers/claude/history/ClaudeHistoryStore';
import * as claudeTurnStats from '@/providers/claude/history/ClaudeTurnStats';
import { getSDKSessionPath } from '@/providers/claude/history/sdkSessionPaths';

interface MockContextUsage {
  rawMaxTokens: number;
  totalTokens?: number;
  percentage?: number;
  model?: string;
  apiUsage?: {
    input_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  } | null;
}

const sdkMock = sdkModule as unknown as {
  getLastOptions: () => sdkModule.Options | undefined;
  getLastResponse: () => {
    interrupt: jest.Mock;
    setModel: jest.Mock;
    applyFlagSettings: jest.Mock;
    setPermissionMode: jest.Mock;
    setMcpServers: jest.Mock;
    supportedCommands: jest.Mock;
    getContextUsage: jest.Mock;
  } | null;
  getQueryCallCount: () => number;
  resetMockMessages: () => void;
  setMockMessages: (
    messages: unknown[],
    options?: { appendResult?: boolean },
  ) => void;
  setMockSupportedCommands: (
    commands: Array<{
      name: string;
      description: string;
      argumentHint?: string;
    }>,
  ) => void;
  setMockContextUsage: (
    contextUsage: MockContextUsage | null,
  ) => void;
  setMockContextUsageImplementation: (
    implementation: (() => Promise<MockContextUsage>) | null,
  ) => void;
};

function createInteractionPort(): jest.Mocked<ProviderInteractionPort> {
  return {
    requestApproval: jest.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      decision: 'allow',
    })),
    askUserQuestion: jest.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      answers: { choice: 'yes' },
    })),
    requestPlanDecision: jest.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      decision: { type: 'approve' },
    })),
    dismissInteraction: jest.fn(),
  };
}

function createHost(): ProviderHost {
  return {
    app: {
      vault: {
        adapter: {
          basePath: '/vault',
        },
      },
    },
    settings: {
      model: 'claude-sonnet-4-5',
      permissionMode: 'ask',
      effortLevel: 'medium',
      mediaFolder: 'media',
      systemPrompt: '',
      userName: '',
      loadUserClaudeSettings: false,
    },
    storage: {} as ProviderHost['storage'],
    getResolvedProviderCliPath: jest.fn().mockResolvedValue('/bin/claude'),
    getActiveEnvironmentVariables: jest.fn().mockReturnValue(''),
  } as unknown as ProviderHost;
}

function createServices(): {
  services: ClaudeWorkspaceServices;
  commandCatalog: { setCommandSnapshot: jest.Mock };
  mcpManager: jest.Mocked<McpServerManager>;
} {
  const mcpManager = {
    ensureLoaded: jest.fn().mockResolvedValue(undefined),
    extractMentions: jest.fn().mockReturnValue(new Set<string>()),
    transformMentions: jest.fn().mockImplementation((text: string) => text),
    getActiveServers: jest.fn().mockReturnValue({}),
    getDisallowedMcpTools: jest.fn().mockReturnValue([]),
    getAllDisallowedMcpTools: jest.fn().mockReturnValue([]),
  } as unknown as jest.Mocked<McpServerManager>;
  const commandCatalog = {
    setCommandSnapshot: jest.fn(),
  };
  return {
    mcpManager,
    commandCatalog,
    services: {
      mcpManager,
      pluginManager: {
        getPluginsKey: jest.fn().mockReturnValue(''),
      },
      agentManager: {
        setBuiltinAgentNames: jest.fn(),
      },
      commandCatalog,
    } as unknown as ClaudeWorkspaceServices,
  };
}

function createConfig(
  overrides: Partial<ProviderSessionConfig> = {},
): ProviderSessionConfig {
  return {
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    vaultWorkingDirectory: '/vault',
    interactionPort: createInteractionPort(),
    ...overrides,
  };
}

function createRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): ProviderExecutionRequest {
  return {
    input: [{ type: 'text', text: 'Hello' }],
    configuration: {
      systemInstructions: { kind: 'provider-default' },
      model: 'claude-sonnet-4-5',
      reasoning: 'medium',
      permissionMode: 'ask',
      enabledMcpServers: [],
    },
    toolPolicy: { kind: 'provider-default' },
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collectEvents(
  events: AsyncIterable<ProviderExecutionEvent>,
): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

describe('ClaudeExecutionBackend', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sdkMock.resetMockMessages();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('isolates a live background approval from the next turn and rejects a late grant after task removal', async () => {
    const secondStarted = createDeferred<null>();
    const remove = createDeferred<null>();
    const finish = createDeferred<null>();
    const task = { task_id: 'agent-1', run_id: 'run-1', task_type: 'local_agent', description: 'Review' };
    const level = (tasks: typeof task[]) => ({
      type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks,
    });
    let check!: sdkModule.CanUseTool;
    const factory = (params: { prompt: AsyncIterable<sdkModule.SDKUserMessage>; options: sdkModule.Options }) => {
      check = params.options.canUseTool!;
      return Object.assign(createPromptDrivenPersistentQuery(params.prompt, prompt => {
        if (prompt === 'Hello') return [
          { type: 'system', subtype: 'init', session_id: 'session-1' },
          { type: 'system', subtype: 'task_started', session_id: 'session-1', ...task, tool_use_id: 'spawn-1', is_backgrounded: true },
          level([task]), { type: 'result', subtype: 'success' },
        ];
        secondStarted.resolve(null);
        return [remove.promise, level([]), finish.promise, { type: 'result', subtype: 'success' }];
      }), { stopTask: jest.fn() });
    };
    jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce(factory as never);
    const { services } = createServices();
    const interactionPort = createInteractionPort();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig({ interactionPort }));
    const ask = (id: string) => check('Read', { file_path: 'note.md' }, {
      signal: new AbortController().signal, agentID: task.task_id, toolUseID: id, requestId: id,
    });
    try {
      await collectEvents(session.execute(createRequest()).events);
      const owner = session.getBackgroundTasks()[0].id;
      await expect(ask('between')).resolves.toMatchObject({ behavior: 'allow' });
      expect(interactionPort.requestApproval.mock.calls[0][0]).toMatchObject({ backgroundTaskId: owner });
      interactionPort.requestApproval.mockClear();
      const second = session.execute(createRequest({ input: [{ type: 'text', text: 'Continue' }] }));
      const done = collectEvents(second.events);
      await secondStarted.promise;
      await expect(ask('read')).resolves.toMatchObject({ behavior: 'allow' });
      expect(interactionPort.requestApproval.mock.calls[0][0]).toMatchObject({
        backgroundTaskId: owner, turnId: owner, nativeContext: { agentId: 'agent-1' },
      });
      interactionPort.requestApproval.mockImplementationOnce(async request => ({
        interactionId: request.interactionId, decision: 'cancel',
      }));
      await expect(ask('cancel')).resolves.toMatchObject({ behavior: 'deny', interrupt: false });
      const grant = createDeferred<null>();
      interactionPort.requestApproval.mockImplementationOnce(async request => {
        await grant.promise;
        return { interactionId: request.interactionId, decision: 'allow' };
      });
      const late = ask('late');
      remove.resolve(null);
      await waitFor(() => !session.blocksIdleRelease());
      grant.resolve(null);
      await expect(late).resolves.toMatchObject({ behavior: 'deny', interrupt: false });
      await expect(ask('ended')).resolves.toMatchObject({ behavior: 'deny', interrupt: false });
      expect(interactionPort.requestApproval).toHaveBeenCalledTimes(3);
      finish.resolve(null);
      expect(await done).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    } finally {
      remove.resolve(null);
      finish.resolve(null);
      await session.dispose();
    }
  });

  it('protects the native session only while non-ambient background tasks remain', async () => {
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig()) as any;
    const tasksChanged = (tasks: unknown[]) => ({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', uuid: 'tasks', tasks });
    const shell = { task_id: 'shell', task_type: 'local_bash', description: 'background task' };
    const notifications = jest.fn();
    session.onEvent(notifications);
    try {
      await session.handleNativeMessage(tasksChanged([{ ...shell, ambient: true }]), 1);
      expect(session.blocksIdleRelease()).toBe(false);
      await session.handleNativeMessage(tasksChanged([shell]), 1);
      expect(session.blocksIdleRelease()).toBe(true);
      expect(session.blocksStreamingFork()).toBe(true);
      expect(session.getStatus()).toBe('idle');
      await session.handleNativeMessage(tasksChanged([]), 1);
      expect(session.blocksStreamingFork()).toBe(false);
      expect(session.blocksIdleRelease()).toBe(false);
      expect(notifications).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_state_changed' }));
      await session.handleNativeMessage(tasksChanged([shell]), 1);
      const query = {};
      session.handleNativeQueryOpened(query);
      expect(session.blocksIdleRelease()).toBe(false);
      await session.handleNativeMessage(tasksChanged([shell]), 1);
      notifications.mockClear();
      session.handleNativeQueryClosed(query, { endFollows: false });
      expect(session.blocksIdleRelease()).toBe(false);
      expect(notifications).toHaveBeenCalledWith(expect.objectContaining({ type: 'session_state_changed' }));
    } finally { await session.dispose(); }
  });

  it('lists live Claude tasks and stops only the selected native task', async () => {
    const nextLevel = createDeferred<null>();
    const end = createDeferred<null>();
    const stopAck = createDeferred<void>();
    const shell = { task_id: 'shell', run_id: 'run-1', task_type: 'local_bash', description: 'Run tests' };
    const agent = { task_id: 'agent', task_type: 'local_agent', description: 'Review code', subagent_type: 'reviewer' };
    const changed = (tasks: unknown[]) => ({
      type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', uuid: 'tasks', tasks,
    });
    const query = Object.assign(createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      changed([shell, agent, { ...shell, task_id: 'watcher', ambient: true }]), nextLevel.promise,
      changed([agent, { ...shell, run_id: 'run-2' }]), end.promise,
      { type: 'result', subtype: 'success' },
    ]]), { stopTask: jest.fn(() => stopAck.promise) });
    jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig());
    const notifications = jest.fn();
    session.onEvent(notifications);
    const events = collectEvents(session.execute(createRequest()).events);
    try {
      await waitFor(() => session.blocksIdleRelease());
      const [first, second] = session.getBackgroundTasks();
      expect(session.getBackgroundTasks()).toHaveLength(2);
      expect(first).toMatchObject({ description: 'Run tests' });
      expect(second).toMatchObject({ description: 'Review code', agentType: 'reviewer' });
      const stopping = session.stopBackgroundTask(first.id);
      expect(query.stopTask).toHaveBeenCalledTimes(1);
      expect(query.stopTask).toHaveBeenCalledWith('shell');
      expect(query.interrupt).not.toHaveBeenCalled();
      expect(session.getBackgroundTasks()[0].stopping).toBe(true);
      await expect(session.stopBackgroundTask(first.id)).resolves.toBe(false);
      stopAck.resolve(undefined);
      await expect(stopping).resolves.toBe(true);
      expect(session.getBackgroundTasks()[0].stopping).toBe(true);

      notifications.mockClear();
      nextLevel.resolve(null);
      await waitFor(() => session.getBackgroundTasks().some(task => task.description === 'Run tests' && task.id !== first.id));
      expect(notifications).toHaveBeenCalledWith(expect.objectContaining({ type: 'background_tasks_changed' }));
      expect(session.getBackgroundTasks()[0]).toEqual(second);
      await expect(session.stopBackgroundTask(first.id)).resolves.toBe(false);
      expect(query.stopTask).toHaveBeenCalledTimes(1);

      query.stopTask.mockRejectedValueOnce(new Error('Stop rejected'));
      await expect(session.stopBackgroundTask(second.id)).rejects.toThrow('Stop rejected');
      expect(session.getBackgroundTasks()[0]).toEqual(second);
    } finally {
      nextLevel.resolve(null);
      end.resolve(null);
      stopAck.resolve(undefined);
      await session.dispose();
      await events;
    }
    expect(session.getBackgroundTasks()).toEqual([]);
  });

  it('publishes a Claude subagent transcript target only for the matching native run', async () => {
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig()) as any;
    const changed = (run_id: string) => ({
      type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', uuid: 'level',
      tasks: [{ task_id: 'agent-id', run_id, task_type: 'local_agent', description: 'Review code' }],
    });
    const started = (run_id: string, tool_use_id: string) => ({
      type: 'system', subtype: 'task_started', session_id: 'session-1', uuid: 'started',
      task_id: 'agent-id', run_id, task_type: 'local_agent', tool_use_id, description: 'Review code',
    });
    const notices = jest.fn();
    session.onEvent(notices);
    try {
      session.handleNativeQueryOpened({ stopTask: jest.fn() });
      await session.handleNativeMessage(changed('run-1'), 1);
      expect(session.getBackgroundTasks()[0]).not.toHaveProperty('subagentTranscript');

      notices.mockClear();
      await session.handleNativeMessage(started('run-1', 'tool-1'), 1);
      expect(session.getBackgroundTasks()[0].subagentTranscript).toEqual({
        agentId: 'agent-id', taskToolId: 'tool-1',
      });
      expect(notices).toHaveBeenCalledWith(expect.objectContaining({ type: 'background_tasks_changed' }));

      await session.handleNativeMessage(started('run-2', 'tool-2'), 1);
      await session.handleNativeMessage(started('run-1', 'tool-1'), 1);
      await session.handleNativeMessage(changed('run-2'), 1);
      expect(session.getBackgroundTasks()[0].subagentTranscript).toEqual({
        agentId: 'agent-id', taskToolId: 'tool-2',
      });
      await session.handleNativeMessage(changed('run-3'), 1);
      expect(session.getBackgroundTasks()[0]).not.toHaveProperty('subagentTranscript');
    } finally { await session.dispose(); }
  });

  it('keeps tracking the background task level after a requested turn is cancelled', async () => {
    const gate = createDeferred<null>();
    const endGate = createDeferred<null>();
    const task = { task_id: 'shell', task_type: 'local_bash', description: 'background task' };
    const changed = (tasks: unknown[]) => ({ type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', uuid: 'tasks', tasks });
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' }, changed([task]), gate.promise,
      changed([]), endGate.promise, { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig()) as any;
    const states: boolean[] = [];
    session.onEvent(() => states.push(session.blocksIdleRelease()));
    const run = session.execute(createRequest());
    const events = collectEvents(run.events);
    try {
      await waitFor(() => session.blocksIdleRelease());
      run.cancel();
      expect(session.blocksIdleRelease()).toBe(true);
      gate.resolve(null);
      await waitFor(() => !session.blocksIdleRelease());
      expect(session.blocksIdleRelease()).toBe(false);
      endGate.resolve(null);
      await query.finished;
      expect(states).toContain(false);
      expect((await events).at(-1)?.type).toBe('cancelled');
    } finally { gate.resolve(null); endGate.resolve(null); await session.dispose(); }
  });

  it('reports an error result carried by a native success frame', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'native-session' },
      { type: 'result', subtype: 'success', is_error: true, result: 'Native request failed' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig());
    const events = await collectEvents(session.execute(createRequest()).events);
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'execution_error', message: 'Native request failed' })]));
    expect(events).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'turn_completed' })]));
    await session.dispose();
  });

  it('settles a Claude background agent interrupted during the cancelled turn without publishing late output', async () => {
    const interrupted = createDeferred<null>();
    const task = { task_id: 'agent-1', run_id: 'run-1', task_type: 'local_agent', description: 'Review' };
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'system', subtype: 'task_started', session_id: 'session-1', ...task, tool_use_id: 'spawn-1', is_backgrounded: true },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [task] },
      interrupted.promise,
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Late cancelled output' }] } },
      { type: 'system', subtype: 'task_notification', session_id: 'session-1', ...task,
        tool_use_id: 'spawn-1', status: 'stopped', summary: 'Task stopped' },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1', tasks: [] },
      { type: 'result', subtype: 'success' },
      { type: 'user', uuid: 'notification', message: {
        content: '<task-notification><task-id>agent-1</task-id><status>killed</status><result>Task stopped</result></task-notification>',
      } },
      { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig());
    const notifications: ProviderSessionEvent[] = [];
    session.onEvent(event => notifications.push(event));
    const run = session.execute(createRequest());
    const output = collectEvents(run.events);
    try {
      await waitFor(() => session.blocksIdleRelease());
      run.cancel();
      interrupted.resolve(null);
      await query.finished;

      const completion = notifications.filter(event => event.type === 'async_subagent_completed');
      expect(completion).toEqual([expect.objectContaining({
        subagentId: 'agent-1', toolCallId: 'spawn-1', providerSessionId: 'session-1',
        status: 'error', result: 'Task stopped',
      })]);
      expect(notifications.filter(event => event.type === 'task_notification')).toHaveLength(1);
      expect([...(await output), ...notifications]).not.toContainEqual(expect.objectContaining({
        type: 'text_delta', text: 'Late cancelled output',
      }));
    } finally {
      interrupted.resolve(null);
      await session.dispose();
    }
  });

  it('settles only outstanding background agents when their Claude query exits', async () => {
    const exits = createDeferred<null>();
    const task = { task_id: 'agent-1', run_id: 'run-1', task_type: 'local_agent', description: 'Review' };
    const finished = { ...task, task_id: 'already-finished' };
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'system', subtype: 'task_started', session_id: 'session-1', ...task, tool_use_id: 'spawn-1', is_backgrounded: true },
      { type: 'system', subtype: 'task_started', session_id: 'session-1', ...finished, tool_use_id: 'spawn-2', is_backgrounded: true },
      { type: 'system', subtype: 'background_tasks_changed', session_id: 'session-1',
        tasks: [task, finished, { ...task, task_id: 'shell', task_type: 'local_bash' }] },
      { type: 'system', subtype: 'task_notification', session_id: 'session-1', ...finished,
        tool_use_id: 'spawn-2', status: 'completed', summary: 'Finished before exit' },
      { type: 'result', subtype: 'success' },
      exits.promise,
    ]]);
    jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig());
    const notifications: ProviderSessionEvent[] = [];
    session.onEvent(event => notifications.push(event));
    try {
      await collectEvents(session.execute(createRequest()).events);
      exits.resolve(null);
      await waitFor(() => !session.blocksIdleRelease());
      expect(notifications.filter(event => event.type === 'async_subagent_completed')).toEqual([
        expect.objectContaining({ subagentId: 'already-finished', status: 'completed' }),
        expect.objectContaining({ subagentId: 'agent-1', toolCallId: 'spawn-1', providerSessionId: 'session-1', status: 'error' }),
      ]);
      expect(notifications.filter(event => event.type === 'task_notification')).toEqual([]);
    } finally {
      exits.resolve(null);
      await session.dispose();
    }
  });

  it('reports an error in an automatic background turn without changing the completed request', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-result' },
      { type: 'result', subtype: 'success', is_error: false, result: '' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Automatic response.' }] } },
      { type: 'result', subtype: 'success', is_error: true, result: 'Background failure' },
    ]]);
    jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
      .mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));
    const events = await collectEvents(session.execute(createRequest()).events);
    await query.finished;
    expect(events).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'turn_completed' })]));
    expect(sessionEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'session_error', message: 'Background failure' }),
      expect.objectContaining({ type: 'background_turn_completed', reason: 'provider-ended' }),
    ]));
    await session.dispose();
  });

  it('creates a persistent session that normalizes SDK output and publishes commands', async () => {
    sdkMock.setMockSupportedCommands([
      { name: 'review', description: 'Review changes', argumentHint: '[path]' },
    ]);
    sdkMock.setMockMessages([
      {
        type: 'system',
        subtype: 'init',
        session_id: 'native-session',
        agents: ['Explore'],
      },
      {
        type: 'stream_event',
        parent_tool_use_id: null,
        event: {
          type: 'content_block_delta',
          delta: { type: 'text_delta', text: 'Hello' },
        },
      },
      {
        type: 'assistant',
        uuid: 'assistant-1',
        message: {
          content: [{ type: 'text', text: 'Hello' }],
        },
      },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, commandCatalog } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const run = session.execute(createRequest());
    const events = await collectEvents(run.events);

    expect(events.map(({ scope }) => scope.sequence)).toEqual(
      events.map((_, index) => index + 1),
    );
    expect(new Set(events.map(({ scope }) => (
      scope.kind === 'requested'
        ? `${scope.sessionInstanceId}:${scope.executionId}:${scope.turnId}`
        : 'unexpected'
    )))).toHaveProperty('size', 1);
    expect(events.map(({ type }) => type)).toEqual([
      'session_state_changed',
      'session_state_changed',
      'turn_started',
      'user_message_started',
      'assistant_message_started',
      'text_delta',
      'session_state_changed',
      'turn_completed',
    ]);
    expect(events.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Hello' }),
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'turn_started',
      accepted: true,
      nativeUserMessageId: expect.any(String),
    }));
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'turn_completed',
      nativeAssistantId: 'assistant-1',
    }));
    expect(session.getSnapshot()).toEqual(expect.objectContaining({
      providerId: 'claude',
      providerSessionId: 'native-session',
      status: 'idle',
      providerState: expect.objectContaining({
        providerSessionId: 'native-session',
      }),
    }));
    expect(session.getSnapshot().providerStateDeletes).toBeUndefined();
    await Promise.resolve();
    expect(commandCatalog.setCommandSnapshot).toHaveBeenCalledWith([
      {
        id: 'sdk:review',
        name: 'review',
        description: 'Review changes',
        argumentHint: '[path]',
        content: '',
        source: 'sdk',
      },
    ]);
  });

  it('uses native result usage when persistent transcript stats are not yet readable', async () => {
    jest.spyOn(claudeTurnStats, 'loadClaudeTurnStats').mockResolvedValue(undefined);
    sdkMock.setMockMessages([
      {
        type: 'system',
        subtype: 'init',
        session_id: 'native-session',
        agents: [],
      },
      {
        type: 'assistant',
        uuid: 'assistant-1',
        message: { content: [{ type: 'text', text: 'Done' }] },
      },
      {
        type: 'result',
        subtype: 'success',
        duration_ms: 2_500,
        usage: { output_tokens: 125 },
      },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), createServices().services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed',
      turnStats: { outputTokens: 125, durationMs: 2_500 },
    });
    await session.dispose();
  });

  it('replays recovery history without sending an orphaned native checkpoint', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'replacement-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          resumeCheckpoint: 'retained-history-checkpoint',
          providerState: { previousProviderSessionIds: ['invalidated-session'] },
        },
      }));

    const events = await collectEvents(session.execute(createRequest({
      conversationHistory: [
        { id: 'user-1', role: 'user', content: 'Recovery question', timestamp: 1 },
        { id: 'answer-1', role: 'assistant', content: 'Recovery answer', timestamp: 2 },
      ],
    })).events);

    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
    const options = sdkMock.getLastOptions();
    expect(options).not.toHaveProperty('resume');
    expect(options).not.toHaveProperty('resumeSessionAt');
    expect(options).not.toHaveProperty('forkSession');
    const prompt = String(mcpManager.extractMentions.mock.calls.at(-1)?.[0]);
    expect(prompt).toContain('Recovery question');
    expect(prompt).toContain('Recovery answer');
    await session.dispose();
  });

  it('resumes and materializes a pending fork without losing opaque provider state', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'forked-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerState: {
            unknownFutureField: { keep: true },
            forkSource: {
              sessionId: 'source-session',
              resumeAt: 'assistant-checkpoint',
            },
          },
        },
      }));

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      resume: 'source-session',
      resumeSessionAt: 'assistant-checkpoint',
      forkSession: true,
    }));
    const snapshot = session.getSnapshot();
    expect(snapshot.providerState).toEqual(expect.objectContaining({
      unknownFutureField: { keep: true },
      providerSessionId: 'forked-session',
    }));
    expect(snapshot.providerState).not.toHaveProperty('forkSource');
    expect(snapshot.providerStateDeletes).toEqual(['forkSource']);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.providerState)).toBe(true);
    expect(Object.isFrozen(snapshot.providerStateDeletes)).toBe(true);
    expect(() => {
      (snapshot.providerStateDeletes as string[]).push('unknownFutureField');
    }).toThrow(TypeError);
    expect(session.getSnapshot().providerStateDeletes).toEqual(['forkSource']);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session_state_changed',
      snapshot: expect.objectContaining({
        providerSessionId: 'forked-session',
        providerStateDeletes: ['forkSource'],
      }),
    }));
  });

  it('omits the Claudian system prompt when system instructions are disabled', async () => {
    sdkMock.setMockMessages([
      {
        type: 'system',
        subtype: 'init',
        session_id: 'native-session',
      },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'none' },
        model: 'claude-sonnet-4-5',
      },
    })).events);

    expect(sdkMock.getLastOptions()?.systemPrompt).toBeUndefined();
  });

  it('reports resolved prompt sections and tool filtering through the diagnostics port', async () => {
    sdkMock.setMockMessages([
      {
        type: 'system',
        subtype: 'init',
        session_id: 'native-session',
      },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const onResolved = jest.fn();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest({
      diagnostics: { onResolved },
    })).events);

    expect(onResolved).toHaveBeenCalledWith(expect.objectContaining({
      prompt: expect.objectContaining({
        source: 'provider',
        characters: expect.any(Number),
        sections: expect.arrayContaining([
          expect.objectContaining({ name: 'time-context' }),
          expect.objectContaining({ name: 'vault-context' }),
        ]),
      }),
      turnPrompt: expect.objectContaining({
        source: 'provider',
        characters: expect.any(Number),
        sections: [{ name: 'turn-prompt', characters: expect.any(Number) }],
      }),
      tools: expect.objectContaining({
        source: 'provider',
        disallowedNames: expect.any(Array),
        enabledMcpServers: [],
      }),
    }));
  });

  it('uses resumable ephemeral turns and honors passive non-persistent policy', async () => {
    const { services } = createServices();
    const backend = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services);
    const resumable = backend.createSession(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'enabled',
    }));
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'ephemeral-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });

    await collectEvents(resumable.execute(createRequest({
      configuration: {
        systemInstructions: {
          kind: 'explicit',
          instructions: 'Refine the instruction.',
        },
      },
      toolPolicy: { kind: 'passive' },
    })).events);
    await collectEvents(resumable.execute(createRequest({
      configuration: {
        systemInstructions: {
          kind: 'explicit',
          instructions: 'Continue refining.',
        },
      },
      toolPolicy: { kind: 'passive' },
    })).events);

    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      resume: 'ephemeral-session',
      tools: [],
    }));

    const oneShot = backend.createSession(createConfig({
      lifecycle: 'ephemeral',
      nativePersistence: 'disabled-if-supported',
    }));
    await collectEvents(oneShot.execute(createRequest({
      configuration: {
        systemInstructions: {
          kind: 'explicit',
          instructions: 'Generate a title.',
        },
        reasoning: null,
      },
      toolPolicy: { kind: 'passive' },
    })).events);

    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      persistSession: false,
      tools: [],
    }));
    expect(sdkMock.getLastOptions()?.thinking).toBeUndefined();
    expect(oneShot.getSnapshot().providerSessionId).toBeUndefined();
  });

  it('keeps a non-persistent auxiliary query alive across turns', async () => {
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }));
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'auxiliary-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });

    await collectEvents(session.execute(createRequest({
      toolPolicy: { kind: 'passive' },
    })).events);
    await collectEvents(session.execute(createRequest({
      input: [{ type: 'text', text: 'Continue' }],
      toolPolicy: { kind: 'passive' },
    })).events);

    expect(sdkMock.getQueryCallCount()).toBe(1);
    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      persistSession: false,
      tools: [],
    }));
    expect(session.getSnapshot().providerSessionId).toBeUndefined();
    await session.dispose();
  });

  it('maps images, structured context, MCP mentions, and explicit allow lists', async () => {
    const { services, mcpManager } = createServices();
    mcpManager.extractMentions.mockReturnValue(new Set(['mentioned']));
    mcpManager.transformMentions.mockImplementation(
      (text: string) => text.replace('@mentioned', 'MCP_RESOURCE'),
    );
    mcpManager.getActiveServers.mockReturnValue({
      mentioned: { command: 'server' },
    });
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({
      input: [
        { type: 'text', text: '@mentioned Explain this' },
        {
          type: 'image',
          image: {
            id: 'image-1',
            name: 'image.png',
            mediaType: 'image/png',
            data: 'aW1hZ2U=',
            size: 5,
            source: 'paste',
          },
        },
      ],
      context: {
        currentNote: { path: 'note.md', content: 'Note body' },
        externalContextPaths: ['/external'],
      },
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        enabledMcpServers: ['enabled'],
      },
      toolPolicy: { kind: 'allow-list', names: ['Read', 'Grep'] },
    })).events);

    expect(mcpManager.getActiveServers).toHaveBeenCalledWith(
      new Set(['mentioned', 'enabled']),
    );
    expect(sdkMock.getLastOptions()).toEqual(expect.objectContaining({
      additionalDirectories: ['/external'],
      mcpServers: { mentioned: { command: 'server' } },
      tools: ['Read', 'Grep'],
    }));
  });

  it('encodes structured context with escaped XML paths and bodies', async () => {
    const { services, mcpManager } = createServices();
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({
      context: {
        currentNote: {
          path: 'notes/"draft" & review.md',
          content: 'Before\n</current_note>\nAfter',
        },
        editorSelection: {
          mode: 'selection',
          notePath: 'notes/"draft" & review.md',
          selectedText: 'Selected',
        },
      },
    })).events);

    const prompt = String(mcpManager.extractMentions.mock.calls[0]?.[0]);
    expect(prompt).toContain(
      '<current_note path="notes/&quot;draft&quot; &amp; review.md">\n<![CDATA[Before\n</current_note>\nAfter]]>\n</current_note>',
    );
    expect(prompt).toContain(
      '<editor_selection path="notes/&quot;draft&quot; &amp; review.md">\n<![CDATA[Selected]]>',
    );
  });

  it('normalizes tools, usage, compaction, and plan-mode entry', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [
            { type: 'tool_use', id: 'plan-1', name: 'EnterPlanMode', input: {} },
          ],
          usage: { input_tokens: 10 },
        },
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'agent-1',
        message: {
          content: [
            { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'a.md' } },
          ],
        },
      },
      {
        type: 'user',
        parent_tool_use_id: 'read-1',
        tool_use_result: { content: 'done' },
        message: { content: [] },
      },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_started',
      toolCallId: 'plan-1',
      toolScope: { kind: 'main' },
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'mode_changed',
      mode: 'plan',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_started',
      toolCallId: 'read-1',
      parentToolCallId: 'agent-1',
      toolScope: { kind: 'subagent', subagentId: 'agent-1' },
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_completed',
      toolCallId: 'read-1',
    }));
    expect(events.some((event) => event.type === 'usage_updated')).toBe(false);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'context_compacted',
    }));
  });

  it('continues the requested turn after native plan-mode entry', async () => {
    const prompts: string[] = [];
    const queryFactory = jest.fn((request: {
      prompt: AsyncIterable<sdkModule.SDKUserMessage>;
    }) => createPromptDrivenPersistentQuery(request.prompt, (prompt) => {
      prompts.push(prompt);
      if (prompts.length === 1) {
        return [
          { type: 'system', subtype: 'init', session_id: 'session-1' },
          {
            type: 'assistant',
            message: {
              content: [{
                type: 'tool_use',
                id: 'plan-1',
                name: 'EnterPlanMode',
                input: {},
              }],
            },
          },
          { type: 'result', subtype: 'success' },
        ];
      }
      return [
        {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Plan continuation' }],
          },
        },
        { type: 'result', subtype: 'success' },
      ];
    }));
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(queryFactory as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      input: [{ type: 'text', text: 'Plan this change' }],
    })).events);

    expect(prompts).toEqual([
      'Plan this change',
      expect.stringContaining('Continue the current user request in plan mode.'),
    ]);
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_started',
      toolCallId: 'plan-1',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'mode_changed',
      mode: 'plan',
    }));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text_delta',
      text: 'Plan continuation',
    }));
    expect(events.filter(({ type }) => type === 'turn_completed')).toHaveLength(1);
    await session.dispose();
  });

  it('publishes authoritative per-turn usage without a context snapshot', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: {
            input_tokens: 50_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 10_000,
          },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          'claude-sonnet-4-5': { contextWindow: 200_000 },
        },
      },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest()).events);
    const usage = events.filter(event => event.type === 'usage_updated').at(-1);

    expect(usage).toEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({
        model: 'claude-sonnet-4-5',
        contextTokens: 60_000,
        contextWindow: 200_000,
        contextWindowIsAuthoritative: true,
      }),
    }));
  });

  it('publishes per-turn usage with an explicit context limit', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: {
            input_tokens: 50_000,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 10_000,
          },
        },
      },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const host = createHost();
    (host.settings as unknown as Record<string, unknown>).customContextLimits = {
      'claude-sonnet-4-5': 150_000,
    };
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(host, 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest()).events);
    const usage = events.filter(event => event.type === 'usage_updated').at(-1);

    expect(usage).toEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({
        contextTokens: 60_000,
        contextWindow: 150_000,
        contextWindowIsAuthoritative: true,
        percentage: 40,
      }),
    }));
  });

  it.skip('uses the post-turn context snapshot instead of assistant request usage', async () => {
    const getContextUsage = jest.fn()
      .mockResolvedValue({
        rawMaxTokens: 1_000_000,
        totalTokens: 49_700,
        percentage: 5,
        model: 'custom-model',
        apiUsage: {
          input_tokens: 1_000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 48_700,
        },
      });
    sdkMock.setMockContextUsageImplementation(getContextUsage);
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 250_000 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          'custom-model': { contextWindow: 200_000 },
        },
      },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);

    expect(sdkMock.getLastResponse()?.getContextUsage).toHaveBeenCalledTimes(1);
    const usageEvents = events.filter((event) => event.type === 'usage_updated');
    expect(usageEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({
        model: 'custom-model',
        contextTokens: 49_700,
        contextWindow: 1_000_000,
        contextWindowIsAuthoritative: true,
        contextUsageSnapshot: true,
        percentage: 5,
      }),
    }));
  });

  it.skip('publishes a delayed context snapshot after completing the result', async () => {
    const contextUsage = createDeferred<MockContextUsage>();
    sdkMock.setMockContextUsageImplementation(() => contextUsage.promise);
    sdkMock.setMockMessages([
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 250_000 },
        },
      },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent((event) => sessionEvents.push(event));
    const collected: ProviderExecutionEvent[] = [];
    const run = session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    }));
    const collection = (async () => {
      for await (const event of run.events) {
        collected.push(event);
      }
    })();

    await waitFor(() => sdkMock.getLastResponse()?.getContextUsage.mock.calls.length === 1);
    await collection;
    contextUsage.resolve({
      rawMaxTokens: 1_000_000,
      totalTokens: 49_700,
      percentage: 5,
      model: 'custom-model',
      apiUsage: {
        input_tokens: 1_000,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 48_700,
      },
    });
    await waitFor(() => sessionEvents.some((event) => (
      event.type === 'usage_updated'
      && event.usage.contextWindow === 1_000_000
      && event.usage.contextWindowIsAuthoritative === true
      && event.usage.contextUsageSnapshot === true
    )));
    expect(sessionEvents.filter((event) => event.type === 'usage_updated').at(-1))
      .toEqual(expect.objectContaining({
        usage: expect.objectContaining({
          contextWindow: 1_000_000,
          contextTokens: 49_700,
          percentage: 5,
        }),
      }));
  });

  it.skip('uses the current model context snapshot after a persistent model change', async () => {
    const getContextUsage = jest.fn()
      .mockResolvedValueOnce({
        rawMaxTokens: 1_000_000,
        totalTokens: 250_000,
        percentage: 25,
        model: 'custom-model-a',
        apiUsage: null,
      })
      .mockResolvedValueOnce({
        rawMaxTokens: 500_000,
        totalTokens: 50_000,
        percentage: 10,
        model: 'custom-model-b',
        apiUsage: null,
      });
    const queryFactory = jest.fn((request: {
      prompt: AsyncIterable<sdkModule.SDKUserMessage>;
    }) => {
      const query = attachContextUsage(
        createPromptDrivenPersistentQuery(request.prompt, (prompt) => (
          prompt.includes('First model')
            ? [
              { type: 'system', subtype: 'init', session_id: 'session-1' },
              {
                type: 'assistant',
                message: {
                  content: [{ type: 'text', text: 'First response' }],
                  usage: { input_tokens: 250_000 },
                },
              },
              { type: 'result', subtype: 'success' },
            ]
            : [
              {
                type: 'assistant',
                message: {
                  content: [{ type: 'text', text: 'Second response' }],
                  usage: { input_tokens: 250_000 },
                },
              },
              { type: 'result', subtype: 'success' },
            ]
        )),
        getContextUsage,
      );
      return query;
    });
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(queryFactory as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest({
      input: [{ type: 'text', text: 'First model' }],
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model-a',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);
    const secondEvents = await collectEvents(session.execute(createRequest({
      input: [{ type: 'text', text: 'Second model' }],
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model-b',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);
    expect(secondEvents).toContainEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({
        model: 'custom-model-b',
        contextTokens: 50_000,
        contextWindow: 500_000,
        contextUsageSnapshot: true,
      }),
    }));
    expect(getContextUsage).toHaveBeenCalledTimes(2);
    await session.dispose();
  });

  it.skip('uses the replacement query context snapshot', async () => {
    const staleContextUsage = createDeferred<{ rawMaxTokens: number }>();
    const replacementResultBarrier = createDeferred<null>();
    const getStaleContextUsage = jest.fn().mockResolvedValue({
      rawMaxTokens: 1_000_000,
      totalTokens: 250_000,
      percentage: 25,
      model: 'custom-model',
      apiUsage: null,
    });
    const getReplacementContextUsage = jest.fn().mockResolvedValue({
      rawMaxTokens: 500_000,
      totalTokens: 50_000,
      percentage: 10,
      model: 'custom-model',
      apiUsage: null,
    });
    const staleFactory = jest.fn((request: {
      prompt: AsyncIterable<sdkModule.SDKUserMessage>;
    }) => {
      const staleQuery = attachContextUsage(
        createPromptDrivenPersistentQuery(request.prompt, () => [
          { type: 'system', subtype: 'init', session_id: 'session-1' },
          { type: 'result', subtype: 'success' },
        ]),
        getStaleContextUsage,
      );
      return staleQuery;
    });
    const replacementFactory = jest.fn((request: {
      prompt: AsyncIterable<sdkModule.SDKUserMessage>;
    }) => {
      const replacementQuery = attachContextUsage(
        createPromptDrivenPersistentQuery(request.prompt, () => [
          { type: 'system', subtype: 'init', session_id: 'session-2' },
          {
            type: 'assistant',
            message: {
              content: [{ type: 'text', text: 'Replacement response' }],
              usage: { input_tokens: 250_000 },
            },
          },
          replacementResultBarrier.promise,
          { type: 'result', subtype: 'success' },
        ]),
        getReplacementContextUsage,
      );
      return replacementQuery;
    });
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce(staleFactory as never)
      .mockResolvedValueOnce(replacementFactory as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);
    const replacementEvents: ProviderExecutionEvent[] = [];
    const replacementRun = session.execute(createRequest({
      configuration: {
        systemInstructions: {
          kind: 'explicit',
          instructions: 'Use replacement instructions.',
        },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    }));
    const replacementCollection = (async () => {
      for await (const event of replacementRun.events) {
        replacementEvents.push(event);
      }
    })();

    replacementResultBarrier.resolve(null);
    await waitFor(() => replacementEvents.some((event) => (
      event.type === 'usage_updated'
      && event.usage.contextWindow === 500_000
    )));
    staleContextUsage.resolve({ rawMaxTokens: 1_000_000 });
    await new Promise(resolve => setImmediate(resolve));

    expect(replacementEvents).not.toContainEqual(expect.objectContaining({
      type: 'usage_updated',
      usage: expect.objectContaining({ contextWindow: 1_000_000 }),
    }));
    await replacementCollection;
    expect(getStaleContextUsage).toHaveBeenCalledTimes(1);
    expect(getReplacementContextUsage).toHaveBeenCalledTimes(1);
    await session.dispose();
  });

  it('corrects custom-model usage from result model metadata', async () => {
    sdkMock.setMockMessages([
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Hello' }],
          usage: { input_tokens: 250_000 },
        },
      },
      {
        type: 'result',
        subtype: 'success',
        modelUsage: {
          'custom-model': { contextWindow: 1_000_000 },
        },
      },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);
    expect(events.filter(event => event.type === 'usage_updated').at(-1))
      .toEqual(expect.objectContaining({
        type: 'usage_updated',
        usage: expect.objectContaining({
          model: 'custom-model',
          contextTokens: 250_000,
          contextWindow: 1_000_000,
          contextWindowIsAuthoritative: true,
        }),
      }));
  });

  it('applies result context metadata before terminating an errored turn', async () => {
    sdkMock.setMockMessages([
      {
        type: 'assistant',
        parent_tool_use_id: null,
        message: {
          content: [{ type: 'text', text: 'Partial output' }],
          usage: { input_tokens: 250_000 },
        },
      },
      {
        type: 'result',
        subtype: 'error_max_turns',
        errors: ['Hit maximum turn limit'],
        modelUsage: {
          'custom-model': { contextWindow: 1_000_000 },
        },
      },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    const events = await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'custom-model',
        reasoning: 'medium',
        permissionMode: 'ask',
      },
    })).events);

    expect(events.filter(event => event.type === 'usage_updated').at(-1))
      .toEqual(expect.objectContaining({
        type: 'usage_updated',
        usage: expect.objectContaining({
          model: 'custom-model',
          contextTokens: 250_000,
          contextWindow: 1_000_000,
          contextWindowIsAuthoritative: true,
        }),
      }));
    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      message: 'Hit maximum turn limit',
    }));
  });

  it('enforces read-only policy through both tool exposure and the native hook', async () => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const interactionPort = createInteractionPort();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        lifecycle: 'ephemeral',
        interactionPort,
      }));

    await collectEvents(session.execute(createRequest({
      toolPolicy: { kind: 'read-only' },
    })).events);

    const options = sdkMock.getLastOptions();
    expect(options?.tools).toEqual([
      'Read',
      'Grep',
      'Glob',
      'LS',
      'WebSearch',
      'WebFetch',
    ]);
    const hook = options?.hooks?.PreToolUse?.at(-1)?.hooks[0];
    await expect(hook?.({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: {},
      cwd: '/vault',
      session_id: 'session',
      transcript_path: '',
    } as never, 'tool-1', {
      signal: new AbortController().signal,
    } as never)).resolves.toEqual(expect.objectContaining({
      continue: false,
      hookSpecificOutput: expect.objectContaining({
        permissionDecision: 'deny',
      }),
    }));
    await expect(options?.canUseTool?.('Edit', {}, {
      signal: new AbortController().signal,
      toolUseID: 'tool-1',
      requestId: 'request-1',
    })).resolves.toEqual(expect.objectContaining({
      behavior: 'deny',
    }));
    expect(interactionPort.requestApproval).not.toHaveBeenCalled();
  });

  it('denies MCP tools through the native hook under passive policy', async () => {
    sdkMock.setMockMessages([
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({ lifecycle: 'ephemeral' }));

    await collectEvents(session.execute(createRequest({
      toolPolicy: { kind: 'passive' },
    })).events);

    const options = sdkMock.getLastOptions();
    expect(options?.tools).toEqual([]);
    const hook = options?.hooks?.PreToolUse?.at(-1)?.hooks[0];
    await expect(hook?.({
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__notes__search',
      tool_input: {},
      cwd: '/vault',
      session_id: 'session',
      transcript_path: '',
    } as never, 'tool-1', {
      signal: new AbortController().signal,
    } as never)).resolves.toEqual(expect.objectContaining({
      continue: false,
      hookSpecificOutput: expect.objectContaining({
        permissionDecision: 'deny',
        permissionDecisionReason: 'Passive execution: tool "mcp__notes__search" is not allowed.',
      }),
    }));
  });

  it('applies model, effort, permission, and MCP changes without replacing a compatible persistent query', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, mcpManager } = createServices();
    mcpManager.getActiveServers
      .mockReturnValueOnce({})
      .mockReturnValueOnce({
        selected: { command: 'server' },
      });
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    const query = sdkMock.getLastResponse();
    await collectEvents(session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'claude-opus-4-6',
        reasoning: 'high',
        permissionMode: 'plan',
        enabledMcpServers: ['selected'],
      },
    })).events);

    expect(sdkMock.getQueryCallCount()).toBe(1);
    expect(query?.setModel).toHaveBeenCalledWith('claude-opus-4-6');
    expect(query?.setPermissionMode).toHaveBeenCalledWith('plan');
    expect(query?.setMcpServers).toHaveBeenCalledWith(expect.objectContaining({
      selected: { command: 'server' },
      claudian_obsidian: expect.objectContaining({
        name: 'claudian_obsidian',
      }),
    }));
  });

  it('restores a model applied before a later dynamic setting fails', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services).createSession(createConfig());
    try {
      await collectEvents(session.execute(createRequest()).events);
      const query = sdkMock.getLastResponse()!;
      let nativeModel = 'claude-sonnet-4-5';
      query.setModel.mockImplementation(async (model: string) => { nativeModel = model; });
      query.applyFlagSettings.mockRejectedValueOnce(new Error('effort rejected'));
      const original = createRequest();
      const failed = await collectEvents(session.execute({ ...original, configuration: { ...original.configuration, model: 'claude-opus-4-6', reasoning: 'high' } }).events);
      expect(failed.at(-1)).toMatchObject({ type: 'execution_error' });
      expect(nativeModel).toBe('claude-opus-4-6');
      await collectEvents(session.execute(createRequest()).events);
      expect(nativeModel).toBe('claude-sonnet-4-5');
    } finally { await session.dispose(); }
  });

  it('switches Claude Code safe mode on the same persistent query', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const host = createHost();
    host.settings.providerConfigs = { claude: { safeMode: 'default' } };
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(host, 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    const query = sdkMock.getLastResponse();
    host.settings.providerConfigs = { claude: { safeMode: 'auto' } };
    await collectEvents(session.execute(createRequest()).events);

    expect(sdkMock.getQueryCallCount()).toBe(1);
    expect(sdkMock.getLastOptions()?.extraArgs).toEqual({
      'enable-auto-mode': null,
      'replay-user-messages': null,
    });
    expect(query?.setPermissionMode).toHaveBeenLastCalledWith('auto');
    await session.dispose();
  });

  it('replays canonical history only while bootstrapping a native session', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const conversationHistory = [
      { id: 'history-user', role: 'user' as const, content: 'prior question', timestamp: 1 },
      { id: 'history-assistant', role: 'assistant' as const, content: 'prior answer', timestamp: 2 },
    ];

    await collectEvents(session.execute(createRequest({
      conversationHistory,
    })).events);
    await collectEvents(session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Follow up' }],
    })).events);

    const prompts = mcpManager.extractMentions.mock.calls.map(([prompt]) => String(prompt));
    expect(prompts[0]).toContain('prior question');
    expect(prompts[0]).toContain('prior answer');
    expect(prompts[1]).toBe('Follow up');
  });

  it('replays canonical history once after confirmed SDK session amnesia', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'replacement-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'expected-session',
          providerState: { providerSessionId: 'expected-session' },
        },
      }));
    const conversationHistory = [
      { id: 'history-user', role: 'user' as const, content: 'recover this question', timestamp: 1 },
      { id: 'history-assistant', role: 'assistant' as const, content: 'recover this answer', timestamp: 2 },
    ];

    await collectEvents(session.execute(createRequest({
      conversationHistory,
    })).events);
    await collectEvents(session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'After amnesia' }],
    })).events);
    await collectEvents(session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'After recovery' }],
    })).events);

    const prompts = mcpManager.extractMentions.mock.calls.map(([prompt]) => String(prompt));
    expect(prompts[0]).toBe('Hello');
    expect(prompts[1]).toContain('recover this question');
    expect(prompts[2]).toBe('After recovery');
  });

  it('retains amnesia recovery history when cancellation wins before native handoff', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'replacement-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'expected-session',
          providerState: { providerSessionId: 'expected-session' },
        },
      }));
    const conversationHistory = [
      { id: 'history-user', role: 'user' as const, content: 'cancel recovery question', timestamp: 1 },
      { id: 'history-assistant', role: 'assistant' as const, content: 'cancel recovery answer', timestamp: 2 },
    ];
    await collectEvents(session.execute(createRequest({ conversationHistory })).events);

    const encodingBarrier = createDeferred<void>();
    mcpManager.ensureLoaded.mockImplementationOnce(() => encodingBarrier.promise);
    const cancelledRun = session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Cancelled recovery' }],
    }));
    const cancelledEvents = collectEvents(cancelledRun.events);
    await Promise.resolve();
    cancelledRun.cancel();
    encodingBarrier.resolve();
    await cancelledEvents;

    await collectEvents(session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Retry recovery' }],
    })).events);

    const prompts = mcpManager.extractMentions.mock.calls.map(([prompt]) => String(prompt));
    expect(prompts.at(-1)).toContain('cancel recovery question');
  });

  it('retains amnesia recovery history when an enqueued turn fails before acceptance', async () => {
    const failureBarrier = createDeferred<null>();
    const failedQuery = createFailingPersistentQuery(
      [failureBarrier.promise],
      new Error('Authentication failed before acceptance'),
    );
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'replacement-session' },
      { type: 'result', subtype: 'success' },
    ]]);
    const failedFactory = jest.fn(() => failedQuery);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce(failedFactory as never)
      .mockResolvedValueOnce((() => retryQuery) as never);
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'replacement-session',
          providerState: {
            historyReplayPending: true,
            providerSessionId: 'replacement-session',
          },
        },
      }));
    const conversationHistory = [
      { id: 'history-user', role: 'user' as const, content: 'retry this question', timestamp: 1 },
      { id: 'history-assistant', role: 'assistant' as const, content: 'retry this answer', timestamp: 2 },
    ];

    const failedEventsPromise = collectEvents(session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Failed recovery' }],
    })).events);
    await waitFor(() => failedFactory.mock.calls.length === 1);
    await new Promise(resolve => setImmediate(resolve));
    failureBarrier.resolve(null);
    const failedEvents = await failedEventsPromise;
    expect(failedEvents.at(-1)).toEqual(expect.objectContaining({
      category: 'authentication',
      type: 'execution_error',
    }));
    expect(failedEvents).not.toContainEqual(expect.objectContaining({
      type: 'turn_started',
    }));

    await collectEvents(session.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Retry recovery' }],
    })).events);

    const prompts = mcpManager.extractMentions.mock.calls.map(([prompt]) => String(prompt));
    expect(prompts.at(-1)).toContain('retry this question');
  });

  it('does not accept startup init before the user message is enqueued', async () => {
    const queryEndBarrier = createDeferred<null>();
    const query = createScriptedPersistentQuery([[
      {
        type: 'system',
        subtype: 'init',
        session_id: 'replacement-session',
        agents: ['general-purpose'],
      },
      queryEndBarrier.promise,
    ]]);
    let initializationInteraction: Promise<unknown> | undefined;
    const queryFactory = jest.fn((params: {
      options?: sdkModule.Options;
    }) => {
      initializationInteraction = params.options?.canUseTool?.(
        'Bash',
        { command: 'pwd' },
        {
          signal: new AbortController().signal,
          toolUseID: 'startup-tool',
          requestId: 'startup-request',
        },
      );
      return query;
    });
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(queryFactory as never);
    const { services } = createServices();
    const requestAbortController = new AbortController();
    services.agentManager.setBuiltinAgentNames = jest.fn(() => {
      requestAbortController.abort();
    });
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'replacement-session',
          providerState: {
            historyReplayPending: true,
            providerSessionId: 'replacement-session',
          },
        },
      }));

    const eventsPromise = collectEvents(session.execute(createRequest({
      conversationHistory: [
        { id: 'history-user', role: 'user', content: 'startup history question', timestamp: 1 },
        { id: 'history-assistant', role: 'assistant', content: 'startup history answer', timestamp: 2 },
      ],
      signal: requestAbortController.signal,
    })).events);
    const events = await eventsPromise;
    const interaction = await initializationInteraction;

    expect(events.at(-1)?.type).toBe('cancelled');
    expect(events).not.toContainEqual(expect.objectContaining({
      type: 'turn_started',
    }));
    expect(session.getSnapshot().providerState).toEqual(
      expect.objectContaining({ historyReplayPending: true }),
    );
    expect(interaction).toEqual(expect.objectContaining({
      behavior: 'deny',
      interrupt: true,
    }));

    queryEndBarrier.resolve(null);
    await query.finished;
    await session.dispose();
  });

  it('retains a pending fork when an enqueued turn fails before session init', async () => {
    const failureBarrier = createDeferred<null>();
    const failedQuery = createFailingPersistentQuery(
      [failureBarrier.promise],
      new Error('Authentication failed before fork init'),
    );
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'forked-session' },
      { type: 'result', subtype: 'success' },
    ]]);
    const firstFactory = jest.fn(() => failedQuery);
    const retryFactory = jest.fn(() => retryQuery);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce(firstFactory as never)
      .mockResolvedValueOnce(retryFactory as never);
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerState: {
            forkSource: {
              sessionId: 'source-session',
              resumeAt: 'assistant-checkpoint',
            },
          },
        },
      }));

    const failedEventsPromise = collectEvents(
      session.execute(createRequest()).events,
    );
    await waitFor(() => firstFactory.mock.calls.length === 1);
    await new Promise(resolve => setImmediate(resolve));
    failureBarrier.resolve(null);
    await failedEventsPromise;
    const pendingForkSnapshot = session.getSnapshot();
    expect(pendingForkSnapshot.providerSessionId).toBeUndefined();
    expect(pendingForkSnapshot.providerState).toEqual(expect.objectContaining({
      forkSource: {
        sessionId: 'source-session',
        resumeAt: 'assistant-checkpoint',
      },
    }));
    await session.dispose();

    const replacement = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          ...(pendingForkSnapshot.providerSessionId
            ? { providerSessionId: pendingForkSnapshot.providerSessionId }
            : {}),
          providerState: pendingForkSnapshot.providerState,
        },
      }));
    await collectEvents(replacement.execute(createRequest({
      conversationHistory: [
        { id: 'history-user', role: 'user', content: 'fork source question', timestamp: 1 },
        { id: 'history-assistant', role: 'assistant', content: 'fork source answer', timestamp: 2 },
      ],
      input: [{ type: 'text', text: 'Retry the fork' }],
    })).events);

    expect(retryFactory).toHaveBeenCalledWith(expect.objectContaining({
      options: expect.objectContaining({
        forkSession: true,
        resume: 'source-session',
        resumeSessionAt: 'assistant-checkpoint',
      }),
    }));
    expect(mcpManager.extractMentions.mock.calls.at(-1)?.[0]).toBe(
      'Retry the fork',
    );
  });

  it('persists amnesia recovery intent across execution-session recreation', async () => {
    sdkMock.setMockMessages([
      { type: 'system', subtype: 'init', session_id: 'replacement-session' },
      { type: 'result', subtype: 'success' },
    ], { appendResult: false });
    const { services, mcpManager } = createServices();
    const backend = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services);
    const session = backend.createSession(createConfig({
      resumeSeed: {
        providerSessionId: 'expected-session',
        providerState: { providerSessionId: 'expected-session' },
      },
    }));
    const conversationHistory = [
      { id: 'history-user', role: 'user' as const, content: 'durable recovery question', timestamp: 1 },
      { id: 'history-assistant', role: 'assistant' as const, content: 'durable recovery answer', timestamp: 2 },
    ];

    await collectEvents(session.execute(createRequest({ conversationHistory })).events);
    const amnesiacSnapshot = session.getSnapshot();
    expect(amnesiacSnapshot.providerState).toEqual(expect.objectContaining({
      historyReplayPending: true,
      providerSessionId: 'replacement-session',
    }));
    await session.dispose();

    const replacement = backend.createSession(createConfig({
      resumeSeed: {
        providerSessionId: amnesiacSnapshot.providerSessionId,
        providerState: { ...amnesiacSnapshot.providerState },
      },
    }));
    await collectEvents(replacement.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Recover after recreation' }],
    })).events);
    await collectEvents(replacement.execute(createRequest({
      conversationHistory,
      input: [{ type: 'text', text: 'Continue after recovery' }],
    })).events);

    const prompts = mcpManager.extractMentions.mock.calls.map(([prompt]) => String(prompt));
    expect(prompts.at(-2)).toContain('durable recovery question');
    expect(prompts.at(-1)).toBe('Continue after recovery');
    expect(replacement.getSnapshot().providerState).not.toHaveProperty(
      'historyReplayPending',
    );
  });

  it('invalidates a missing native session and reports the missing ID as a terminal event', async () => {
    const query = createThrowingPersistentQuery(
      new Error('No conversation found with session ID: missing-session'),
    );
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const backend = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services);
    const initialProviderState = {
      providerSessionId: 'missing-session',
      unknownFutureField: { keep: true },
    };
    const session = backend
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'missing-session',
          providerState: initialProviderState,
        },
      }));

    const events = await collectEvents(session.execute(createRequest()).events);

    expect(events.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      category: 'provider-session-missing',
      missingProviderSessionId: 'missing-session',
      recoverable: true,
    }));
    const snapshot = session.getSnapshot();
    expect(snapshot).toEqual(expect.objectContaining({
      status: 'invalidated',
      invalidation: expect.objectContaining({
        reason: 'provider-session-missing',
      }),
      providerSessionId: 'missing-session',
      providerState: {
        providerSessionId: 'missing-session',
        unknownFutureField: { keep: true },
      },
    }));
    expect(snapshot.providerStateDeletes).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({
      type: 'session_state_changed',
      snapshot: expect.objectContaining({
        status: 'invalidated',
        providerSessionId: 'missing-session',
      }),
    }));

    expect(applyProviderStateProjection(
      initialProviderState,
      snapshot,
    )).toEqual(initialProviderState);
  });

  it('resets a missing native session through the coordinator before retrying', async () => {
    const query = createThrowingPersistentQuery(
      new Error('No conversation found with session ID: missing-session'),
    );
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    jest.spyOn(historyStore, 'locateSDKSessions').mockResolvedValue(new Map([
      ['previous-session', { availability: 'unknown' }],
      ['missing-session', { availability: 'missing' }],
    ]));
    const { services } = createServices();
    const backend = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services);
    const conversation: Conversation = {
      id: 'claude-recovery',
      providerId: 'claude',
      title: 'Claude Code recovery',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: 'missing-session',
      messages: [],
      providerState: {
        previousProviderSessionIds: ['previous-session'],
        providerSessionId: 'missing-session',
      },
    };
    const historyService = new ClaudeConversationHistoryService();
    const harness = createProviderRecoveryTestHarness({
      backend,
      conversation,
      vaultWorkingDirectory: '/vault',
      configuration: createRequest().configuration,
      resolveMissingProviderSession: async (current, missingSessionId) => {
        const resolution = await historyService.resolveMissingConversationSession(
          current,
          '/vault',
          missingSessionId,
        );
        return resolution === 'delete' ? 'deleted' : resolution === 'preserve'
          ? 'preserved'
          : 'reset';
      },
    });

    await expect(harness.execute()).resolves.toMatchObject({
      missingSessionResolution: 'reset',
      status: 'missing-session',
    });
    expect(conversation.sessionId).toBeNull();
    expect(conversation.providerState).toEqual({
      previousProviderSessionIds: ['previous-session'],
    });

    await harness.coordinator.prepare();
    expect(harness.createSessionSpy).toHaveBeenCalledTimes(2);
    expect(harness.createSessionSpy.mock.calls[1]?.[0].resumeSeed).toBeUndefined();
    await harness.coordinator.dispose();
  });

  it('retains a provider-session deletion until a later native init sets the key again', async () => {
    const failedQuery = createFailingPersistentQuery([
      { type: 'system', subtype: 'init', session_id: 'stale-session' },
    ], new Error('Claude Code transport closed'));
    const recoveredQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'current-session' },
      { type: 'result', subtype: 'success' },
      new Promise<null>(() => undefined),
    ]]);
    const loadQuery = jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => failedQuery) as never)
      .mockResolvedValueOnce((() => recoveredQuery) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'stale-session',
          providerState: {
            providerSessionId: 'stale-session',
            unknownFutureField: { keep: true },
          },
        },
      }));

    const failedEvents = await collectEvents(
      session.execute(createRequest()).events,
    );

    expect(failedEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      category: 'transport',
    }));
    const invalidatedSnapshot = session.getSnapshot();
    expect(invalidatedSnapshot.providerState).toEqual({
      unknownFutureField: { keep: true },
    });
    expect(invalidatedSnapshot.providerStateDeletes).toEqual([
      'providerSessionId',
    ]);
    expect(failedEvents).toContainEqual(expect.objectContaining({
      type: 'session_state_changed',
      snapshot: expect.objectContaining({
        status: 'invalidated',
        providerStateDeletes: ['providerSessionId'],
      }),
    }));
    const repeatedSnapshot = session.getSnapshot();
    expect(repeatedSnapshot.providerStateDeletes).toEqual([
      'providerSessionId',
    ]);
    expect(repeatedSnapshot.providerStateDeletes).not.toBe(
      invalidatedSnapshot.providerStateDeletes,
    );

    await collectEvents(session.execute(createRequest()).events);

    const recoveredSnapshot = session.getSnapshot();
    expect(loadQuery).toHaveBeenCalledTimes(2);
    expect(recoveredSnapshot).toEqual(expect.objectContaining({
      status: 'idle',
      providerSessionId: 'current-session',
      providerState: {
        unknownFutureField: { keep: true },
        previousProviderSessionIds: ['stale-session'],
        providerSessionId: 'current-session',
      },
    }));
    expect(recoveredSnapshot.providerStateDeletes).toBeUndefined();
  });

  it('uses the native prompt parent for manual rewind and keeps the preceding interrupted turn on reload', async () => {
    const configDir = await mkdtemp(path.join(tmpdir(), 'claude-rewind-anchor-'));
    const host = createHost();
    jest.mocked(host.getActiveEnvironmentVariables).mockReturnValue(`CLAUDE_CONFIG_DIR=${configDir}`);
    const context = { environment: { CLAUDE_CONFIG_DIR: configDir } };
    const transcript = getSDKSessionPath('/vault', 'session-1', context);
    const records = [
      { type: 'user', uuid: 'first-prompt', parentUuid: null, message: { content: 'First prompt' } },
      { type: 'assistant', uuid: 'older-visible-reply', parentUuid: 'first-prompt', message: { content: [{ type: 'text', text: 'First reply' }] } },
      { type: 'user', uuid: 'stopped-prompt', parentUuid: 'older-visible-reply', message: { content: 'Interrupted prompt' } },
      { type: 'assistant', uuid: 'partial', parentUuid: 'stopped-prompt', message: { content: [
        { type: 'text', text: 'Partial reply' },
        { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'note.md' } },
      ] } },
      { type: 'user', uuid: 'tool-result', parentUuid: 'partial', toolUseResult: {},
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'Tool output' }] } },
      { type: 'user', uuid: 'stop-marker', parentUuid: 'tool-result', message: { content: '[Request interrupted by user]' } },
      { type: 'user', uuid: 'user-1', parentUuid: 'stop-marker', message: { content: 'Rewind target' } },
      { type: 'assistant', uuid: 'later-reply', parentUuid: 'user-1', message: { content: [{ type: 'text', text: 'Later reply' }] } },
    ];
    let finishQuery!: () => void;
    const query = createScriptedPersistentQuery([[
      new Promise<null>(resolve => { finishQuery = () => resolve(null); }),
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const backend = new ClaudeExecutionBackend(createProviderWorkerHost(host, 'claude', 'tools'), services);
    const session = backend.createSession(createConfig({ resumeSeed: { providerSessionId: 'session-1' } }));
    try {
      await mkdir(path.dirname(transcript), { recursive: true });
      await writeFile(transcript, records.map(record => JSON.stringify(record)).join('\n') + '\n');

      await expect(backend.createSession(createConfig()).previewRewind('user-1', undefined))
        .resolves.toMatchObject({ canRewind: false });
      await expect(session.rewind('missing-prompt', 'older-visible-reply'))
        .resolves.toMatchObject({ canRewind: false });
      expect(query.rewindFiles).not.toHaveBeenCalled();

      const continued = backend.createSession(createConfig({
        resumeSeed: {
          providerSessionId: 'session-1',
          providerState: { previousProviderSessionIds: ['earlier-segment'] },
        },
      }));
      try {
        await expect(continued.previewRewind('first-prompt', undefined, 'conversation'))
          .resolves.toMatchObject({ canRewind: false });
      } finally {
        await continued.dispose();
      }

      await expect(session.previewRewind('user-1', 'older-visible-reply'))
        .resolves.toMatchObject({ canRewind: true, filesChanged: [] });
      const result = await session.rewind('user-1', 'older-visible-reply');
      expect(result).toMatchObject({
        canRewind: true,
        sessionStrategy: 'checkpoint-resume',
        resumeAtMessageId: 'stop-marker',
      });
      expect(query.rewindFiles).toHaveBeenCalledWith('user-1', { dryRun: true });
      expect(query.rewindFiles).toHaveBeenCalledWith('user-1', { dryRun: undefined });
      expect('steer' in session).toBe(true);

      const reloaded = await historyStore.loadSDKSessionMessages('/vault', 'session-1', 'stop-marker', undefined, context);
      expect(reloaded.messages.map(message => message.content)).toEqual([
        'First prompt', 'First reply', 'Interrupted prompt', 'Partial reply', '[Request interrupted by user]',
      ]);
      expect(reloaded.messages[3].toolCalls).toEqual([
        expect.objectContaining({ id: 'tool-1', result: 'Tool output' }),
      ]);
    } finally {
      finishQuery();
      await session.dispose();
      await rm(configDir, { recursive: true, force: true });
    }
  });

  it('emits provider-triggered turns and async subagent completion only on the session channel', async () => {
    const query = createScriptedPersistentQuery([
      [
        { type: 'system', subtype: 'init', session_id: 'session-1' },
        { type: 'result', subtype: 'success' },
        {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Automatic result' }] },
        },
        { type: 'result', subtype: 'success' },
        {
          type: 'system',
          subtype: 'task_notification',
          session_id: 'session-1',
          task_id: 'task-1',
          tool_use_id: 'origin-turn',
          status: 'completed',
          summary: 'Subagent result',
        },
      ],
    ]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(() => {
      throw new Error('listener failure');
    });
    session.onEvent((event) => sessionEvents.push(event));

    const requested = await collectEvents(session.execute(createRequest()).events);
    await query.finished;

    expect(requested.some(({ type }) => type === 'text_delta')).toBe(false);
    expect(sessionEvents.map(({ type }) => type)).toEqual(expect.arrayContaining([
      'background_turn_started',
      'text_delta',
      'background_turn_completed',
      'async_subagent_completed',
    ]));
    expect(sessionEvents).toContainEqual(expect.objectContaining({
      type: 'async_subagent_completed',
      originatingTurnId: 'origin-turn',
      subagentId: 'task-1',
      result: 'Subagent result',
    }));
  });

  it('orders a live task notification at its native consumption boundary without duplicating completion', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'system', subtype: 'task_started', task_id: 'task-1', is_backgrounded: true },
      {
        type: 'system',
        subtype: 'task_notification',
        session_id: 'session-1',
        task_id: 'task-1',
        status: 'completed',
        summary: 'Subagent result',
      },
      { type: 'result', subtype: 'success' },
      {
        type: 'user',
        uuid: 'task-notification-echo',
        parent_tool_use_id: null,
        message: { content: '<task-notification><task-id>task-1</task-id><status>completed</status><result>Subagent result</result></task-notification>' },
      },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Automatic result' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent((event) => sessionEvents.push(event));

    await collectEvents(session.execute(createRequest()).events);
    await query.finished;

    const notifications = sessionEvents.filter(event => event.type === 'task_notification');
    expect(notifications).toHaveLength(1);
    expect(sessionEvents.map(event => event.type).indexOf('task_notification'))
      .toBeLessThan(sessionEvents.map(event => event.type).indexOf('text_delta'));
    expect(sessionEvents.filter(event => event.type === 'async_subagent_completed')).toHaveLength(1);
  });

  it('opens a selected notification turn at native init, before its first token', async () => {
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig()) as any;
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent((event: ProviderSessionEvent) => sessionEvents.push(event));
    const query = {};
    session.handleNativeQueryOpened(query);

    await session.handleNativeMessage(
      { type: 'system', subtype: 'task_started', task_id: 'task-1', is_backgrounded: true },
      1,
    );
    await session.handleNativeMessage({
      type: 'system',
      subtype: 'task_notification',
      session_id: 'session-1',
      task_id: 'task-1',
      status: 'completed',
      summary: 'Task finished',
    }, 1);
    await session.handleNativeMessage(
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      1,
    );

    expect(sessionEvents.map(event => event.type)).toContain('background_turn_started');
    expect(sessionEvents.filter(event => event.type === 'task_notification')).toEqual([]);

    await session.handleNativeMessage({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'Automatic result' }] },
    }, 1);
    expect(sessionEvents.filter(event => event.type === 'task_notification')).toEqual([
      expect.objectContaining({ content: 'Task finished' }),
    ]);
    expect(sessionEvents.filter(event => event.type === 'text_delta')).toHaveLength(1);
    await session.dispose();
  });

  it.each([false, true])('publishes a selected notification before closing its query (end follows %s)', async endFollows => {
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig()) as any;
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent((event: ProviderSessionEvent) => sessionEvents.push(event));
    const query = {};
    session.handleNativeQueryOpened(query);
    await session.handleNativeMessage(
      { type: 'system', subtype: 'task_started', task_id: 'task-1', is_backgrounded: true },
      1,
    );
    await session.handleNativeMessage({
      type: 'system',
      subtype: 'task_notification',
      session_id: 'session-1',
      task_id: 'task-1',
      status: 'completed',
      summary: 'Task finished',
    }, 1);
    await session.handleNativeMessage(
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      1,
    );

    session.handleNativeQueryClosed(query, { endFollows });
    expect(sessionEvents.filter(event => event.type === 'task_notification')).toHaveLength(1);
    expect(sessionEvents.some(event => event.type === 'background_turn_completed')).toBe(!endFollows);
    if (endFollows) session.handleNativeEnd(1);
    expect(sessionEvents.some(event => event.type === 'background_turn_completed')).toBe(true);
    await session.dispose();
  });

  it('cancels one active run, fences late output, and rejects execution after disposal', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      deferredMessage(),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const run = session.execute(createRequest());
    const eventsPromise = collectEvents(run.events);

    expect(() => session.execute(createRequest())).toThrow(
      'Claude Code execution session already has an active run',
    );
    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    run.cancel();
    releaseDeferredMessage();
    const events = await eventsPromise;

    expect(events.at(-1)?.type).toBe('cancelled');
    expect(events.some(
      (event) => event.type === 'text_delta' && event.text === 'Late output',
    )).toBe(false);
    expect(query.interrupt).toHaveBeenCalled();
    await session.dispose();
    await session.dispose();
    expect(() => session.execute(createRequest())).toThrow(
      'Claude Code execution session is disposed',
    );
  });

  it('keeps a cancelled native turn quarantined while an immediate retry is active', async () => {
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      deferredMessage(),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late cancelled output' }] },
      },
      { type: 'result', subtype: 'success' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Retry output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    releaseDeferredMessage();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Retry output' }),
    ]);
    expect(retryEvents.filter(({ type }) => type === 'turn_completed'))
      .toHaveLength(1);
    await session.dispose();
  });

  it('restarts a cancelled persistent query without swallowing the replacement run', async () => {
    const cancelledTurnBarrier = createDeferred<null>();
    const cancelledQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      cancelledTurnBarrier.promise,
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late cancelled output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Restarted retry output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const loadQuery = jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => cancelledQuery) as never)
      .mockResolvedValueOnce((() => retryQuery) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => cancelledQuery.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      configuration: {
        systemInstructions: {
          instructions: 'Use a replacement persistent query.',
          kind: 'explicit',
        },
      },
      input: [{ type: 'text', text: 'Retry with a changed restart key' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    cancelledTurnBarrier.resolve(null);
    await cancelledQuery.finished;
    await retryQuery.finished;
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(loadQuery).toHaveBeenCalledTimes(2);
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Restarted retry output' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('never submits a cancelled retry that is waiting for the prior native boundary', async () => {
    const cancelledTurnBarrier = createDeferred<null>();
    let query: ScriptedQuery | null = null;
    const queryFactory = jest.fn((request: {
      prompt: AsyncIterable<sdkModule.SDKUserMessage>;
    }) => {
      query = createPromptDrivenPersistentQuery(
        request.prompt,
        (prompt) => {
          if (prompt.includes('Turn A')) {
            return [
              { type: 'system', subtype: 'init', session_id: 'session-1' },
              cancelledTurnBarrier.promise,
              {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Late A output' }] },
              },
              { type: 'result', subtype: 'success' },
            ];
          }
          if (prompt.includes('Turn B')) {
            return [
              {
                type: 'assistant',
                message: { content: [{ type: 'text', text: 'Cancelled B executed' }] },
              },
              { type: 'result', subtype: 'success' },
            ];
          }
          return [
            {
              type: 'assistant',
              message: { content: [{ type: 'text', text: 'Turn C output' }] },
            },
            { type: 'result', subtype: 'success' },
          ];
        },
      );
      return query;
    });
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce(queryFactory as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const sessionEvents: ProviderSessionEvent[] = [];
    session.onEvent(event => sessionEvents.push(event));
    const turnA = session.execute(createRequest({
      input: [{ type: 'text', text: 'Turn A' }],
    }));
    const turnAEventsPromise = collectEvents(turnA.events);

    await waitFor(() => query?.supportedCommands.mock.calls.length === 1);
    turnA.cancel();
    const turnB = session.execute(createRequest({
      input: [{ type: 'text', text: 'Turn B must not execute' }],
    }));
    const turnBEventsPromise = collectEvents(turnB.events);
    turnB.cancel();
    const turnC = session.execute(createRequest({
      input: [{ type: 'text', text: 'Turn C' }],
    }));
    const turnCEventsPromise = collectEvents(turnC.events);

    cancelledTurnBarrier.resolve(null);
    const [turnAEvents, turnBEvents, turnCEvents] = await Promise.all([
      turnAEventsPromise,
      turnBEventsPromise,
      turnCEventsPromise,
    ]);

    expect(turnAEvents.at(-1)?.type).toBe('cancelled');
    expect(turnBEvents.at(-1)?.type).toBe('cancelled');
    expect(turnCEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Turn C output' }),
    ]);
    expect(turnCEvents.at(-1)?.type).toBe('turn_completed');
    expect(sessionEvents).not.toContainEqual(expect.objectContaining({
      text: 'Cancelled B executed',
      type: 'text_delta',
    }));
    await session.dispose();
  });

  it('releases ephemeral cancellation quarantine when the aborted cold query ends without a result', async () => {
    const cancelledQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'ephemeral-session-1' },
      deferredMessage(),
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Late ephemeral output' }] },
      },
    ]]);
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'ephemeral-session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Ephemeral retry output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => cancelledQuery) as never)
      .mockResolvedValueOnce((() => retryQuery) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig({ lifecycle: 'ephemeral' }));
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(
      () => cancelledQuery.supportedCommands.mock.calls.length > 0,
    );
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry ephemeral execution' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    releaseDeferredMessage();
    await retryQuery.finished;
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Ephemeral retry output' }),
    ]);
    expect(retryEvents.filter(({ type }) => type === 'turn_completed'))
      .toHaveLength(1);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('does not quarantine an immediate retry when cancellation happens before native handoff', async () => {
    const encodingBarrier = createDeferred<void>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Retry after local cancel' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services, mcpManager } = createServices();
    mcpManager.ensureLoaded
      .mockImplementationOnce(() => encodingBarrier.promise)
      .mockResolvedValue(undefined);
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => mcpManager.ensureLoaded.mock.calls.length === 1);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry after local cancellation' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    await query.finished;
    retryRun.cancel();
    encodingBarrier.resolve(undefined);
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Retry after local cancel' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('detaches an opened persistent query when cancellation happens before enqueue', async () => {
    const oldTerminalBarrier = createDeferred<null>();
    const updateBarrier = createDeferred<void>();
    const staleQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      { type: 'result', subtype: 'success' },
      oldTerminalBarrier.promise,
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Stale query output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    staleQuery.setModel.mockImplementationOnce(() => updateBarrier.promise);
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Fresh query output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const loadQuery = jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockResolvedValueOnce((() => staleQuery) as never)
      .mockResolvedValueOnce((() => retryQuery) as never);
    const { services, mcpManager } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());

    await collectEvents(session.execute(createRequest()).events);
    const cancelledRun = session.execute(createRequest({
      configuration: {
        systemInstructions: { kind: 'provider-default' },
        model: 'claude-opus-4-6',
      },
    }));
    const cancelledEventsPromise = collectEvents(cancelledRun.events);
    await waitFor(() => staleQuery.setModel.mock.calls.length === 1);

    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry on a fresh query' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);
    await waitFor(() => mcpManager.ensureLoaded.mock.calls.length === 3);

    oldTerminalBarrier.resolve(null);
    await staleQuery.finished;
    await new Promise(resolve => setImmediate(resolve));
    updateBarrier.resolve(undefined);
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(loadQuery).toHaveBeenCalledTimes(2);
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Fresh query output' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('does not adopt a persistent query whose loader resolves after local cancellation', async () => {
    const staleLoader = createDeferred<typeof sdkModule.query>();
    const retryLoader = createDeferred<typeof sdkModule.query>();
    const staleQuery = createIdlePersistentQuery();
    const retryQuery = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-2' },
      {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Fresh loader output' }] },
      },
      { type: 'result', subtype: 'success' },
    ]]);
    const staleFactory = jest.fn(() => staleQuery);
    const retryFactory = jest.fn(() => retryQuery);
    const loadQuery = jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    )
      .mockImplementationOnce(() => staleLoader.promise as never)
      .mockImplementationOnce(() => retryLoader.promise as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => loadQuery.mock.calls.length === 1);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry while stale loader is pending' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);
    await waitFor(() => loadQuery.mock.calls.length === 2);

    retryLoader.resolve(retryFactory as never);
    await retryQuery.finished;
    staleLoader.resolve(staleFactory as never);
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(staleFactory).not.toHaveBeenCalled();
    expect(retryFactory).toHaveBeenCalledTimes(1);
    expect(retryEvents.filter(({ type }) => type === 'text_delta')).toEqual([
      expect.objectContaining({ text: 'Fresh loader output' }),
    ]);
    expect(retryEvents.at(-1)?.type).toBe('turn_completed');
    await session.dispose();
  });

  it('fails an immediate retry when the cancelled persistent query ends without a result', async () => {
    const nativeEndBarrier = createDeferred<null>();
    const query = createScriptedPersistentQuery([[
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      nativeEndBarrier.promise,
    ]]);
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry after native end' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    nativeEndBarrier.resolve(null);
    await query.finished;
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.at(-1)).toEqual(expect.objectContaining({
      type: 'execution_error',
      recoverable: true,
    }));
    expect(session.getSnapshot().status).toBe('invalidated');
    await session.dispose();
  });

  it('fails an immediate retry when the cancelled persistent query fails without a result', async () => {
    const nativeFailureBarrier = createDeferred<null>();
    const query = createFailingPersistentQuery([
      { type: 'system', subtype: 'init', session_id: 'session-1' },
      nativeFailureBarrier.promise,
    ], new Error('Claude Code transport closed'));
    jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((() => query) as never);
    const { services } = createServices();
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    const cancelledRun = session.execute(createRequest());
    const cancelledEventsPromise = collectEvents(cancelledRun.events);

    await waitFor(() => query.supportedCommands.mock.calls.length > 0);
    cancelledRun.cancel();
    const retryRun = session.execute(createRequest({
      input: [{ type: 'text', text: 'Retry after native failure' }],
    }));
    const retryEventsPromise = collectEvents(retryRun.events);

    nativeFailureBarrier.resolve(null);
    await query.finished;
    await new Promise(resolve => setImmediate(resolve));
    retryRun.cancel();
    const [cancelledEvents, retryEvents] = await Promise.all([
      cancelledEventsPromise,
      retryEventsPromise,
    ]);

    expect(cancelledEvents.at(-1)?.type).toBe('cancelled');
    expect(retryEvents.at(-1)).toEqual(expect.objectContaining({
      category: 'transport',
      type: 'execution_error',
      recoverable: true,
    }));
    expect(session.getSnapshot().status).toBe('invalidated');
    await session.dispose();
  });
});

describe('Claude Code provider execution contract', () => {
  it.each(createProviderExecutionContractCases({
    createRequest: signal => signal ? createRequest({ signal }) : createRequest(),
    createSession: () => {
      sdkMock.setMockMessages([
        {
          type: 'system',
          subtype: 'init',
          session_id: 'contract-session',
        },
        {
          type: 'stream_event',
          parent_tool_use_id: null,
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'contract response' },
          },
        },
        {
          type: 'assistant',
          uuid: 'contract-assistant',
          message: {
            content: [{ type: 'text', text: 'contract response' }],
          },
        },
        { type: 'result', subtype: 'success' },
      ], { appendResult: false });
      const { services } = createServices();
      return new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
        .createSession(createConfig());
    },
  }))('%s', async (_name, test) => {
    expect(typeof test).toBe('function');
    await test();
  });
});

describe('ClaudeExecutionSession steering', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function startSteerableSession(
    script: (
      nextInput: () => Promise<sdkModule.SDKUserMessage>,
      keepOpen: Promise<unknown>,
    ) => AsyncGenerator<unknown>,
    config: Partial<ProviderSessionConfig> = {},
  ) {
    const keepOpen = createDeferred<unknown>();
    const { services } = createServices();
    let query: ScriptedQuery | null = null;
    const loadQuery = jest.spyOn(
      await import('@/providers/claude/loadClaudeAgentSdk'),
      'loadClaudeAgentQuery',
    ).mockResolvedValueOnce((({ prompt }: { prompt: AsyncIterable<sdkModule.SDKUserMessage> }) => {
      query = createInputDrivenQuery(prompt, nextInput => script(nextInput, keepOpen.promise));
      return query;
    }) as never);
    const session = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig(config));
    const run = session.execute(createRequest({
      input: [{ type: 'text', text: 'Refactor the parser' }],
    }));
    const events: ProviderExecutionEvent[] = [];
    const done = (async () => {
      for await (const event of run.events) events.push(event);
    })();
    return {
      session,
      run,
      events,
      done,
      loadQuery,
      getQuery: () => query,
      dispose: async () => {
        keepOpen.resolve(null);
        await session.dispose();
      },
    };
  }

  function steerRequest(text: string): ProviderExecutionRequest {
    return createRequest({ input: [{ type: 'text', text }] });
  }

  it('folds a steer into the live run after replay acknowledges delivery', async () => {
    const observedSteer = createDeferred<sdkModule.SDKUserMessage>();
    const { session, events, done, dispose } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield replayOf(prompt);
      yield assistantText('assistant-1', 'Working on the parser.');
      const steer = await nextInput();
      observedSteer.resolve(steer);
      yield replayOf(steer);
      yield assistantText('assistant-2', 'Using tabs instead.');
      yield successResult([prompt.uuid!, steer.uuid!], 0);
      await keepOpen;
    });

    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      const acceptance = session.steer(steerRequest('Use tabs instead'));
      const steer = await observedSteer.promise;
      await expect(acceptance).resolves.toBe(true);
      await done;

      expect(steer.priority).toBe('next');
      expect(getNativePromptText(steer)).toBe('Use tabs instead');
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
      expect(events).toContainEqual(expect.objectContaining({
        type: 'user_message_started',
        content: 'Use tabs instead',
        nativeUserMessageId: steer.uuid,
      }));
      expect(events).toContainEqual(expect.objectContaining({
        type: 'assistant_message_started',
        nativeAssistantId: 'assistant-2',
      }));
    } finally {
      await dispose();
    }
  });

  it.each([0, 1])('keeps a late steer in its requested run with queue count %i', async queuedCount => {
    const { session, events, done, dispose } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      if (queuedCount === 0) yield { type: 'system', subtype: 'session_state_changed', state: 'running' };
      yield replayOf(prompt);
      yield assistantText('assistant-1', 'Parser refactored.');
      const steer = await nextInput();
      yield successResult([prompt.uuid!], queuedCount);
      yield replayOf(steer);
      yield assistantText('assistant-2', 'Added tests too.');
      yield successResult([steer.uuid!], 0);
      await keepOpen;
    });

    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Add tests too'))).resolves.toBe(true);
      await done;
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: 'turn_completed',
        nativeAssistantId: 'assistant-2',
      });
      expect(session.getStatus()).toBe('idle');
    } finally {
      await dispose();
    }
  });

  it('waits for idle before rejecting an undelivered steer and completes the owned run once', async () => {
    const resultSeen = createDeferred<unknown>();
    const releaseIdle = createDeferred<unknown>();
    const { session, events, done, dispose } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield { type: 'system', subtype: 'session_state_changed', state: 'running' };
      yield assistantText('assistant-1', 'Working.');
      await nextInput();
      yield successResult([prompt.uuid!], 0);
      resultSeen.resolve(null);
      await releaseIdle.promise;
      yield { type: 'system', subtype: 'session_state_changed', state: 'idle' };
      await keepOpen;
    });
    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      const acceptance = session.steer(steerRequest('Not delivered')).then(
        value => value, (error: Error) => error,
      );
      await resultSeen.promise;
      expect(session.getStatus()).toBe('executing');
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(0);
      releaseIdle.resolve(null);
      expect(await acceptance).toEqual(expect.objectContaining({ message: expect.stringContaining('before the steer was delivered') }));
      await done;
      expect(events.filter(event => event.type === 'turn_completed')).toHaveLength(1);
      expect(session.getStatus()).toBe('idle');
    } finally {
      releaseIdle.resolve(null);
      await dispose();
    }
  });

  it.each(['none', 'singular', 'consumption-list'] as const)(
    'confirms steer delivery on an error result only with a consumption list (%s)', async echo => {
      const { session, events, done, dispose } = await startSteerableSession(async function* (nextInput, keepOpen) {
        await nextInput();
        yield { type: 'system', subtype: 'init', session_id: 'session-1' };
        yield assistantText('assistant-1', 'Working.');
        const steer = await nextInput();
        yield {
          ...successResult([], 0) as Record<string, unknown>, subtype: 'error_during_execution', is_error: true,
          errors: ['Synthetic native failure'],
          ...(echo === 'singular' ? { user_message_uuid: steer.uuid } : {}),
          ...(echo === 'consumption-list' ? { user_message_uuids: [steer.uuid] } : {}),
        };
        await keepOpen;
      });
      try {
        await waitFor(() => events.some(event => event.type === 'text_delta'));
        const acceptance = session.steer(steerRequest('Be brief')).then(
          value => value, (error: Error) => error,
        );
        await done;
        const outcome = await acceptance;
        expect(outcome instanceof Error ? outcome.message : outcome).toBe(echo === 'consumption-list'
          ? true : 'Claude Code run ended before the steer was delivered.');
        expect(events.filter(event => event.type === 'execution_error')).toHaveLength(1);
      } finally {
        await dispose();
      }
    },
  );

  it('accepts a steer when a result confirms consumption without replay', async () => {
    const { session, events, done, dispose } = await startSteerableSession(async function* (nextInput, keepOpen) {
      const prompt = await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield assistantText('assistant-1', 'Working.');
      const steer = await nextInput();
      yield successResult([prompt.uuid!, steer.uuid!], 0);
      await keepOpen;
    });

    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      await expect(session.steer(steerRequest('Be brief'))).resolves.toBe(true);
      await done;
      expect(events.at(-1)?.type).toBe('turn_completed');
    } finally {
      await dispose();
    }
  });

  it('rejects a steer whose delivery is still unknown when the run is cancelled', async () => {
    const queued = createDeferred<sdkModule.SDKUserMessage>();
    const { session, run, events, done, getQuery, dispose } = await startSteerableSession(async function* (nextInput, keepOpen) {
      await nextInput();
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      yield assistantText('assistant-1', 'Working.');
      queued.resolve(await nextInput());
      await keepOpen;
    });

    try {
      await waitFor(() => events.some(event => event.type === 'text_delta'));
      const acceptance = session.steer(steerRequest('Stop after this'));
      await queued.promise;
      run.cancel();

      await expect(acceptance).rejects.toThrow('before the steer was delivered');
      await done;
      expect(events.at(-1)?.type).toBe('cancelled');
      expect(getQuery()?.interrupt).toHaveBeenCalled();
    } finally {
      await dispose();
    }
  });

  it('declines steering without an active native turn', async () => {
    const { services } = createServices();
    const idle = new ClaudeExecutionBackend(createProviderWorkerHost(createHost(), 'claude', 'tools'), services)
      .createSession(createConfig());
    await expect(idle.steer(steerRequest('Too early'))).resolves.toBe(false);
    await idle.dispose();
  });
});

let deferredRelease: (() => void) | null = null;

function deferredMessage(): Promise<null> {
  return new Promise((resolve) => {
    deferredRelease = () => resolve(null);
  });
}

function releaseDeferredMessage(): void {
  deferredRelease?.();
  deferredRelease = null;
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((innerResolve) => {
    resolve = innerResolve;
  });
  return { promise, resolve };
}

function applyProviderStateProjection(
  current: Readonly<Record<string, unknown>>,
  snapshot: ProviderSessionSnapshot,
): Record<string, unknown> {
  const projected: Record<string, unknown> = { ...current };
  for (const key of snapshot.providerStateDeletes ?? []) {
    delete projected[key];
  }
  Object.assign(projected, snapshot.providerState ?? {});
  return projected;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
  throw new Error('Timed out waiting for condition');
}

function createScriptedPersistentQuery(
  turns: Array<Array<unknown | Promise<unknown>>>,
): ScriptedQuery {
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const query = (async function* () {
    try {
      for (const turn of turns) {
        for (const message of turn) {
          const resolved = await message;
          if (resolved !== null) {
            yield resolved;
          }
        }
      }
    } finally {
      resolveFinished();
    }
  })();
  return attachQueryMethods(query, finished);
}

function createFailingPersistentQuery(
  messages: Array<unknown | Promise<unknown>>,
  error: Error,
): ScriptedQuery {
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const query = (async function* () {
    try {
      for (const message of messages) {
        const resolved = await message;
        if (resolved !== null) {
          yield resolved;
        }
      }
      throw error;
    } finally {
      resolveFinished();
    }
  })();
  return attachQueryMethods(query, finished);
}

function createPromptDrivenPersistentQuery(
  prompt: AsyncIterable<sdkModule.SDKUserMessage>,
  resolveTurn: (
    promptText: string,
  ) => Array<unknown | Promise<unknown>>,
): ScriptedQuery {
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const query = (async function* () {
    try {
      for await (const message of prompt) {
        for (const event of resolveTurn(getNativePromptText(message))) {
          const resolved = await event;
          if (resolved !== null) {
            yield resolved;
          }
        }
      }
    } finally {
      resolveFinished();
    }
  })();
  return attachQueryMethods(query, finished);
}

function createInputDrivenQuery(
  prompt: AsyncIterable<sdkModule.SDKUserMessage>,
  script: (nextInput: () => Promise<sdkModule.SDKUserMessage>) => AsyncGenerator<unknown>,
): ScriptedQuery {
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const input = prompt[Symbol.asyncIterator]();
  const nextInput = async (): Promise<sdkModule.SDKUserMessage> => {
    const next = await input.next();
    if (next.done) throw new Error('Native input closed');
    return next.value;
  };
  const query = (async function* () {
    try {
      yield* script(nextInput);
    } finally {
      resolveFinished();
    }
  })();
  return attachQueryMethods(query, finished);
}

function replayOf(message: sdkModule.SDKUserMessage): unknown {
  return { ...message, isReplay: true, session_id: 'session-1' };
}

function assistantText(uuid: string, text: string): unknown {
  return {
    type: 'assistant',
    uuid,
    parent_tool_use_id: null,
    message: { content: [{ type: 'text', text }] },
  };
}

function successResult(userMessageIds: string[], queuedTurnCount: number): unknown {
  return {
    type: 'result',
    subtype: 'success',
    duration_ms: 100,
    duration_api_ms: 100,
    is_error: false,
    num_turns: 1,
    result: '',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: { output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
    errors: [],
    user_message_uuids: userMessageIds,
    queued_turn_count: queuedTurnCount,
    uuid: '00000000-0000-4000-8000-000000000099',
    session_id: 'session-1',
  };
}

function getNativePromptText(message: sdkModule.SDKUserMessage): string {
  const content = message.message.content;
  if (typeof content === 'string') return content;
  return content
    .filter((block): block is { type: 'text'; text: string } => (
      block.type === 'text'
    ))
    .map(block => block.text)
    .join('\n');
}

type ScriptedQuery = AsyncGenerator<unknown> & {
  interrupt: jest.Mock;
  setModel: jest.Mock;
  setPermissionMode: jest.Mock;
  setMcpServers: jest.Mock;
  applyFlagSettings: jest.Mock;
  supportedCommands: jest.Mock;
  rewindFiles: jest.Mock;
  finished: Promise<void>;
};

type ContextAwareScriptedQuery = ScriptedQuery & {
  getContextUsage: jest.Mock;
};

function attachContextUsage(
  query: ScriptedQuery,
  getContextUsage: jest.Mock,
): ContextAwareScriptedQuery {
  return Object.assign(query, { getContextUsage });
}

function attachQueryMethods(
  query: AsyncGenerator<unknown>,
  finished: Promise<void>,
): ScriptedQuery {
  return Object.assign(query, {
    interrupt: jest.fn().mockResolvedValue(undefined),
    setModel: jest.fn().mockResolvedValue(undefined),
    setPermissionMode: jest.fn().mockResolvedValue(undefined),
    setMcpServers: jest.fn().mockResolvedValue({ added: [], removed: [], errors: {} }),
    applyFlagSettings: jest.fn().mockResolvedValue(undefined),
    supportedCommands: jest.fn().mockResolvedValue([]),
    rewindFiles: jest.fn().mockResolvedValue({ canRewind: true, filesChanged: [] }),
    finished,
  });
}

function createThrowingPersistentQuery(error: Error): ReturnType<
  typeof createScriptedPersistentQuery
> {
  const throwing = (async function* () {
    await Promise.reject(error);
    yield undefined;
  })();
  return attachQueryMethods(throwing, Promise.resolve());
}

function createIdlePersistentQuery(): ReturnType<
  typeof createScriptedPersistentQuery
> {
  const idle = (async function* () {
    await new Promise<void>(() => undefined);
    yield undefined;
  })();
  return attachQueryMethods(
    idle,
    new Promise<void>(() => undefined),
  );
}
