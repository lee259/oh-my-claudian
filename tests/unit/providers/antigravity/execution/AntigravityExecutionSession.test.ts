/** @jest-environment jsdom */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  ProviderApprovalInteractionRequest,
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderInteractionPort,
  ProviderSessionConfig,
  ProviderSessionEvent,
} from '@/core/execution';
import * as ProcessProbe from '@/core/process/ProcessProbe';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { ACPRequestPermissionRequest } from '@/providers/acp';

if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = value => JSON.parse(JSON.stringify(value)) as typeof value;
}

let mockHome: string | undefined;
let mockVersion = '1.5.25';
const mockNativeConnections: Array<{
  cancels: number;
  emit(update: Record<string, unknown>): void;
  finishPrompt(response?: Record<string, unknown>): void;
  options: {
    requestPermission(request: ACPRequestPermissionRequest): Promise<unknown>;
  };
  prompts: number;
  lastPrompt?: unknown;
  requestPermission(request: ACPRequestPermissionRequest): Promise<unknown>;
}> = [];

jest.mock('@/providers/antigravity/execution/AntigravityNativeConnection', () => {
  class MockAntigravityNativeConnection {
    readonly launch: { command: string; env: Record<string, string>; cwd: string };
    private readonly closeListeners = new Set<() => void>();
    private readonly notificationListeners = new Set<(notification: {
      sessionId: string;
      update: Record<string, unknown>;
    }) => void>();
    private promptResolve: ((response: Record<string, unknown>) => void) | null = null;
    prompts = 0;
    cancels = 0;

    constructor(readonly options: {
      requestPermission(request: ACPRequestPermissionRequest): Promise<unknown>;
    }) {
      this.launch = { command: 'agy', cwd: '/vault', env: mockHome ? { HOME: mockHome, USERPROFILE: mockHome } : {} };
      mockNativeConnections.push(this);
    }

    async initialize() { return { agentInfo: { version: mockVersion } }; }
    async newSession(): Promise<Record<string, unknown>> {
      return { configOptions: [], models: null, sessionId: 'session-1' };
    }
    async resumeSession(): Promise<Record<string, unknown>> {
      return { configOptions: [], models: null };
    }
    async setConfigOption(): Promise<Record<string, unknown>> {
      return { configOptions: [] };
    }
    lastPrompt?: unknown;
    prompt({ prompt }: { prompt: unknown }): Promise<Record<string, unknown>> {
      this.lastPrompt = prompt;
      this.prompts += 1;
      return new Promise(resolve => { this.promptResolve = resolve; });
    }
    cancel(): void {
      this.cancels += 1;
      this.promptResolve?.({ stopReason: 'cancelled' });
    }
    isAlive(): boolean {
      return true;
    }
    onClose(listener: () => void): () => void {
      this.closeListeners.add(listener);
      return () => this.closeListeners.delete(listener);
    }
    onNotification(listener: (notification: {
      sessionId: string;
      update: Record<string, unknown>;
    }) => void): () => void {
      this.notificationListeners.add(listener);
      return () => this.notificationListeners.delete(listener);
    }
    async shutdown(): Promise<void> {
      for (const listener of this.closeListeners) listener();
    }
    emit(update: Record<string, unknown>): void {
      for (const listener of this.notificationListeners) {
        listener({ sessionId: 'session-1', update });
      }
    }
    finishPrompt(response: Record<string, unknown> = { stopReason: 'end_turn' }): void {
      this.promptResolve?.(response);
    }
    requestPermission(request: ACPRequestPermissionRequest): Promise<unknown> {
      return this.options.requestPermission(request);
    }
  }

  return {
    ANTIGRAVITY_ACP_ARGS: ['acp'],
    AntigravityNativeConnection: MockAntigravityNativeConnection,
  };
});

jest.mock('@/providers/antigravity/runtime/AntigravityExecutionContext', () => ({
  resolveAntigravityLaunchSpec: jest.fn(async () => ({
    command: 'agy',
    cwd: '/vault',
    env: {},
  })),
}));

jest.mock('@/providers/antigravity/runtime/AntigravityAgentFiles', () => ({
  ANTIGRAVITY_INLINE_EDIT_TOOLS: ['read_file', 'search_web'],
  prepareAntigravityAgentFile: jest.fn(async () => undefined),
}));

import {
  AntigravityExecutionSession,
  type AntigravityExecutionSessionOptions,
} from '@/providers/antigravity/execution/AntigravityExecutionSession';
import { resolveAntigravityLaunchSpec } from '@/providers/antigravity/runtime/AntigravityExecutionContext';

function createInteractionPort() {
  return {
    askUserQuestion: jest.fn(),
    dismissInteraction: jest.fn(),
    requestApproval: jest.fn(async (request: ProviderApprovalInteractionRequest) => ({
      decision: 'allow' as const,
      interactionId: request.interactionId,
    })),
    requestPlanDecision: jest.fn(async request => ({
      decision: null,
      interactionId: request.interactionId,
    })),
  } satisfies ProviderInteractionPort;
}

function createSession(
  options: AntigravityExecutionSessionOptions = {},
  configOverrides: Partial<ProviderSessionConfig> = {},
) {
  const host = {
    clientVersion: 'test',
    config: {},
    environmentText: '',
    resolveCliPath: async () => '/usr/local/bin/agy',
    selection: { referencedModelIds: [] },
    workingDirectory: '/vault',
  } satisfies ProviderRuntimeHost;
  const interactionPort = createInteractionPort();
  const config = {
    interactionPort,
    lifecycle: 'persistent',
    nativePersistence: 'enabled',
    vaultWorkingDirectory: '/vault',
    ...configOverrides,
  } satisfies ProviderSessionConfig;
  return {
    interactionPort,
    session: new AntigravityExecutionSession(host, config, options),
  };
}

function request(text = 'hello'): ProviderExecutionRequest {
  return {
    configuration: {
      permissionMode: 'normal',
      systemInstructions: { instructions: 'Be exact.', kind: 'explicit', purpose: 'main' },
    },
    input: [{ text, type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
  };
}

function titleRequest(): ProviderExecutionRequest {
  return {
    ...request('title'),
    configuration: {
      permissionMode: 'normal',
      systemInstructions: { instructions: 'Title only.', kind: 'explicit', purpose: 'title' },
    },
    toolPolicy: { kind: 'passive' },
  };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let index = 0; index < 20; index += 1) {
    if (predicate()) return;
    await new Promise(resolve => { setTimeout(resolve, 0); });
  }
  throw new Error('Condition was not reached.');
}

async function collect(events: AsyncIterable<ProviderExecutionEvent>): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

describe('AntigravityExecutionSession agy 1.5.10 streaming', () => {
  beforeEach(() => {
    mockNativeConnections.length = 0;
    mockVersion = '1.5.25';
  });

  it.each(['failed', 'completed'])('releases only the approval whose native call is %s', async status => {
    mockVersion = '1.6.0';
    const { session, interactionPort } = createSession();
    const release: Array<() => void> = [];
    interactionPort.requestApproval.mockImplementation(approval => new Promise(resolve => {
      release.push(() => resolve({ decision: 'allow', interactionId: approval.interactionId }));
    }));
    const events = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    const peer = mockNativeConnections[0];
    const [expired, sibling] = ['sub-1:call-1', 'sub-2:call-1'].map(toolCallId => {
      const toolCall = { kind: 'execute' as const, title: 'Run command', toolCallId };
      peer.emit({ ...toolCall, sessionUpdate: 'tool_call', status: 'pending' });
      return peer.requestPermission({
        sessionId: 'session-1', toolCall,
        options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
      });
    });
    const update = { sessionUpdate: 'tool_call_update', toolCallId: 'sub-1:call-1' };
    peer.emit({ ...update, status: 'in_progress' });
    expect(interactionPort.dismissInteraction).not.toHaveBeenCalled();
    peer.emit({ ...update, status });
    peer.emit({ ...update, status });
    expect(interactionPort.dismissInteraction.mock.calls).toEqual([
      [interactionPort.requestApproval.mock.calls[0][0].interactionId, 'native-rejected'],
    ]);
    // A UI that ignores abort must not block the native permission response.
    await expect(expired).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
    release.forEach(approve => approve());
    await expect(sibling).resolves.toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    peer.finishPrompt();
    await events;
    await session.dispose();
  });

  it('binds the live user id only when agy accepts the first prompt', async () => {
    mockVersion = '1.5.31';
    const { session } = createSession();
    const events = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    expect(await events).toContainEqual(expect.objectContaining({
      type: 'turn_started', accepted: true, nativeUserMessageId: 'session-1:0:user',
    }));
    await session.dispose();
  });

  it('blocks rewind during an active turn without cancelling it', async () => {
    mockVersion = '1.5.31';
    const { session } = createSession();
    const events = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    expect((await session.rewind('session-1:0:user', undefined, 'conversation')).canRewind).toBe(false);
    expect(mockNativeConnections[0].cancels).toBe(0);
    mockNativeConnections[0].finishPrompt();
    await events;
    await session.dispose();
  });

  it('uses the final reply step to identify the next live prompt', async () => {
    mockVersion = '1.5.31';
    const { session } = createSession();
    const first = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    const native = mockNativeConnections[0];
    native.emit({ sessionUpdate: 'agent_message_chunk', messageId: 'step-3', content: { type: 'text', text: 'Done' } });
    native.finishPrompt();
    await first;
    const next = collect(session.execute(request('follow up')).events);
    await until(() => native.prompts === 2);
    native.finishPrompt();
    expect(await next).toContainEqual(expect.objectContaining({ type: 'turn_started', nativeUserMessageId: 'session-1:4:user' }));
    await session.dispose();
  });

  it('rejects rewind when an automatic reply is streaming', async () => {
    mockVersion = '1.5.31';
    const { session } = createSession();
    const first = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    const native = mockNativeConnections[0];
    native.finishPrompt();
    await first;
    native.emit({ sessionUpdate: 'agent_message_chunk', messageId: 'step-5', content: { type: 'text', text: 'Later' } });
    expect(session.blocksIdleRelease()).toBe(true);
    expect((await session.rewind('session-1:0:user', undefined)).canRewind).toBe(false);
    expect(native.cancels).toBe(0);
    await session.dispose();
  });

  it('marks a completed compact without any usage reports as pending', async () => {
    const { session } = createSession();
    try {
      const events = collect(session.execute(request('/compact')).events);
      await until(() => mockNativeConnections[0]?.prompts === 1);
      mockNativeConnections[0].finishPrompt();
      expect(await events).toContainEqual(expect.objectContaining({
        type: 'usage_updated', usage: expect.objectContaining({ contextPendingAfterCompaction: true }),
      }));
    } finally {
      await session.dispose();
    }
  });

  it.each([
    { fresh: true, messageId: 'step-3' },
    { fresh: false, messageId: 'step-3' },
    { fresh: true, messageId: undefined },
    { fresh: false, messageId: undefined },
  ])('counts only usage after a native checkpoint (fresh: $fresh, id: $messageId)', async ({ fresh, messageId }) => {
    mockHome = mkdtempSync(join(tmpdir(), 'agy-compact-'));
    const dir = join(mockHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(join(dir, 'session-1.db'));
    const { session } = createSession();
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER); INSERT INTO steps VALUES (0,14,3),(2,23,3)');
      const events = collect(session.execute(request('/compact continue')).events);
      await until(() => mockNativeConnections[0]?.prompts === 1);
      const native = mockNativeConnections[0];
      native.emit({ sessionUpdate: 'usage_update', size: 1000, used: 900 });
      native.emit({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: 'After' } });
      if (fresh) native.emit({ sessionUpdate: 'usage_update', size: 1000, used: 120 });
      native.finishPrompt({ stopReason: 'end_turn', usage: { totalTokens: 1020 } });
      const output = await events;
      expect(output.filter(event => event.type === 'context_compacted')).toHaveLength(1);
      const latest = output.filter(event => event.type === 'usage_updated').at(-1);
      expect(Boolean(latest?.usage.contextPendingAfterCompaction)).toBe(!fresh);
      expect(output.filter(event => event.type === 'usage_updated').at(-1)).toMatchObject({ usage: { contextTokens: fresh ? 120 : 0 } });
    } finally {
      await session.dispose();
      db.close();
      rmSync(mockHome, { recursive: true, force: true });
      mockHome = undefined;
    }
  });

  it('uses the last native step as the checkpoint without splitting a multi-step reply', async () => {
    mockVersion = '1.5.31';
    const { session } = createSession();
    const events = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    for (const messageId of ['step-1', 'step-3']) {
      mockNativeConnections[0].emit({
        content: { text: 'Part', type: 'text' }, messageId, sessionUpdate: 'agent_message_chunk',
      });
    }
    mockNativeConnections[0].finishPrompt();
    const output = await events;
    expect(output.filter(event => event.type === 'assistant_message_started')).toHaveLength(1);
    expect(output.at(-1)).toMatchObject({ type: 'turn_completed', nativeAssistantId: 'step-3' });
    expect(session.getSnapshot().providerState).toMatchObject({ checkpointForks: true });
    await session.dispose();
  });

  it.each([
    ['1.5.31', '/usage', '/usage'],
    ['1.6.1', '/usage ', '/usage'],
    ['1.5.25', '/usage', expect.stringContaining('Sample.md')],
    ['1.5.31', '/usage details', expect.stringContaining('Sample.md')],
  ] as const)('handles %s input "%s" with attached context', async (version, input, expectedText) => {
    mockVersion = version;
    const { session } = createSession();
    const events = collect(session.execute({
      ...request(input),
      context: { currentNote: { path: 'Sample.md' }, contextFiles: ['Sample.md'] },
      conversationHistory: [{ id: 'old', timestamp: 0, role: 'user', content: 'previous' }],
    }).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    const peer = mockNativeConnections[0];
    peer.finishPrompt();
    await events;
    await session.dispose();
    expect(peer.lastPrompt).toEqual([{
      type: 'text', text: expectedText,
    }]);
  });

  it('bounds cold replay and keeps the current prompt outside the history budget', async () => {
    const { session } = createSession();
    const onResolved = jest.fn();
    const run = session.execute({
      ...request('current request'),
      diagnostics: { onResolved },
      conversationHistory: [
        { id: 'old', timestamp: 0, role: 'user', content: 'old'.repeat(20_000) },
        { id: 'new', timestamp: 1, role: 'user', content: 'latest' },
      ],
    });
    const events = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    const peer = mockNativeConnections[0];
    peer.finishPrompt();
    await events;
    await session.dispose();
    expect(peer.lastPrompt).toEqual([{
      type: 'text', text: '[Earlier conversation omitted due to context budget.]\n\nUser: latest\n\nUser: current request',
    }]);
    expect(onResolved).toHaveBeenCalledWith({ historyReplay: expect.objectContaining({ omittedTurns: 1 }) });
  });

  it('streams the prompt reply without waiting for an echo', async () => {
    const { session } = createSession();
    const run = session.execute(request());
    const events = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);

    mockNativeConnections[0].emit({
      content: { text: 'Direct reply', type: 'text' },
      messageId: 'assistant-1',
      sessionUpdate: 'agent_message_chunk',
    });
    mockNativeConnections[0].finishPrompt();

    expect(await events).toContainEqual(expect.objectContaining({
      text: 'Direct reply',
      type: 'text_delta',
    }));
    await session.dispose();
  });

  it('streams late output as one background turn and closes it after usage settles', async () => {
    const { session } = createSession();
    const background: ProviderSessionEvent[] = [];
    session.onEvent(event => {
      if (event.scope.kind === 'background') background.push(event);
    });
    const run = session.execute(request());
    const completed = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    await completed;

    jest.useFakeTimers();
    try {
      mockNativeConnections[0].emit({
        content: { text: 'Late reply', type: 'text' },
        messageId: 'late-1',
        sessionUpdate: 'agent_message_chunk',
      });
      mockNativeConnections[0].emit({ sessionUpdate: 'usage_update', size: 1_000, used: 100 });

      expect(background.map(event => event.type)).toEqual([
        'background_turn_started',
        'assistant_message_started',
        'text_delta',
        'usage_updated',
      ]);
      jest.advanceTimersByTime(1_000);
      expect(background.at(-1)).toMatchObject({
        reason: 'completed',
        type: 'background_turn_completed',
      });
    } finally {
      jest.useRealTimers();
      await session.dispose();
    }
  });

  it('admits the next prompt after a background approval expires', async () => {
    const { session, interactionPort } = createSession();
    const first = collect(session.execute(request()).events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    const peer = mockNativeConnections[0];
    peer.finishPrompt();
    await first;

    jest.useFakeTimers();
    try {
      interactionPort.requestApproval.mockImplementation(() => new Promise(() => {}));
      const toolCall = { title: 'Background command', toolCallId: 'background:1' };
      peer.emit({ ...toolCall, sessionUpdate: 'tool_call', status: 'pending' });
      const pending = peer.requestPermission({
        sessionId: 'session-1', toolCall,
        options: [{ kind: 'allow_once', name: 'Allow', optionId: 'allow' }],
      });
      expect(interactionPort.requestApproval).toHaveBeenCalledTimes(1);
      const next = collect(session.execute(request('next')).events);
      peer.emit({ ...toolCall, sessionUpdate: 'tool_call_update', status: 'failed' });
      await expect(pending).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
      peer.emit({ sessionUpdate: 'usage_update', used: 100, size: 1_000 });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(peer.prompts).toBe(2);
      peer.finishPrompt();
      await next;
    } finally {
      jest.useRealTimers();
      await session.dispose();
    }
  });

  it('routes a late approval to the background turn under the last run policy', async () => {
    const { interactionPort, session } = createSession();
    const run = session.execute(request());
    const completed = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    await completed;

    const started = await new Promise<ProviderSessionEvent>(resolve => {
      const unsubscribe = session.onEvent(event => {
        if (event.type !== 'background_turn_started') return;
        unsubscribe();
        resolve(event);
      });
      mockNativeConnections[0].emit({
        kind: 'edit',
        name: 'write_file',
        rawInput: { Content: 'x', Path: 'note.md' },
        sessionUpdate: 'tool_call',
        status: 'pending',
        title: 'Write note.md',
        toolCallId: 'late-write',
      });
    });

    expect(started.scope.kind).toBe('background');
    const response = await mockNativeConnections[0].requestPermission({
      options: [
        { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
        { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
      ],
      sessionId: 'session-1',
      toolCall: {
        kind: 'edit',
        name: 'write_file',
        title: 'Write note.md',
        toolCallId: 'late-write',
      } as ACPRequestPermissionRequest['toolCall'],
    });

    expect(response).toEqual({ outcome: { optionId: 'allow', outcome: 'selected' } });
    expect(interactionPort.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'Write',
        turnId: started.scope.kind === 'background' ? started.scope.turnId : undefined,
      }),
      expect.any(AbortSignal),
    );
    await session.dispose();
  });

  it('stops late work between runs and ignores the calls its cancel ends', async () => {
    const { session } = createSession();
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => {
      if (event.scope.kind === 'background') events.push(event);
    });
    const first = session.execute(request());
    const firstEvents = collect(first.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    await firstEvents;

    mockNativeConnections[0].emit({
      content: { text: 'Late reply', type: 'text' },
      messageId: 'late-stop',
      sessionUpdate: 'agent_message_chunk',
    });
    session.cancel();

    expect(mockNativeConnections[0].cancels).toBe(1);
    expect(events.at(-1)).toMatchObject({
      reason: 'interrupted',
      type: 'background_turn_completed',
    });
    const starts = events.filter(event => event.type === 'background_turn_started').length;

    mockNativeConnections[0].emit({
      sessionUpdate: 'tool_call_update',
      status: 'failed',
      toolCallId: 'cancelled-command',
    });
    expect(events.filter(event => event.type === 'background_turn_started')).toHaveLength(starts);
    await session.dispose();
  });

  it('keeps a cancelled run\'s late call failure in the stopped turn', async () => {
    const { session } = createSession();
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => {
      if (event.scope.kind === 'background') events.push(event);
    });
    const run = session.execute(request());
    const runEvents = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].emit({
      name: 'run_command',
      rawInput: { CommandLine: 'sleep 5' },
      sessionUpdate: 'tool_call',
      status: 'in_progress',
      toolCallId: 'run-command',
    });

    session.cancel();
    await runEvents;
    expect(mockNativeConnections[0].cancels).toBe(1);

    // agy reports the call its cancel ended after the prompt settles; it belongs to the stopped turn.
    mockNativeConnections[0].emit({
      sessionUpdate: 'tool_call_update',
      status: 'failed',
      toolCallId: 'run-command',
    });
    expect(events.filter(event => event.type === 'background_turn_started')).toHaveLength(0);
    await session.dispose();
  });

  it('holds the next prompt until the late reply closes', async () => {
    const { session } = createSession();
    const first = session.execute(request());
    const firstEvents = collect(first.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    await firstEvents;

    jest.useFakeTimers();
    try {
      mockNativeConnections[0].emit({
        content: { text: 'Late part', type: 'text' },
        messageId: 'late-hold',
        sessionUpdate: 'agent_message_chunk',
      });
      const second = session.execute(request('next'));
      const secondEvents = collect(second.events);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockNativeConnections[0].prompts).toBe(1);

      mockNativeConnections[0].emit({ sessionUpdate: 'usage_update', size: 1_000, used: 200 });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(mockNativeConnections[0].prompts).toBe(2);

      mockNativeConnections[0].finishPrompt();
      await secondEvents;
    } finally {
      jest.useRealTimers();
      await session.dispose();
    }
  });

  it('never opens a background turn for an auxiliary session', async () => {
    const { session } = createSession();
    const events: ProviderSessionEvent[] = [];
    session.onEvent(event => {
      if (event.scope.kind === 'background') events.push(event);
    });
    const run = session.execute(titleRequest());
    const completed = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    await completed;

    mockNativeConnections[0].emit({
      content: { text: 'Late reply', type: 'text' },
      messageId: 'auxiliary-late',
      sessionUpdate: 'agent_message_chunk',
    });
    expect(events).toEqual([]);
    await session.dispose();
  });

  it('authorizes Obsidian workspace tools for the late reply and revokes them when it closes', async () => {
    const allowed: string[][] = [];
    const bridge = {
      createConnection: jest.fn(async () => ({ endpoint: 'http://127.0.0.1', token: 'token-1' })),
      releaseConnection: jest.fn(),
      setAllowedOperations: jest.fn((_token: string, operations: readonly string[]) => {
        allowed.push([...operations]);
      }),
    };
    const { session } = createSession({ obsidianWorkspaceToolBridge: bridge });
    const run = session.execute(request());
    const completed = collect(run.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    expect(bridge.createConnection).toHaveBeenCalledWith({ 'antigravity/alwaysLoad': true });
    mockNativeConnections[0].finishPrompt();
    await completed;
    expect(allowed.at(-1)).toEqual([]);

    jest.useFakeTimers();
    try {
      mockNativeConnections[0].emit({
        content: { text: 'Late reply with tools', type: 'text' },
        messageId: 'late-tools',
        sessionUpdate: 'agent_message_chunk',
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(allowed.at(-1)?.length).toBeGreaterThan(0);

      mockNativeConnections[0].emit({ sessionUpdate: 'usage_update', size: 1_000, used: 200 });
      await jest.advanceTimersByTimeAsync(1_000);
      expect(allowed.at(-1)).toEqual([]);
    } finally {
      jest.useRealTimers();
      await session.dispose();
    }
  });

  it('keeps one agy process across YOLO switches and never passes the skip-permissions flag', async () => {
    const launchSpec = resolveAntigravityLaunchSpec as jest.MockedFunction<typeof resolveAntigravityLaunchSpec>;
    launchSpec.mockClear();
    const { session } = createSession();
    for (const [index, permissionMode] of (['yolo', 'normal', 'yolo'] as const).entries()) {
      const run = session.execute({
        ...request(`turn ${index}`),
        configuration: { ...request().configuration, permissionMode },
      });
      const events = collect(run.events);
      await until(() => mockNativeConnections[0]?.prompts === index + 1);
      mockNativeConnections[0].finishPrompt();
      await events;
    }

    expect(mockNativeConnections).toHaveLength(1);
    expect(launchSpec.mock.calls.map(([, args]) => args)).toEqual([['acp']]);
    await session.dispose();
  });

  it('decides agy\'s own reply under the run it follows while a YOLO run waits, then auto-approves in YOLO', async () => {
    const { interactionPort, session } = createSession();
    (interactionPort.requestApproval as jest.Mock).mockImplementation(
      async (approval: ProviderApprovalInteractionRequest) => ({
        decision: 'deny', interactionId: approval.interactionId,
      }),
    );
    const first = session.execute(request());
    const firstEvents = collect(first.events);
    await until(() => mockNativeConnections[0]?.prompts === 1);
    mockNativeConnections[0].finishPrompt();
    await firstEvents;

    jest.useFakeTimers();
    try {
      const write = {
        kind: 'edit',
        name: 'write_file',
        rawInput: { Content: 'x', Path: 'a.md' },
        sessionUpdate: 'tool_call',
        status: 'pending',
        title: 'Write a.md',
        toolCallId: 'bg-write',
      };
      mockNativeConnections[0].emit(write);
      await jest.advanceTimersByTimeAsync(0);

      // The YOLO prompt waits for agy's own reply, so the reply still runs under the Ask run agy last ran.
      const second = session.execute({
        ...request('Meanwhile'),
        configuration: { ...request().configuration, permissionMode: 'yolo' },
      });
      const secondEvents = collect(second.events);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockNativeConnections[0].prompts).toBe(1);

      await expect(mockNativeConnections[0].requestPermission({
        options: [
          { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
          { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
        ],
        sessionId: 'session-1',
        toolCall: { kind: 'edit', name: 'write_file', title: 'Write a.md', toolCallId: 'bg-write' } as ACPRequestPermissionRequest['toolCall'],
      })).resolves.toEqual({ outcome: { optionId: 'reject', outcome: 'selected' } });
      expect(interactionPort.requestApproval).toHaveBeenCalledTimes(1);

      mockNativeConnections[0].emit({ ...write, sessionUpdate: 'tool_call_update', status: 'failed' });
      await jest.advanceTimersByTimeAsync(1_000);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockNativeConnections[0].prompts).toBe(2);

      // Only once the prompt reached agy does the YOLO policy decide, and Claudian approves it itself.
      await expect(mockNativeConnections[0].requestPermission({
        options: [
          { kind: 'allow_once', name: 'Allow', optionId: 'allow' },
          { kind: 'reject_once', name: 'Deny', optionId: 'reject' },
        ],
        sessionId: 'session-1',
        toolCall: { kind: 'edit', name: 'write_file', title: 'Write b.md', toolCallId: 'run-write' } as ACPRequestPermissionRequest['toolCall'],
      })).resolves.toEqual({ outcome: { optionId: 'allow', outcome: 'selected' } });
      expect(interactionPort.requestApproval).toHaveBeenCalledTimes(1);

      mockNativeConnections[0].finishPrompt();
      await secondEvents;
    } finally {
      jest.useRealTimers();
      await session.dispose();
    }
  });

  it('leaves resumed sessions untouched when an ephemeral owner is disposed', async () => {
    const probeSpy = jest.spyOn(ProcessProbe, 'runProcessProbe').mockResolvedValue('');
    const { session } = createSession({}, {
      lifecycle: 'ephemeral',
      nativePersistence: 'provider-default',
      resumeSeed: { providerSessionId: 'existing-session' },
    });
    try {
      const done = collect(session.execute(request()).events);
      await until(() => mockNativeConnections[0]?.prompts === 1);
      mockNativeConnections[0].finishPrompt();
      await done;
      await session.dispose();
      expect(probeSpy).not.toHaveBeenCalled();
    } finally {
      probeSpy.mockRestore();
    }
  });

  it('cleans up temporary sessions created with disabled-if-supported persistence on dispose', async () => {
    const probeSpy = jest.spyOn(ProcessProbe, 'runProcessProbe').mockResolvedValue('');
    try {
      const { session } = createSession({}, {
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      });
      const run = session.execute(request('Generate title'));
      const done = collect(run.events);
      await until(() => mockNativeConnections[0]?.prompts === 1);
      mockNativeConnections[0].finishPrompt();
      await done;

      expect(probeSpy).not.toHaveBeenCalled();
      await session.dispose();
      expect(probeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          args: ['conversations', 'clean', '--yes', 'session-1'],
          command: 'agy',
          cwd: '/vault',
        }),
        5_000,
      );
    } finally {
      probeSpy.mockRestore();
    }
  });

  it('includes external context folder paths in the prompt context', async () => {
    const { session } = createSession();
    try {
      const run = session.execute({
        ...request('这里'),
        context: {
          externalContextPaths: ['/Users/lee/Desktop/project/gameRecallRechargeGift'],
        },
      });
      const done = collect(run.events);
      await until(() => mockNativeConnections[0]?.prompts === 1);
      const sentBlocks = mockNativeConnections[0].lastPrompt as Array<{ type: string; text?: string }>;
      expect(sentBlocks[0]?.text).toContain('这里');
      expect(sentBlocks[0]?.text).toContain('<context_files>');
      expect(sentBlocks[0]?.text).toContain('/Users/lee/Desktop/project/gameRecallRechargeGift');
      mockNativeConnections[0].finishPrompt();
      await done;
    } finally {
      await session.dispose();
    }
  });

  it('tracks live subagents and background commands via getBackgroundTasks and emits background_tasks_changed', async () => {
    const { session } = createSession();
    const events: string[] = [];
    const unsubscribe = session.onEvent(event => { events.push(event.type); });
    try {
      const run = session.execute(request('Run benchmark'));
      const done = collect(run.events);
      await until(() => mockNativeConnections[0]?.prompts === 1);

      mockNativeConnections[0].emit({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-subagent',
        name: 'invoke_subagent',
        rawInput: { Role: 'Benchmark Worker', TypeName: 'research' },
      });
      mockNativeConnections[0].emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-subagent',
        name: 'invoke_subagent',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Created the following subagent:\n{"conversationId":"child-1"}' } }],
      });
      mockNativeConnections[0].emit({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-cmd',
        name: 'run_command',
        rawInput: { CommandLine: 'pnpm test', toolSummary: 'Run test suite' },
      });
      mockNativeConnections[0].emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-cmd',
        name: 'run_command',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: session-1/task-99' } }],
      });
      mockNativeConnections[0].emit({
        sessionUpdate: 'tool_call',
        toolCallId: 'call-daemon',
        name: 'run_command',
        rawInput: { CommandLine: 'pnpm dev', toolSummary: 'Dev server', IsDaemon: true },
      });

      expect(session.getBackgroundTasks()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          id: 'call-subagent',
          description: 'Benchmark Worker',
          agentType: 'research',
          subagentTranscript: { agentId: 'child-1', taskToolId: 'call-subagent' },
        }),
        expect.objectContaining({
          id: 'call-cmd',
          description: 'Run test suite',
        }),
        expect.objectContaining({
          id: 'call-daemon',
          description: 'Dev server',
        }),
      ]));
      expect(events).toContain('background_tasks_changed');

      mockNativeConnections[0].finishPrompt();
      await done;

      // Turn-scoped subagents and non-daemon commands clear when the turn settles; daemons persist.
      expect(session.getBackgroundTasks()).toEqual([
        expect.objectContaining({ id: 'call-daemon', description: 'Dev server' }),
      ]);
      expect(session.blocksIdleRelease()).toBe(true);
    } finally {
      unsubscribe();
      await session.dispose();
    }
  });
});
