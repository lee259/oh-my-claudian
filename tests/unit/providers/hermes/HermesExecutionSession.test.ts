import { buildHermesPrompt, HermesExecutionSession } from '@/providers/hermes/execution/HermesExecutionSession';
import { projectHermesHistory } from '@/providers/hermes/history/HermesHistoryStore';
import { readHermesWriteDiffEntries } from '@/providers/hermes/history/HermesWriteDiffHistory';

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));
function setup(openSession = jest.fn().mockResolvedValue({ sessionId: 'session-1' }), commandCatalog?: { setCommandSnapshot: jest.Mock }) {
  let callbacks: any;
  const kernel = { connect: jest.fn().mockResolvedValue(undefined), dispose: jest.fn().mockResolvedValue(undefined),
    openSession, prompt: jest.fn().mockResolvedValue({}), setModel: jest.fn().mockResolvedValue(undefined),
    setMode: jest.fn().mockResolvedValue(undefined), cancel: jest.fn() };
  const session = new HermesExecutionSession({ settings: {} } as never, {
    interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault',
  }, { createKernel: options => { callbacks = options; return kernel; }, commandCatalog });
  const request = { configuration: { model: 'hermes:openrouter:acme/model', permissionMode: 'plan' },
    input: [{ type: 'text', text: 'Hello' }], signal: new AbortController().signal } as never;
  return { session, request, kernel, callbacks: () => callbacks };
}
describe('HermesExecutionSession', () => {
  it('reports an empty native refusal as an execution error instead of a completed turn', async () => {
    const { session, request, kernel } = setup();
    kernel.prompt.mockResolvedValueOnce({ stopReason: 'refusal' });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error', recoverable: true,
      message: expect.stringContaining('session') }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    await session.dispose();
  });
  it('preserves a refusal message returned by the agent', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementationOnce(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'I cannot help with that.' },
      } });
      return { stopReason: 'refusal' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'execution_error' }));
    await session.dispose();
  });
  it('rejects manual compaction before Hermes can overwrite native history', async () => {
    const { session, request, kernel } = setup();
    (request as any).input = [{ type: 'text', text: '/compact' }];
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(kernel.connect).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error', message: expect.stringContaining('history') }));
    await session.dispose();
  });
  it('keeps the current session usable after rejecting an unsupported control command', async () => {
    const { session, request, kernel } = setup();
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    (request as any).input = [{ type: 'text', text: '/compact' }];
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    (request as any).input = [{ type: 'text', text: 'Continue' }];
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    expect(kernel.connect).toHaveBeenCalledTimes(1);
    expect(kernel.openSession).toHaveBeenCalledTimes(1);
    expect(kernel.prompt).toHaveBeenCalledTimes(2);
    await session.dispose();
  });
  it.each(['/reset', '/model another', '/steer change', '/queue next'])('rejects the native %s command which conflicts with chat controls', async text => {
    const { session, request, kernel } = setup();
    (request as any).input = [{ type: 'text', text }];
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(kernel.connect).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error' }));
    await session.dispose();
  });
  it('reuses the open native session across turns instead of reloading its history', async () => {
    const { session, request, kernel } = setup();
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    expect(kernel.openSession).toHaveBeenCalledTimes(1);
    expect(kernel.prompt).toHaveBeenCalledTimes(2);
    expect(kernel.setModel).toHaveBeenCalledTimes(1);
    expect(kernel.setMode).toHaveBeenCalledTimes(1);
    await session.dispose();
  });
  it('resumes the child session stored in a full-session fork state', async () => {
    const kernel = { connect: jest.fn(), dispose: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 'fork-child' }),
      prompt: jest.fn().mockResolvedValue({}), setModel: jest.fn(), setMode: jest.fn(), cancel: jest.fn() };
    const session = new HermesExecutionSession({ settings: {}, getActiveEnvironmentVariables: () => '' } as never, {
      interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault',
      resumeSeed: { providerState: { sessionId: 'fork-child' } },
    }, { createKernel: () => kernel });
    const request = { configuration: { model: 'hermes:openrouter:acme/model' }, input: [{ type: 'text', text: 'Continue' }], signal: new AbortController().signal } as never;
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    expect(kernel.openSession).toHaveBeenCalledWith('fork-child');
    await session.dispose();
  });
  it('applies changed model and mode to the existing native session', async () => {
    const { session, request, kernel } = setup();
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    (request as any).configuration.model = 'hermes:openrouter:acme/other';
    (request as any).configuration.permissionMode = 'accept_edits';
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    expect(kernel.openSession).toHaveBeenCalledTimes(1);
    expect(kernel.setModel).toHaveBeenLastCalledWith({ modelId: 'openrouter:acme/other', sessionId: 'session-1' });
    expect(kernel.setMode).toHaveBeenLastCalledWith({ modeId: 'accept_edits', sessionId: 'session-1' });
    await session.dispose();
  });
  it('updates the model and discards the old model window when switching models', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementationOnce(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'usage_update', used: 5000, size: 64000 } });
      return { stopReason: 'end_turn' };
    });
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    (request as any).configuration.model = 'hermes:openrouter:acme/other';
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage_updated', usage: expect.objectContaining({ model: 'openrouter:acme/other', contextTokens: 5000, contextWindow: 200000, contextWindowIsAuthoritative: false }) }));
    await session.dispose();
  });
  it('reopens the native session after cancellation replaces the ACP process', async () => {
    const { session, request, kernel } = setup();
    let finish!: (response: { stopReason: string }) => void;
    kernel.prompt.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const run = session.execute(request);
    await tick();
    run.cancel();
    finish({ stopReason: 'cancelled' });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(kernel.openSession).toHaveBeenCalledTimes(2);
    expect(kernel.openSession).toHaveBeenLastCalledWith('session-1');
    expect(kernel.setModel).toHaveBeenCalledTimes(2);
    expect(kernel.setMode).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    await session.dispose();
  });
  it('reconnects automatically when Hermes exits between turns', async () => {
    const { session, request, kernel, callbacks } = setup();
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    callbacks().onClosed(new Error('Hermes exited'));
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(kernel.connect).toHaveBeenCalledTimes(2);
    expect(kernel.openSession).toHaveBeenLastCalledWith('session-1');
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    await session.dispose();
  });
  it('ignores configuration acknowledgements from a cancelled process', async () => {
    const { session, request, kernel } = setup();
    let finish!: () => void;
    kernel.setModel.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const first = session.execute(request);
    await tick();
    first.cancel();
    (request as any).configuration.model = 'hermes:openrouter:acme/other';
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    finish();
    await tick();
    for await (const event of session.execute(request).events) { expect(event).toBeDefined(); }
    expect(kernel.setModel).toHaveBeenCalledTimes(2);
    await session.dispose();
  });
  it('publishes commands advertised during session creation and ignores other sessions', async () => {
    const catalog = { setCommandSnapshot: jest.fn() };
    const { session, request, kernel, callbacks } = setup(undefined, catalog);
    kernel.openSession.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'other', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'reset' }] } });
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'help', description: 'Help' }] } });
      return { sessionId: 'session-1' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    expect(catalog.setCommandSnapshot).toHaveBeenCalledTimes(1);
    expect(catalog.setCommandSnapshot).toHaveBeenCalledWith([expect.objectContaining({ name: 'help', description: 'Help' })]);
    await session.dispose();
  });
  it('rejects explicit system instructions when the ACP adapter cannot preserve their authority', async () => {
    const { session, request, kernel } = setup();
    (request as any).configuration.systemInstructions = { kind: 'explicit', instructions: 'Custom instruction' };
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(kernel.connect).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error' }));
    await session.dispose();
  });
  it.each(['passive', 'read-only', 'allow-list', 'unrestricted'])('rejects unsupported %s tool policy before starting Hermes', async kind => {
    const { session, request, kernel } = setup();
    (request as any).toolPolicy = { kind, names: [] };
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(kernel.connect).not.toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution_error' }));
    await session.dispose();
  });
  it('asks Hermes to load explicitly selected skills through its native skill tool', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: '$skill:bundle:review Please review' }] } as never);
    expect(prompt[0]).toMatchObject({ type: 'text', text: expect.stringContaining('skill_view') });
    expect(prompt[0]).toMatchObject({ type: 'text', text: expect.stringContaining('bundle:review') });
  });
  it('loads workspace skills from their vault path without confusing them with native skills', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: '$skill:workspace/review $skill:review Check this' }] } as never);
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('.agents/skills/review/SKILL.md') });
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('skill_view') });
  });
  it('asks Hermes to load a collision-safe native skill path', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: '$skill:native/alpha/review Check this' }] } as never);
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('skill_view') });
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('alpha/review') });
  });
  it('loads dotted native paths while rejecting traversal components', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: '$skill:native/alpha.v1/review.v2 $skill:native/../secrets Go' }] } as never);
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('skills before proceeding: alpha.v1/review.v2.') });
    expect((prompt[0] as { text: string }).text).not.toContain('proceeding: ../secrets');
  });
  it('loads a native skill with a non-ASCII name', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: '$skill:审查 请检查' }] } as never);
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('skills before proceeding: 审查.') });
  });
  it('preserves note context for slash-prefixed prompts that are not Hermes commands', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: '/investigate this note' }], context: { currentNote: { path: 'Notes/example.md' } } } as never);
    expect(prompt[0]).toMatchObject({ type: 'text', text: expect.stringContaining('Notes/example.md') });
    const command = buildHermesPrompt({ input: [{ type: 'text', text: '/version' }], context: { currentNote: { path: 'Notes/example.md' } } } as never);
    expect(command[0]).toEqual({ type: 'text', text: '/version' });
    const withImage = buildHermesPrompt({ input: [{ type: 'text', text: '/version' }, { type: 'image', image: { data: 'YQ==', mediaType: 'image/png' } }], context: { currentNote: { path: 'Notes/example.md' } } } as never);
    expect(withImage[0]).toMatchObject({ text: expect.stringContaining('Notes/example.md') });
  });
  it('includes note content, browser selection and canvas selection in the native prompt', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: 'Explain' }], context: {
      currentNote: { path: 'note.md', content: 'Unsaved note content' },
      browserSelection: { source: 'browser', title: 'Page', selectedText: 'Selected page text' },
      canvasSelection: { canvasPath: 'Canvas.canvas', nodeIds: ['node-1', 'node-2'] },
    } } as never);
    const text = (prompt[0] as { text: string }).text;
    expect(text).toContain('<current_note path="note.md">');
    expect(text).toContain('Unsaved note content');
    expect(text).toContain('<browser_selection source="browser" title="Page">');
    expect(text).toContain('Selected page text');
    expect(text).toContain('<canvas_selection path="Canvas.canvas">');
    expect(text).toContain('node-1, node-2');
    const command = buildHermesPrompt({ input: [{ type: 'text', text: '/version' }], context: {
      browserSelection: { source: 'browser', selectedText: 'Selected page text' },
      canvasSelection: { canvasPath: 'Canvas.canvas', nodeIds: ['node-1'] },
    } } as never);
    expect(command[0]).toEqual({ type: 'text', text: '/version' });
  });
  it('includes user-selected external directories as context', () => {
    const prompt = buildHermesPrompt({ input: [{ type: 'text', text: 'Inspect the folder' }], context: {
      externalContextPaths: ['/outside/project'],
    } } as never);
    expect(prompt[0]).toMatchObject({ text: expect.stringContaining('<context_file path="/outside/project" />') });
    const escaped = buildHermesPrompt({ input: [{ type: 'text', text: 'Inspect' }], context: {
      externalContextPaths: ['/outside/a" & b'], contextFiles: ['note.md'],
    } } as never);
    expect(escaped[0]).toMatchObject({ text: expect.stringContaining('path="/outside/a&quot; &amp; b"') });
    expect(escaped[0]).toMatchObject({ text: expect.stringContaining('path="note.md"') });
    const command = buildHermesPrompt({ input: [{ type: 'text', text: '/version' }], context: {
      externalContextPaths: ['/outside/project'],
    } } as never);
    expect(command[0]).toEqual({ type: 'text', text: '/version' });
  });
  it.each(['default', 'accept_edits', 'dont_ask'])('applies the selected Hermes approval mode %s', async mode => {
    const { session, request, kernel } = setup();
    (request as any).configuration.permissionMode = mode;
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    expect(kernel.setMode).toHaveBeenCalledWith({ modeId: mode, sessionId: 'session-1' });
    await session.dispose();
  });
  it('uses the provider-qualified model and safe Hermes mode for each turn', async () => {
    const { session, request, kernel } = setup();
    const run = session.execute(request);
    const events = []; for await (const event of run.events) events.push(event);
    expect(kernel.setModel).toHaveBeenCalledWith({ modelId: 'openrouter:acme/model', sessionId: 'session-1' });
    expect(kernel.setMode).toHaveBeenCalledWith({ modeId: 'default', sessionId: 'session-1' });
    expect(kernel.prompt).toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    await session.dispose();
  });
  it('does not send a prompt after cancellation during session creation', async () => {
    let resolve!: (value: { sessionId: string }) => void;
    const open = jest.fn().mockReturnValue(new Promise(next => { resolve = next; }));
    const { session, request, kernel } = setup(open);
    const run = session.execute(request); await tick(); run.cancel();
    resolve({ sessionId: 'session-1' }); await tick();
    expect(kernel.prompt).not.toHaveBeenCalled();
    expect(kernel.setModel).not.toHaveBeenCalled();
    await session.dispose();
  });
  it('closes an unreported tool result before Hermes streams the next answer', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: {
        sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read: probe.txt', kind: 'read', status: 'in_progress',
      } });
      callbacks().onNotification({ sessionId: 'session-1', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Read finished.' },
      } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_started', toolCallId: 'read-1' }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'read-1', outcomeUnknown: true, content: expect.stringContaining('did not report') }));
    expect(events.findIndex(event => event.type === 'tool_completed')).toBeLessThan(events.findIndex(event => event.type === 'text_delta'));
    await session.dispose();
  });
  it('recovers a uniquely matched read result from the current native turn', async () => {
    let callbacks: any;
    const kernel = { connect: jest.fn(), dispose: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 's' }),
      setModel: jest.fn(), setMode: jest.fn(), cancel: jest.fn(), prompt: jest.fn(async () => {
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'acp-random',
          title: 'read: /vault/note.md', kind: 'read', status: 'in_progress' } });
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } });
        return { stopReason: 'end_turn' };
      }) };
    const history = jest.fn().mockImplementation(async () => [
      { id: 'u', role: 'user', content: 'Hello', timestamp: Date.now() },
      { id: 'a', role: 'assistant', content: '', timestamp: 2, toolCalls: [
        { id: 'native-id', name: 'read_file', input: { path: '/vault/note.md' }, status: 'completed', result: '{"content":"hello"}' },
      ] },
    ]);
    const session = new HermesExecutionSession({ settings: {}, getActiveEnvironmentVariables: () => '' } as never, {
      interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault',
    }, { createKernel: options => { callbacks = options; return kernel; }, loadNativeHistory: history });
    const request = { configuration: { model: 'hermes:openrouter:acme/model' }, input: [{ type: 'text', text: 'Hello' }], signal: new AbortController().signal } as never;
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-random', content: '{"content":"hello"}', isError: false }));
    const entry = (await history())[1];
    history.mockResolvedValueOnce([{ id: 'old', role: 'user', content: 'Hello', timestamp: Date.now() - 30000 }, entry]);
    const stale = []; for await (const event of session.execute(request).events) stale.push(event);
    expect(stale).not.toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-random', content: '{"content":"hello"}' }));
    history.mockImplementationOnce(async () => [{ id: 'u2', role: 'user', content: 'Hello', timestamp: Date.now() },
      { ...entry, toolCalls: [...entry.toolCalls, ...entry.toolCalls] }]);
    const ambiguous = []; for await (const event of session.execute(request).events) ambiguous.push(event);
    expect(ambiguous).not.toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-random', content: '{"content":"hello"}' }));
    history.mockImplementationOnce(async () => [{ id: 'u3', role: 'user', content: 'Another prompt', timestamp: Date.now() }, entry]);
    const mismatch = []; for await (const event of session.execute(request).events) mismatch.push(event);
    expect(mismatch).not.toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-random', content: '{"content":"hello"}' }));
    history.mockImplementationOnce(async () => [{ id: 'u4', role: 'user', content: 'Hello', timestamp: Date.now() },
      { ...entry, toolCalls: [{ ...entry.toolCalls[0], status: 'error', result: '{"error":"not found"}' }] }]);
    const failed = []; for await (const event of session.execute(request).events) failed.push(event);
    expect(failed).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-random', isError: true, content: '{"error":"not found"}' }));
    (request as any).input.push({ type: 'image', image: { data: 'YQ==', mediaType: 'image/png' } });
    history.mockImplementationOnce(async () => [{ id: 'u5', role: 'user', content: 'Hello\n[screenshot]', timestamp: Date.now() }, entry]);
    const image = []; for await (const event of session.execute(request).events) image.push(event);
    expect(image).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-random', content: '{"content":"hello"}' }));
    await session.dispose();
  });
  it('recovers a uniquely matched terminal result and preserves exit status', async () => {
    let callbacks: any;
    const kernel = { connect: jest.fn(), dispose: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 's' }),
      setModel: jest.fn(), setMode: jest.fn(), cancel: jest.fn(), prompt: jest.fn(async () => {
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'acp-terminal',
          title: 'terminal: pwd', kind: 'execute', status: 'in_progress' } });
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } });
        return { stopReason: 'end_turn' };
      }) };
    const history = jest.fn().mockImplementation(async () => [
      { id: 'u', role: 'user', content: 'Hello', timestamp: Date.now() },
      { id: 'a', role: 'assistant', content: '', timestamp: Date.now(), toolCalls: [
        { id: 'native', name: 'terminal', input: { command: 'pwd' }, status: 'completed', result: '{"output":"/vault","exit_code":0}' },
      ] },
    ]);
    const session = new HermesExecutionSession({ settings: {}, getActiveEnvironmentVariables: () => '' } as never, {
      interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault',
    }, { createKernel: options => { callbacks = options; return kernel; }, loadNativeHistory: history });
    const request = { configuration: { model: 'hermes:openrouter:acme/model' }, input: [{ type: 'text', text: 'Hello' }], signal: new AbortController().signal } as never;
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-terminal', isError: false, content: '{"output":"/vault","exit_code":0}' }));
    await session.dispose();
  });
  it('recovers a unique file write result without assuming success from the tool name', async () => {
    let callbacks: any;
    const kernel = { connect: jest.fn(), dispose: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 's' }),
      setModel: jest.fn(), setMode: jest.fn(), cancel: jest.fn(), prompt: jest.fn(async () => {
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'acp-write',
          title: 'write: /vault/note.md', kind: 'edit', status: 'in_progress' } });
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } });
        return { stopReason: 'end_turn' };
      }) };
    const history = jest.fn().mockImplementation(async () => [
      { id: 'u', role: 'user', content: 'Hello', timestamp: Date.now() },
      { id: 'a', role: 'assistant', content: '', timestamp: Date.now(), toolCalls: [
        { id: 'native', name: 'write_file', input: { path: '/vault/note.md' }, status: 'error', result: '{"error":"denied"}' },
      ] },
    ]);
    const session = new HermesExecutionSession({ settings: {}, getActiveEnvironmentVariables: () => '' } as never, {
      interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault',
    }, { createKernel: options => { callbacks = options; return kernel; }, loadNativeHistory: history });
    const request = { configuration: { model: 'hermes:openrouter:acme/model' }, input: [{ type: 'text', text: 'Hello' }], signal: new AbortController().signal } as never;
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-write', isError: true, content: '{"error":"denied"}' }));
    history.mockImplementationOnce(async () => [
      { id: 'u2', role: 'user', content: 'Hello', timestamp: Date.now() },
      { id: 'a2', role: 'assistant', content: '', timestamp: Date.now(), toolCalls: [
        { id: 'native', name: 'write_file', input: { path: '/vault/note.md' }, status: 'blocked', result: '{"error":"approval denied"}' },
      ] },
    ]);
    const blocked = []; for await (const event of session.execute(request).events) blocked.push(event);
    expect(blocked).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'acp-write', isBlocked: true }));
    await session.dispose();
  });
  it('projects Hermes file writes to the shared edit renderer with the native diff', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementationOnce(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'write',
        title: 'write: /vault/note.md', kind: 'edit', status: 'in_progress',
        rawInput: { path: '/vault/note.md', content: 'after' },
        content: [{ type: 'diff', path: '/vault/note.md', oldText: 'before', newText: 'after' }] } });
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'write', status: 'completed' } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_started', toolCallId: 'write', name: 'Write', input: { file_path: '/vault/note.md' },
      providerPayload: expect.objectContaining({ rawInput: { path: '/vault/note.md', content: 'after' } }) }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'write', toolUseResult: expect.objectContaining({ filePath: '/vault/note.md', oldText: 'before', newText: 'after' }) }));
    await session.dispose();
  });
  it.each([
    ['completed', 'before'], ['missing', 'before'], ['approved', 'before'], ['creation', ''], ['partial completion', undefined],
    ['wrong content', undefined], ['older turn', undefined], ['failed result', undefined],
  ] as const)('binds a Write diff from a %s ACP event only when its prior text is known', async (mode, oldText) => {
    const nativePath = '/vault/note.md';
    const rawInput = { path: nativePath, content: 'after' };
    const content = [{ type: 'diff', path: nativePath, oldText: 'before', newText: 'after' }];
    const creation = [{ type: 'diff', path: nativePath, newText: 'after' }];
    const prior = { messageId: 'older-message', toolId: 'older-write', diff: { filePath: '/vault/older.md', oldText: 'older text' } };
    const resumeSeed = { providerSessionId: 's', providerState: {
      hermesWriteDiffHistory: { sessionId: 's', entries: [{ ...prior, fingerprint: 'older-fingerprint' }] },
    } };
    const nativeInput = mode === 'wrong content' ? { ...rawInput, content: 'unrelated' } : rawInput;
    const nativeResult = mode === 'failed result' ? { error: 'write failed' } : { bytes_written: 5, resolved_path: nativePath };
    const history = jest.fn().mockImplementation(async () => projectHermesHistory([
      { id: 1, role: 'user', content: 'Hello', timestamp: Date.now() / 1000 - (mode === 'older turn' ? 60 : 0) },
      { id: 2, role: 'assistant', tool_calls: JSON.stringify([{ id: 'native-write', function: { name: 'write_file', arguments: nativeInput } }]) },
      { id: 3, role: 'tool', tool_call_id: 'native-write', content: JSON.stringify(nativeResult) },
    ], 's'));
    let callbacks: any;
    const kernel = { connect: jest.fn(), dispose: jest.fn().mockResolvedValue(undefined), openSession: jest.fn().mockResolvedValue({ sessionId: 's' }),
      setModel: jest.fn(), setMode: jest.fn(), cancel: jest.fn(), prompt: jest.fn(async () => {
        const initialDiff = mode === 'approved' || mode === 'partial completion' ? undefined : mode === 'creation' ? creation : content;
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'live-write',
          title: `write: ${nativePath}`, kind: 'edit', status: 'in_progress', rawInput, content: initialDiff } });
        if (mode === 'approved') callbacks.onApprovedEditPreview({ sessionId: 's', toolCall: { kind: 'edit', content, rawInput: { tool: 'write_file', arguments: rawInput } } });
        if (mode === 'completed') callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'live-write', status: 'completed' } });
        if (mode === 'partial completion') callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 'live-write', status: 'completed', content: creation } });
        return { stopReason: 'end_turn' };
      }) };
    const session = new HermesExecutionSession({ settings: {}, getActiveEnvironmentVariables: () => '' } as never, {
      interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault', resumeSeed,
    }, { createKernel: options => { callbacks = options; return kernel; }, loadNativeHistory: history });
    const request = { configuration: { model: 'hermes:openrouter:acme/model' }, input: [{ type: 'text', text: 'Hello' }], signal: new AbortController().signal } as never;

    const revisions: number[] = [];
    for await (const event of session.execute(request).events) if (event.type === 'session_state_changed') revisions.push(event.snapshot.revision);

    expect(revisions).toHaveLength(2);
    expect(revisions[1]).toBeGreaterThan(revisions[0]);
    const entries = readHermesWriteDiffEntries(session.getSnapshot().providerState, 's');
    const newEntries = oldText === undefined ? [] : [{ messageId: 's-assistant-2', toolId: 'native-write', diff: { filePath: nativePath, oldText } }];
    expect(entries.map(({ messageId, toolId, diff }) => ({ messageId, toolId, diff }))).toEqual([prior, ...newEntries]);
    await session.dispose();
  });
  it('does not infer a write path when native title and input conflict', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementationOnce(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'write',
        title: 'write: /vault/one.md', rawInput: { path: '/vault/two.md' }, kind: 'edit', status: 'in_progress' } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'tool_started', toolCallId: 'write', name: 'Write' }));
    await session.dispose();
  });
  it('projects a single-file Hermes patch as an Edit operation', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementationOnce(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'edit',
        title: 'patch (replace): /vault/note.md', kind: 'edit', status: 'in_progress',
        content: [{ type: 'diff', path: '/vault/note.md', oldText: 'before', newText: 'after' }] } });
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_started', toolCallId: 'edit', name: 'Edit', input: { file_path: '/vault/note.md' } }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'edit', toolUseResult: expect.objectContaining({ oldText: 'before', newText: 'after' }) }));
    await session.dispose();
  });
  it('discards a native result when its turn is cancelled during recovery', async () => {
    let callbacks: any; let finishHistory!: (value: any[]) => void;
    const kernel = { connect: jest.fn(), dispose: jest.fn().mockResolvedValue(undefined), openSession: jest.fn().mockResolvedValue({ sessionId: 's' }),
      setModel: jest.fn(), setMode: jest.fn(), cancel: jest.fn(), prompt: jest.fn(async () => {
        callbacks.onNotification({ sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'acp-read',
          title: 'read: /vault/note.md', kind: 'read', status: 'in_progress' } });
        return { stopReason: 'end_turn' };
      }) };
    const history = jest.fn().mockImplementation(() => new Promise(resolve => { finishHistory = resolve; }));
    const session = new HermesExecutionSession({ settings: {}, getActiveEnvironmentVariables: () => '' } as never, {
      interactionPort: {} as never, lifecycle: 'persistent', nativePersistence: 'provider-default', vaultWorkingDirectory: '/vault',
    }, { createKernel: options => { callbacks = options; return kernel; }, loadNativeHistory: history });
    const request = { configuration: { model: 'hermes:openrouter:acme/model' }, input: [{ type: 'text', text: 'Hello' }], signal: new AbortController().signal } as never;
    const run = session.execute(request);
    await tick();
    run.cancel();
    finishHistory([{ id: 'u', role: 'user', content: 'Hello', timestamp: Date.now() }, { id: 'a', role: 'assistant', content: '', timestamp: Date.now(),
      toolCalls: [{ id: 'native', name: 'read_file', input: { path: '/vault/note.md' }, status: 'completed', result: '{"content":"late"}' }] }]);
    const events = []; for await (const event of run.events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'cancelled' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'tool_completed', content: '{"content":"late"}' }));
    await session.dispose();
  });
  it('closes missing results when Hermes begins the next reasoning step', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'search-1', title: 'search', kind: 'search', status: 'in_progress' } });
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Considering results' } } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events.findIndex(event => event.type === 'tool_completed')).toBeLessThan(events.findIndex(event => event.type === 'thinking_delta'));
    await session.dispose();
  });
  it('accepts input when Hermes emits tool activity before the prompt returns', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'write-1', title: 'write', kind: 'edit', status: 'in_progress' } });
      throw new Error('connection closed');
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events.findIndex(event => event.type === 'turn_started' && event.accepted)).toBeLessThan(events.findIndex(event => event.type === 'tool_started'));
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_started', accepted: true }));
    await session.dispose();
  });
  it('correlates the native user message ID even after early input acceptance', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi' } } });
      return { stopReason: 'end_turn', userMessageId: 'native-user' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn_started', accepted: true, nativeUserMessageId: 'native-user' }));
    await session.dispose();
  });
  it('does not treat replayed history as acceptance of the next turn', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.openSession.mockImplementationOnce(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Previous answer' } } });
      throw new Error('session load failed');
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events.some(event => event.type === 'turn_started')).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: 'execution_error' });
    await session.dispose();
  });
  it('keeps the provider result when Hermes reports tool completion', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: {
        sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'read: probe.txt', kind: 'read', status: 'in_progress',
      } });
      callbacks().onNotification({ sessionId: 'session-1', update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', rawOutput: 'File content',
      } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    const completed = events.filter(event => event.type === 'tool_completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ toolCallId: 'read-1', isError: false });
    await session.dispose();
  });
  it('finishes only the missing results from a parallel tool batch', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      for (const [id, kind] of [['one', 'read'], ['two', 'edit'], ['three', 'execute']]) {
        callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: id, title: id, kind, status: 'in_progress' } });
      }
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'two', status: 'failed', rawOutput: 'denied' } });
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    const completed = events.filter(event => event.type === 'tool_completed');
    expect(completed.map(event => event.toolCallId)).toEqual(['two', 'one', 'three']);
    expect(completed[0]).toMatchObject({ toolCallId: 'two', isError: true });
    await session.dispose();
  });
  it('marks unfinished tools as interrupted when the user cancels', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(() => new Promise(() => undefined));
    const run = session.execute(request); await tick();
    callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'shell-1', title: 'terminal', kind: 'execute', status: 'in_progress' } });
    run.cancel();
    const events = []; for await (const event of run.events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'shell-1', isError: true, content: expect.stringContaining('interrupted') }));
    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    expect(session.getStatus()).toBe('idle');
    await session.dispose();
  });
  it('can start a new turn after a cancelled turn', async () => {
    const { session, request, kernel } = setup();
    kernel.prompt.mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce({ stopReason: 'end_turn' });
    const first = session.execute(request); await tick(); first.cancel();
    const firstEvents = []; for await (const event of first.events) firstEvents.push(event);
    const secondEvents = []; for await (const event of session.execute(request).events) secondEvents.push(event);
    expect(firstEvents.at(-1)).toMatchObject({ type: 'cancelled' });
    expect(secondEvents.at(-1)).toMatchObject({ type: 'turn_completed' });
    expect(session.getStatus()).toBe('idle');
    await session.dispose();
  });
  it('marks unfinished tools as interrupted when the process fails', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'edit', kind: 'edit', status: 'in_progress' } });
      throw new Error('process exited');
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'edit-1', isError: true, content: expect.stringContaining('interrupted') }));
    expect(events.at(-1)).toMatchObject({ type: 'execution_error' });
    await session.dispose();
  });
  it('closes unfinished tools if Hermes ends without another message', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'session-1', update: { sessionUpdate: 'tool_call', toolCallId: 'search-1', title: 'search', kind: 'search', status: 'in_progress' } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_completed', toolCallId: 'search-1' }));
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' });
    await session.dispose();
  });
  it('ignores tool notifications belonging to a different session', async () => {
    const { session, request, kernel, callbacks } = setup();
    kernel.prompt.mockImplementation(async () => {
      callbacks().onNotification({ sessionId: 'another-session', update: { sessionUpdate: 'tool_call', toolCallId: 'other', title: 'read', kind: 'read', status: 'in_progress' } });
      return { stopReason: 'end_turn' };
    });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events.some(event => event.type === 'tool_started' || event.type === 'tool_completed')).toBe(false);
    await session.dispose();
  });
  it('reports a cancelled ACP turn as cancelled', async () => {
    const { session, request, kernel } = setup();
    kernel.prompt.mockResolvedValue({ stopReason: 'cancelled' });
    const events = []; for await (const event of session.execute(request).events) events.push(event);
    expect(events).toContainEqual(expect.objectContaining({ type: 'cancelled' }));
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'turn_completed' }));
    await session.dispose();
  });
});
