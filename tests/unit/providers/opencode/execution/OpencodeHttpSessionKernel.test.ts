const mockRequest = jest.fn();
const mockSubscribe = jest.fn();
const mockWaitForActivation = jest.fn();
const mockDispose = jest.fn();
const mockClientConstructor = jest.fn();
jest.mock('@/providers/opencode/http/OpencodeHttpClient', () => ({
  OpencodeHttpClient: class {
    constructor(...args: unknown[]) {
      mockClientConstructor(...args);
    }

    request = mockRequest;
    subscribe = mockSubscribe;
    waitForActivation = mockWaitForActivation;
    dispose = mockDispose;
  },
  OpencodeHttpError: class extends Error {
    constructor(readonly status: number, message: string) {
      super(message);
    }
  },
  isRecord: (value: unknown): value is Record<string, unknown> => (
    value !== null && typeof value === 'object' && !Array.isArray(value)
  ),
}));

jest.mock('@/providers/opencode/runtime/OpencodeLaunchArtifacts', () => ({
  prepareOpencodeLaunchArtifacts: jest.fn().mockResolvedValue({
    configPath: '/vault/.claudian/opencode/config.json',
    configContent: '{}',
    webPolicyPreserved: true,
    databasePath: '/vault/.claudian/opencode/opencode.db',
  }),
}));

import { OpencodeHttpSessionKernel } from '@/providers/opencode/execution/OpencodeHttpSessionKernel';

describe('OpencodeHttpSessionKernel', () => {
  let emitEvent: ((event: { type: string; data: Record<string, unknown> }) => void) | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    emitEvent = undefined;
    mockSubscribe.mockImplementation(async (onEvent: typeof emitEvent) => { emitEvent = onEvent; });
    mockRequest.mockImplementation(async (route: string) => {
      if (route === '/api/model') {
        return {
          data: [{
            enabled: true,
            id: 'mimo-v2.6-flash-free',
            name: 'MiMo-V2.6-Flash Free',
            providerID: 'opencode',
            variants: [],
          }],
        };
      }
      if (route === '/api/command') return { data: [{ name: 'init' }] };
      if (route === '/api/agent') return { data: [
        { mode: 'primary', name: 'Build' },
        { mode: 'primary', name: 'Plan' },
      ] };
      if (route === '/api/session') return { data: { id: 'ses_test' } };
      return undefined;
    });
  });

  describe('background tasks', () => {
    const jobList = '/api/experimental/job?sessionID=ses_test&descendants=true&status=running';
    const shell = { id: 'sh/a', kind: 'shell', sessionID: 'ses_test', status: 'running', command: 'sleep 45' };
    const agent = { id: 'ses_child', kind: 'subagent', sessionID: 'ses_test', status: 'running', description: 'Inspect notes', agent: 'General' };
    const descendant = { id: 'sh_child', kind: 'shell', sessionID: 'ses_child', status: 'running', command: 'sleep 30' };
    const startedAt = 1_796_198_984_917;
    const started = (job: object) => ({ ...job, time: { started: startedAt } });
    const taskId = (job: { id: string }) => `${job.id}:${startedAt}`;

    beforeEach(() => jest.spyOn(Date, 'now').mockReturnValue(startedAt));
    afterEach(() => jest.restoreAllMocks());
    const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

    async function open(list: () => unknown, cancel = jest.fn().mockResolvedValue(undefined)) {
      const baseRequest = mockRequest.getMockImplementation()!;
      mockRequest.mockImplementation(async (route, options) => {
        if (route === jobList) return list();
        if (route.endsWith('/cancel')) return cancel(route, options);
        return baseRequest(route, options);
      });
      const changed = jest.fn();
      const kernel = new OpencodeHttpSessionKernel({
        config: { vaultWorkingDirectory: '/vault' } as any,
        getActiveTurnId: () => null, onClosed: jest.fn(), onNotification: jest.fn(),
        onBackgroundTasksChanged: changed,
        plugin: { settings: {} } as any,
        sessionInstanceId: 'instance_test',
      }, '/opencode', {});
      await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
      await kernel.openSession();
      await flush();
      return { kernel, changed };
    }

    function jobUpdated(job: object) {
      emitEvent!({ type: 'experimental.job.updated', data: { info: job } });
    }

    it('lists current-server jobs in the native session tree, including descendant shells', async () => {
      let jobs = [started(shell), started(agent), started(descendant)];
      const { kernel, changed } = await open(() => ({ data: [
        ...jobs,
        { ...shell, id: 'old', time: { started: 1 } },
        started({ ...shell, id: 'finished', status: 'cancelled' }),
      ] }));
      try {
        expect(mockRequest).toHaveBeenCalledWith(jobList, expect.anything());
        expect(kernel.blocksIdleRelease()).toBe(true);
        expect(kernel.getBackgroundTasks()).toEqual([
          { id: taskId(shell), description: 'sleep 45' },
          { id: taskId(agent), description: 'Inspect notes', agentType: 'General' },
          { id: taskId(descendant), description: 'sleep 30' },
        ]);
        jobs = [started(shell), started(descendant)];
        jobUpdated({ ...agent, status: 'cancelled' });
        await flush();
        expect(kernel.getBackgroundTasks().map(task => task.id)).toEqual([taskId(shell), taskId(descendant)]);
        expect(changed).toHaveBeenCalledTimes(2);
        jobs = [];
        jobUpdated({ ...descendant, status: 'cancelled' });
        await flush();
        expect(kernel.getBackgroundTasks()).toEqual([]);
        expect(kernel.blocksIdleRelease()).toBe(false);
      } finally {
        await kernel.dispose();
      }
    });

    it('reads only the associated child transcript through the current HTTP kernel', async () => {
      const { kernel } = await open(() => ({ data: [
        started(shell), started({ ...agent, childSessionID: 'actual-child' }),
      ] }));
      const baseRequest = mockRequest.getMockImplementation()!;
      const childRoute = '/api/session/actual-child/message?limit=200&order=asc';
      mockRequest.mockImplementation(async (route, options) => {
        if (route === childRoute) return { data: [
          { id: 'question', type: 'user', text: 'child prompt', time: { created: startedAt } },
          { id: 'answer', type: 'assistant', content: [{ type: 'text', text: 'child reply' }], time: { created: startedAt } },
        ] };
        return baseRequest(route, options);
      });
      try {
        const [shellTask, childTask] = kernel.getBackgroundTasks();
        expect(shellTask.readTranscript).toBeUndefined();
        await expect(childTask.readTranscript?.()).resolves.toEqual([
          expect.objectContaining({ role: 'user', content: 'child prompt' }),
          expect.objectContaining({ role: 'assistant', content: 'child reply' }),
        ]);
      } finally {
        await kernel.dispose();
      }
    });

    it('cancels only a listed job, rejects a duplicate, and preserves siblings', async () => {
      let jobs = [started(shell), started(agent), started(descendant)];
      let finish!: () => void;
      const cancel = jest.fn().mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
      const { kernel } = await open(() => ({ data: jobs }), cancel);
      try {
        expect(await kernel.stopBackgroundTask('foreign')).toBe(false);
        const stopped = kernel.stopBackgroundTask(taskId(shell));
        expect(kernel.getBackgroundTasks()[0]).toMatchObject({ id: taskId(shell), stopping: true });
        expect(await kernel.stopBackgroundTask(taskId(shell))).toBe(false);
        expect(cancel.mock.calls).toEqual([['/api/experimental/job/sh%2Fa/cancel', { method: 'POST' }]]);
        jobs = [started(agent), started(descendant)];
        finish();
        expect(await stopped).toBe(true);
        await flush();
        expect(kernel.getBackgroundTasks().map(task => task.id)).toEqual([taskId(agent), taskId(descendant)]);
        expect(mockRequest.mock.calls.some(([route]) => route.includes('/interrupt'))).toBe(false);
      } finally {
        await kernel.dispose();
      }
    });

    it('re-enables a failed stop and ignores a listing that resolves after disposal', async () => {
      const cancel = jest.fn().mockRejectedValue(new Error('Native cancellation failed'));
      let deferred: Promise<unknown> | undefined;
      const { kernel, changed } = await open(() => deferred ?? { data: [started(shell)] }, cancel);
      try {
        await expect(kernel.stopBackgroundTask(taskId(shell))).rejects.toThrow('Native cancellation failed');
        expect(kernel.getBackgroundTasks()).toEqual([{ id: taskId(shell), description: 'sleep 45' }]);
        let finish!: (value: unknown) => void;
        deferred = new Promise(resolve => { finish = resolve; });
        jobUpdated(descendant);
        await flush();
        await kernel.dispose();
        const changeCount = changed.mock.calls.length;
        finish({ data: [started(descendant)] });
        await flush();
        expect(kernel.getBackgroundTasks()).toEqual([]);
        expect(changed).toHaveBeenCalledTimes(changeCount);
      } finally {
        await kernel.dispose();
      }
    });
  });

  it.each([false, true])('preserves own form-field keys and skips inherited answers (%s)', async inherited => {
    const baseRequest = mockRequest.getMockImplementation()!;
    let reply!: (body: unknown) => void;
    const replied = new Promise(resolve => { reply = resolve; });
    mockRequest.mockImplementation(async (route, options) => {
      if (route.endsWith('/form/form-1/reply')) { reply(options.body); return; }
      return baseRequest(route, options);
    });
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: {
        dismissInteraction: jest.fn(),
        askUserQuestion: async (request: { interactionId: string }) => ({
          interactionId: request.interactionId,
          answers: inherited ? Object.create({ ['__proto__']: 'Yes' }) : JSON.parse('{"__proto__":"Yes"}'),
        }),
      } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});
    try {
      await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
      await kernel.openSession();
      emitEvent!({ type: 'form.created', data: { form: {
        id: 'form-1', sessionID: 'ses_test', metadata: { kind: 'question' },
        fields: [{ key: '__proto__', type: 'string', title: 'Continue?', options: [{ label: 'Yes' }] }],
      } } });
      expect(JSON.stringify(await replied)).toBe(inherited ? '{"answer":{}}' : '{"answer":{"__proto__":"Yes"}}');
    } finally {
      await kernel.dispose();
    }
  });

  it('resolves slash commands against the live v2 catalog', async () => {
    mockRequest.mockImplementation(async (route: string) => {
      if (route === '/api/model') return { data: [{ enabled: true, id: 'm', name: 'Model', providerID: 'test' }] };
      if (route === '/api/command') return { data: [{ name: 'review' }] };
      if (route === '/api/agent') return { data: [] };
      if (route === '/api/session') return { data: { id: 'ses_test' } };
      if (route === '/api/session/ses_test/message?order=desc&limit=1') return { data: [] };
      return undefined;
    });
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    await kernel.prompt({
      sessionId: session.sessionId,
      prompt: [{ text: '/review please', type: 'text' }],
    } as any);

    expect(mockRequest).toHaveBeenCalledWith('/api/session/ses_test/command', expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({ name: 'review', text: 'please' }),
    }));
    await kernel.dispose();
  });

  it('attaches explicit skill mentions from inline prompts and steered input', async () => {
    mockRequest.mockImplementation(async (route: string) => {
      if (route === '/api/model') return { data: [{ enabled: true, id: 'm', name: 'Model', providerID: 'test' }] };
      if (route === '/api/command') return { data: [{ name: 'init' }] };
      if (route === '/api/agent') return { data: [] };
      if (route === '/api/session') return { data: { id: 'ses_test' } };
      if (route === '/api/skill') return { data: [{ id: 'project.review' }] };
      return undefined;
    });
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});
    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const input = 'Use /project.review, please.';
    const completion = kernel.prompt({
      sessionId: session.sessionId,
      prompt: [{ text: input, type: 'text' }],
    } as any, { start: 0, end: input.length });
    void completion.catch(() => undefined);
    for (let index = 0; index < 8; index++) await Promise.resolve();

    const promptCall = mockRequest.mock.calls.find(([route, options]) => (
      route === '/api/session/ses_test/prompt' && options?.method === 'POST'
    ));
    expect(promptCall?.[1].body).toMatchObject({
      skills: [{
        id: 'project.review',
        mention: { start: input.indexOf('/project.review'), text: '/project.review' },
      }],
    });

    emitEvent?.({ type: 'session.execution.started', data: { sessionID: session.sessionId } });
    const steerInput = 'Also apply /project.review!';
    const steer = kernel.steer({
      sessionId: session.sessionId,
      prompt: [{ text: steerInput, type: 'text' }],
    } as any, { start: 0, end: steerInput.length });
    for (let index = 0; index < 8; index++) await Promise.resolve();
    const steerCall = mockRequest.mock.calls.find(([route, options]) => (
      route === '/api/session/ses_test/prompt'
      && options?.method === 'POST'
      && (options.body as { delivery?: string }).delivery === 'steer'
    ));
    expect(steerCall).toBeDefined();
    expect(steerCall?.[1].body).toMatchObject({
      skills: [{
        id: 'project.review',
        mention: { start: steerInput.indexOf('/project.review'), text: '/project.review' },
      }],
    });
    emitEvent?.({
      type: 'session.inbox.delivered',
      data: { inboxID: (steerCall?.[1].body as { id: string }).id, sessionID: session.sessionId },
    });
    await expect(steer).resolves.toBe(true);
    await kernel.dispose();
  });

  it.each([
    ['inline code', 'Use `/project.review` as an example.'],
    ['fenced code', 'Example:\n```md\n/project.review\n```'],
    ['indented code', 'Example:\n\n    /project.review'],
  ])('does not attach native skill mentions from %s', async (_kind, input) => {
    mockRequest.mockImplementation(async (route: string) => {
      if (route === '/api/model') return { data: [{ enabled: true, id: 'm', name: 'Model', providerID: 'test' }] };
      if (route === '/api/command') return { data: [{ name: 'init' }] };
      if (route === '/api/agent') return { data: [] };
      if (route === '/api/session') return { data: { id: 'ses_test' } };
      if (route === '/api/skill') return { data: [{ id: 'project.review' }] };
      return undefined;
    });
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});
    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const completion = kernel.prompt({
      sessionId: session.sessionId,
      prompt: [{ text: input, type: 'text' }],
    } as any, { start: 0, end: input.length });
    void completion.catch(() => undefined);
    for (let index = 0; index < 8; index++) await Promise.resolve();

    const promptCall = mockRequest.mock.calls.find(([route, options]) => (
      route === '/api/session/ses_test/prompt' && options?.method === 'POST'
    ));
    expect(promptCall?.[1].body).not.toHaveProperty('skills');

    emitEvent?.({ type: 'session.execution.started', data: { sessionID: session.sessionId } });
    emitEvent?.({ type: 'session.execution.succeeded', data: { sessionID: session.sessionId } });
    await completion;
    await kernel.dispose();
  });

  it('switches the active v2 session to the selected native agent before prompting', async () => {
    const plugin = {
      settings: {},
      getResolvedProviderCliPath: jest.fn(),
      mutateSettings: jest.fn(),
    } as any;
    const kernel = new OpencodeHttpSessionKernel({
      config: {
        vaultWorkingDirectory: '/vault',
        interactionPort: { dismissInteraction: jest.fn() },
      } as any,
      getActiveTurnId: () => 'turn_test',
      onClosed: jest.fn(),
      onNotification: jest.fn(),
      plugin,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    expect(session.modes).toEqual({
      availableModes: [
        { id: 'build', name: 'Build' },
        { id: 'plan', name: 'Plan' },
      ],
      currentModeId: 'build',
    });
    await kernel.setConfigOption({ configId: 'mode', sessionId: session.sessionId, value: 'Plan' });

    const prompt = kernel.prompt({
      sessionId: session.sessionId,
      prompt: [{ text: 'Plan this change', type: 'text' }],
    } as any);
    await Promise.resolve();
    await Promise.resolve();

    expect(mockRequest).toHaveBeenCalledWith('/api/session/ses_test/agent', {
      method: 'POST',
      body: { agent: 'plan' },
    });
    expect(mockRequest).toHaveBeenCalledWith('/api/session/ses_test/prompt', expect.objectContaining({
      body: expect.not.objectContaining({ agent: expect.anything() }),
    }));
    emitEvent?.({ type: 'session.execution.started', data: { sessionID: 'ses_test' } });
    emitEvent?.({ type: 'session.execution.succeeded', data: { sessionID: 'ses_test' } });
    await prompt;
    await kernel.dispose();
  });

  it('keeps multiple native steps in one assistant message boundary per prompt', async () => {
    const onNativeOutput = jest.fn();
    const kernel = new OpencodeHttpSessionKernel({
      config: {
        vaultWorkingDirectory: '/vault',
        interactionPort: { dismissInteraction: jest.fn() },
      } as any,
      getActiveTurnId: () => 'turn_test',
      onClosed: jest.fn(),
      onNativeOutput,
      onNotification: jest.fn(),
      plugin: {
        settings: {},
        getResolvedProviderCliPath: jest.fn(),
        mutateSettings: jest.fn(),
      } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const prompt = kernel.prompt({
      sessionId: session.sessionId,
      prompt: [{ text: 'Read a file, then answer', type: 'text' }],
    } as any);
    await Promise.resolve();
    await Promise.resolve();

    emitEvent?.({ type: 'session.execution.started', data: { sessionID: 'ses_test' } });
    emitEvent?.({ type: 'session.step.started', data: { sessionID: 'ses_test', assistantMessageID: 'msg_tool' } });
    emitEvent?.({ type: 'session.step.started', data: { sessionID: 'ses_test', assistantMessageID: 'msg_final' } });

    expect(onNativeOutput.mock.calls.filter(([event]) => event.type === 'assistant_message_started'))
      .toHaveLength(1);

    emitEvent?.({ type: 'session.execution.succeeded', data: { sessionID: 'ses_test' } });
    await expect(prompt).resolves.toMatchObject({ nativeAssistantId: 'msg_final' });
    await kernel.dispose();
  });

  it('rounds and caps usage percentages without truncating native token counts', async () => {
    const onNativeOutput = jest.fn();
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault' } as any,
      getActiveTurnId: () => 'turn', onClosed: jest.fn(), onNotification: jest.fn(), onNativeOutput,
      plugin: { settings: {} } as any, sessionInstanceId: 'instance',
    }, '/opencode', {});
    mockRequest.mockResolvedValueOnce({ data: [
      { providerID: 'local', id: 'test', enabled: true, limit: { context: 300 } },
    ] });
    try {
      await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
      const { sessionId } = await kernel.openSession();
      await kernel.setConfigOption({ configId: 'model', sessionId, value: 'local/test' });
      for (const input of [101, 330]) {
        emitEvent?.({ type: 'session.step.ended', data: { sessionID: sessionId, tokens: { input } } });
      }
      expect(onNativeOutput.mock.calls.map(([event]) => event.usage)).toEqual([
        expect.objectContaining({ percentage: 34, contextTokens: 101 }),
        expect.objectContaining({ percentage: 100, contextTokens: 330 }),
      ]);
    } finally { await kernel.dispose(); }
  });

  it('emits only the new suffix when tool progress contains cumulative output snapshots', async () => {
    const outputs: Array<Record<string, unknown>> = [];
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      onNativeOutput: event => outputs.push(event as unknown as Record<string, unknown>),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const tool = { sessionID: session.sessionId, assistantMessageID: 'assistant_1', id: 'tool_1' };
    emitEvent?.({ type: 'session.tool.input.started', data: { ...tool, name: 'bash' } });
    emitEvent?.({ type: 'session.tool.called', data: { ...tool, input: { command: 'printf hello' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { output: 'hello' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { output: 'hello world' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { output: 'hello world' } } });

    expect(outputs.filter(event => event.type === 'tool_output')).toEqual([
      expect.objectContaining({ content: 'hello', toolCallId: 'tool_1' }),
      expect.objectContaining({ content: ' world', toolCallId: 'tool_1' }),
    ]);
    await kernel.dispose();
  });

  it('streams native shell output while a tool is running and stops it on completion', async () => {
    const outputs: Array<Record<string, unknown>> = [];
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      onNativeOutput: event => outputs.push(event as unknown as Record<string, unknown>),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const route = '/api/shell/shell_1/output?cursor=0&limit=65536';
    mockRequest.mockImplementation(async requestedRoute => (
      requestedRoute === route ? { data: { cursor: 8, output: 'progress' } } : undefined
    ));
    const tool = { sessionID: session.sessionId, assistantMessageID: 'assistant_1', id: 'tool_1' };
    emitEvent?.({ type: 'session.tool.input.started', data: { ...tool, name: 'bash' } });
    emitEvent?.({ type: 'session.tool.called', data: { ...tool, input: { command: 'sleep 1' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { shellID: 'shell_1' } } });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(mockRequest).toHaveBeenCalledWith(route, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(outputs.filter(event => event.type === 'tool_output')).toEqual([
      expect.objectContaining({ content: 'progress', toolCallId: 'tool_1' }),
    ]);
    emitEvent?.({ type: 'session.tool.success', data: { ...tool, content: [] } });
    await kernel.dispose();
  });

  it('stops appending when OpenCode progress output rolls and keeps the final tool result', async () => {
    const outputs: Array<Record<string, unknown>> = [];
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      onNativeOutput: event => outputs.push(event as unknown as Record<string, unknown>),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const tool = { sessionID: session.sessionId, assistantMessageID: 'assistant_1', id: 'tool_rolling' };
    emitEvent?.({ type: 'session.tool.input.started', data: { ...tool, name: 'bash' } });
    emitEvent?.({ type: 'session.tool.called', data: { ...tool, input: { command: 'tail -n 2' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { output: 'line 1\nline 2\n' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { output: 'line 2\nline 3\n' } } });
    emitEvent?.({ type: 'session.tool.progress', data: { ...tool, metadata: { output: 'line 2\nline 3\nline 4\n' } } });
    emitEvent?.({ type: 'session.tool.success', data: { ...tool, metadata: { exit: 2 }, content: [{ text: 'line 3\nline 4\n' }] } });

    expect(outputs.filter(event => event.type === 'tool_output')).toEqual([
      expect.objectContaining({ content: 'line 1\nline 2\n', toolCallId: 'tool_rolling' }),
    ]);
    expect(outputs.find(event => event.type === 'tool_completed')).toMatchObject({
      content: 'line 3\nline 4\n', toolCallId: 'tool_rolling', isError: true,
    });
    await kernel.dispose();
  });

  function startupWithProjectAgent(appears: boolean) {
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault' } as any,
      getActiveTurnId: () => null, onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {} } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});
    const original = mockRequest.getMockImplementation()!;
    let reads = 0;
    mockRequest.mockImplementation(async route => {
      if (route !== '/api/agent') return original(route);
      reads++;
      return { data: [{ name: 'Build' }, { name: 'reviewer', hidden: !appears || reads === 1 }] };
    });
    const connect = () => kernel.connect({
      profile: 'managed', systemInstructions: { kind: 'none' }, selectedModeId: 'reviewer',
    });
    return { kernel, connect, agentReads: () => reads };
  }

  it('waits for the selected project agent to become visible before opening a session', async () => {
    const { kernel, connect, agentReads } = startupWithProjectAgent(true);
    jest.useFakeTimers();
    try {
      await Promise.all([connect(), jest.advanceTimersByTimeAsync(500)]);
      const session = await kernel.openSession();
      expect(session.modes?.availableModes.map(mode => mode.id)).toContain('reviewer');
      expect(agentReads()).toBe(2);
    } finally {
      jest.useRealTimers();
      await kernel.dispose();
    }
  });

  it('does not fall back to Build when the selected project agent stays hidden', async () => {
    const { kernel, connect } = startupWithProjectAgent(false);
    jest.useFakeTimers();
    try {
      await Promise.all([
        expect(connect()).rejects.toThrow('selected OpenCode agent is unavailable'),
        jest.advanceTimersByTimeAsync(5000),
      ]);
      expect(mockRequest.mock.calls.some(([route]) => route === '/api/session')).toBe(false);
    } finally {
      jest.useRealTimers();
      await kernel.dispose();
    }
  });

  it('rejects a persistently missing model without opening a session or selecting a fallback', async () => {
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault' } as any,
      getActiveTurnId: () => null, onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {} } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});
    jest.useFakeTimers();
    try {
      await Promise.all([
        expect(kernel.connect({
          profile: 'managed',
          systemInstructions: { kind: 'none' },
          selectedRawModelId: 'other/mimo-v2.6-flash-free',
        })).rejects.toThrow('selected OpenCode model is unavailable'),
        jest.advanceTimersByTimeAsync(5_000),
      ]);
      expect(mockRequest.mock.calls.every(([route]) => route === '/api/model')).toBe(true);
    } finally {
      jest.useRealTimers();
      await kernel.dispose();
    }
  });

  it('refreshes a missing model on a reused session before selecting its effort', async () => {
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault' } as any,
      getActiveTurnId: () => null, onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {} } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});
    try {
      await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
      const { sessionId } = await kernel.openSession();
      await kernel.setConfigOption({ sessionId, configId: 'model', value: 'opencode/mimo-v2.6-flash-free' });
      expect(mockRequest.mock.calls.filter(([route]) => route === '/api/model')).toHaveLength(1);

      mockRequest.mockClear();
      const model = { providerID: 'local', id: 'org/model' };
      mockRequest.mockResolvedValueOnce({ data: [{ ...model, enabled: true, variants: [{ id: 'high' }] }] });
      const response = await kernel.setConfigOption({ sessionId, configId: 'model', value: 'local/org/model' });
      expect(mockRequest.mock.calls.map(([route]) => route)).toEqual(['/api/model', '/api/session/ses_test/model']);
      expect(response.configOptions?.[0]).toMatchObject({ options: [{ value: 'high' }, { value: 'default' }] });
      await kernel.setConfigOption({ sessionId, configId: 'effort', value: 'high' });
      expect(mockRequest).toHaveBeenLastCalledWith('/api/session/ses_test/model', {
        method: 'POST', body: { model: { ...model, variant: 'high' } },
      });
    } finally {
      await kernel.dispose();
    }
  });

  it('selects the exact native provider and model IDs for a v2 model', async () => {
    const plugin = {
      settings: {},
      getResolvedProviderCliPath: jest.fn(),
      mutateSettings: jest.fn(),
    } as any;
    const kernel = new OpencodeHttpSessionKernel({
      config: {
        vaultWorkingDirectory: '/vault',
        interactionPort: { dismissInteraction: jest.fn() },
      } as any,
      getActiveTurnId: () => 'turn_test',
      onClosed: jest.fn(),
      onNotification: jest.fn(),
      plugin,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({
      profile: 'managed',
      systemInstructions: { kind: 'none' },
    });
    const session = await kernel.openSession();
    await kernel.setConfigOption({
      configId: 'model',
      sessionId: session.sessionId,
      value: 'opencode/mimo-v2.6-flash-free',
    });

    expect(mockRequest).toHaveBeenCalledWith(
      '/api/session/ses_test/model',
      {
        method: 'POST',
        body: {
          model: {
            providerID: 'opencode',
            id: 'mimo-v2.6-flash-free',
          },
        },
      },
    );
    await kernel.dispose();
  });

  it.each(['succeeded', 'failed', 'interrupted'] as const)('revokes web access on %s before HTTP admission returns', async status => {
    const access = { beginTurn: jest.fn(), endTurn: jest.fn(), dispose: jest.fn() };
    const plugin = {
      settings: { providerConfigs: { opencode: { inlineWebGet: true } } },
      obsidianWorkspaceToolBridge: { enableWebGet: () => access },
    };
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault' } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: plugin as any, sessionInstanceId: 'test',
    }, '/opencode', {}, '2.7.0');
    await kernel.connect({
      profile: 'readonly',
      systemInstructions: { kind: 'explicit', purpose: 'inline-edit', instructions: 'Edit' },
      obsidianWorkspaceToolBridgeConnection: { endpoint: 'http://localhost', token: 'fake' },
    });
    const { sessionId } = await kernel.openSession();
    const signal = new AbortController().signal;
    const instruction = 'Read https://example.org/';
    const base = mockRequest.getMockImplementation()!;
    let admit!: () => void;
    const admission = new Promise<void>(resolve => { admit = resolve; });
    mockRequest.mockImplementation((route: string, ...args: unknown[]) => {
      if (route === '/api/config') return Promise.resolve([{ type: 'document', info: { agents: {
        'claudian-execution-readonly': { permissions: ['webfetch', 'claudian_obsidian_web_get']
          .map(action => ({ action, resource: '*', effect: 'allow' })) },
      } } }]);
      return route.endsWith('/prompt') ? admission : base(route, ...args);
    });
    const response = kernel.prompt({ sessionId, prompt: [{ type: 'text', text: 'Expanded prompt' }] },
      null, { instruction, signal });
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      expect(access.beginTurn).toHaveBeenCalledWith(instruction, signal);
      emitEvent?.({ type: 'session.execution.started', data: { sessionID: sessionId } });
      emitEvent?.({ type: 'session.execution.' + status, data: { sessionID: sessionId, error: 'native failure' } });
      expect(access.endTurn).toHaveBeenCalledTimes(1);
    } finally {
      admit();
      await kernel.dispose();
    }
    const outcome = await response.then(value => value.stopReason, (error: Error) => error.message);
    const expected = { failed: 'native failure', interrupted: 'cancelled', succeeded: 'end_turn' };
    expect(outcome).toBe(expected[status]);
  });

  it('exposes the admitted prompt ID only until the native user boundary is announced', async () => {
    const request = mockRequest.getMockImplementation()!;
    let admit!: (value: { data: { id: string } }) => void;
    const admission = new Promise<{ data: { id: string } }>(resolve => { admit = resolve; });
    mockRequest.mockImplementation((route: string, ...args: unknown[]) =>
      route.endsWith('/prompt') ? admission : request(route, ...args));
    const output = jest.fn();
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      onNativeOutput: output,
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const response = kernel.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Review this' }] });
    try {
      for (let index = 0; index < 8; index++) await Promise.resolve();
      const submitted = mockRequest.mock.calls.find(([route]) => route.endsWith('/prompt'));
      expect(kernel.unannouncedPromptId).toBeUndefined();
      admit({ data: { id: submitted![1].body.id } });
      for (let index = 0; index < 8; index++) await Promise.resolve();
      expect(kernel.unannouncedPromptId).toBe(submitted![1].body.id);
      expect(output).not.toHaveBeenCalled();

      emitEvent?.({ type: 'session.execution.started', data: { sessionID: session.sessionId } });
      expect(output).toHaveBeenCalledWith({ type: 'user_message_started', nativeUserMessageId: submitted![1].body.id }, undefined);
      expect(kernel.unannouncedPromptId).toBeUndefined();
      emitEvent?.({ type: 'session.execution.interrupted', data: { sessionID: session.sessionId } });
      await expect(response).resolves.toMatchObject({ stopReason: 'cancelled' });
    } finally {
      await kernel.dispose();
    }
  });

  it('accepts a steer only after the native inbox delivers it and keeps prompt boundaries ordered', async () => {
    const outputs: Array<Record<string, unknown>> = [];
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      onNativeOutput: event => outputs.push(event as unknown as Record<string, unknown>),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const prompt = kernel.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Review this' }] } as any);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    const steer = kernel.steer({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Also check tests' }] } as any);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    const steerRequest = mockRequest.mock.calls.find(([, options]) => options?.body?.delivery === 'steer');
    expect(steerRequest).toBeDefined();
    const inboxId = steerRequest[1].body.id;

    emitEvent?.({ type: 'session.execution.started', data: { sessionID: session.sessionId } });
    expect(outputs[0]).toMatchObject({ type: 'user_message_started' });
    emitEvent?.({ type: 'session.inbox.delivered', data: { sessionID: session.sessionId, inboxID: inboxId } });
    await expect(steer).resolves.toBe(true);
    expect(outputs[1]).toMatchObject({ type: 'user_message_started', content: 'Also check tests', nativeUserMessageId: inboxId });
    emitEvent?.({ type: 'session.execution.succeeded', data: { sessionID: session.sessionId } });
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' });
    await kernel.dispose();
  });

  it('recalls an undelivered steer when the native turn is interrupted', async () => {
    const kernel = new OpencodeHttpSessionKernel({
      config: { vaultWorkingDirectory: '/vault', interactionPort: { dismissInteraction: jest.fn() } } as any,
      getActiveTurnId: () => 'turn_test', onClosed: jest.fn(), onNotification: jest.fn(),
      plugin: { settings: {}, getResolvedProviderCliPath: jest.fn(), mutateSettings: jest.fn() } as any,
      sessionInstanceId: 'instance_test',
    }, '/opencode', {});

    await kernel.connect({ profile: 'managed', systemInstructions: { kind: 'none' } });
    const session = await kernel.openSession();
    const prompt = kernel.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Review this' }] } as any);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    const steer = kernel.steer({ sessionId: session.sessionId, prompt: [{ type: 'text', text: 'Also check tests' }] } as any);
    for (let index = 0; index < 8; index++) await Promise.resolve();
    const steerRequest = mockRequest.mock.calls.find(([, options]) => options?.body?.delivery === 'steer');
    const inboxId = steerRequest[1].body.id;

    emitEvent?.({ type: 'session.execution.started', data: { sessionID: session.sessionId } });
    emitEvent?.({ type: 'session.execution.interrupted', data: { sessionID: session.sessionId } });
    await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' });
    await expect(steer).resolves.toBe(false);
    expect(mockRequest).toHaveBeenCalledWith(
      `/api/session/${session.sessionId}/inbox/${inboxId}`,
      { method: 'DELETE' },
    );
    await kernel.dispose();
  });
});
