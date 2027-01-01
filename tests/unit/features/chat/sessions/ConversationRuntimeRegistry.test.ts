import { ConversationRuntime } from '@/features/chat/sessions/ConversationRuntime';
import { ConversationRuntimeRegistry } from '@/features/chat/sessions/ConversationRuntimeRegistry';

it('retires a closed conversation even when its final persistence fails', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'retired', conversationId: 'deleted', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  const dispose = jest.fn().mockResolvedValue(undefined);
  runtime.setExecutionCoordinator({ dispose, stopSessionWork: jest.fn().mockResolvedValue(undefined) } as any);
  runtime.controllers.conversationController = { save: jest.fn().mockRejectedValue(new Error('save failed')) } as any;
  registry.register(runtime);
  await expect(registry.retire(runtime)).rejects.toThrow('save failed');
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(runtime.lifecycleState).toBe('closing');
  expect(registry.get('deleted')).toBeNull();
});

it('reserves a conversation before hydration so concurrent panes share one runtime', async () => {
  const registry = new ConversationRuntimeRegistry();
  let hydrate!: () => void;
  const create = jest.fn(async () => {
    await new Promise<void>(resolve => { hydrate = resolve; });
    return new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  });
  const first = registry.getOrCreate('conversation-1', create);
  const second = registry.getOrCreate('conversation-1', create);
  await Promise.resolve();
  expect(create).toHaveBeenCalledTimes(1);
  hydrate();
  const runtime = await first;
  expect(await second).toBe(runtime);
  expect(registry.get('conversation-1')).toBe(runtime);
});

it('retains a detached runtime and fences cleanup from its previous presentation', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = await registry.getOrCreate('conversation-1', async () => new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'cold', draftModel: null }));
  const first = registry.attach(runtime.id, 'pane-1');
  expect(first.kind).toBe('attached');
  const duplicate = registry.attach(runtime.id, 'pane-2');
  expect(duplicate).toEqual({ kind: 'existing', handle: first.handle });
  registry.detach(first.handle);
  const current = registry.attach(runtime.id, 'pane-2');
  expect(registry.detach(first.handle)).toBe(false);
  expect(registry.getAttachment(runtime.id)).toBe(current.handle);
  expect(registry.get('conversation-1')).toBe(runtime);
});

it('fences admission synchronously on unload and disposes a runtime created by an earlier reservation', async () => {
  const disposed = jest.fn(async () => undefined);
  const registry = new ConversationRuntimeRegistry(disposed);
  let hydrate!: () => void;
  const runtime = new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  const creation = registry.getOrCreate('conversation-1', async () => {
    await new Promise<void>(resolve => { hydrate = resolve; });
    return runtime;
  });
  const rejected = creation.catch(error => error);
  await Promise.resolve();
  const unloading = registry.dispose();
  await expect(registry.getOrCreate('other', async () => runtime)).rejects.toThrow('closed');
  hydrate();
  await unloading;
  await expect(rejected).resolves.toBeInstanceOf(Error);
  expect(disposed).toHaveBeenCalledTimes(1);
  expect(disposed).toHaveBeenCalledWith(runtime);
  expect(registry.get('conversation-1')).toBeNull();
});

it('reports cleanup failure from a runtime that finishes creating during unload', async () => {
  const registry = new ConversationRuntimeRegistry(async () => { throw new Error('Could not drain runtime'); });
  let hydrate!: () => void;
  const creation = registry.getOrCreate('conversation-1', async () => {
    await new Promise<void>(resolve => { hydrate = resolve; });
    return new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  });
  const rejected = creation.catch(error => error);
  await Promise.resolve();
  const unloading = registry.dispose();
  hydrate();
  await expect(unloading).rejects.toThrow('cleanup failed');
  await expect(rejected).resolves.toBeInstanceOf(Error);
});

it('finds adopted drafts by their current conversation binding and releases only the adopted runtime', () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'draft-1', conversationId: null, providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  const release = registry.register(runtime);
  runtime.state.currentConversationId = 'created-conversation';
  expect(registry.get('created-conversation')).toBe(runtime);
  runtime.state.currentConversationId = 'replacement-conversation';
  expect(registry.get('created-conversation')).toBeNull();
  expect(registry.get('replacement-conversation')).toBe(runtime);
  release();
  expect(registry.getAll()).toEqual([]);
});

it('reports and stops work without any presentation, waiting for turn persistence and preserving siblings', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  const sibling = new ConversationRuntime({ id: 'runtime-2', conversationId: 'conversation-2', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  registry.register(runtime);
  registry.register(sibling);
  runtime.state.isStreaming = true;
  sibling.state.isStreaming = true;
  let finish!: () => void;
  runtime.activeTurn = new Promise<void>(resolve => { finish = resolve; });
  const cancel = jest.fn();
  runtime.controllers.inputController = { cancelStreaming: cancel } as any;
  let stopped = false;
  const pending = registry.stop('conversation-1').then(() => { stopped = true; });
  await Promise.resolve();
  expect(registry.isRunning('conversation-1')).toBe(true);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(stopped).toBe(false);
  runtime.state.isStreaming = false;
  runtime.activeTurn = null;
  finish();
  await pending;
  expect(registry.isRunning('conversation-1')).toBe(false);
  expect(registry.isRunning('conversation-2')).toBe(true);
});

it('publishes work changes after presentation callbacks detach without refreshing on every text delta', () => {
  const changed = jest.fn();
  const registry = new ConversationRuntimeRegistry(undefined, changed);
  const runtime = new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  const release = registry.register(runtime);
  const detach = runtime.bindPresentationCallbacks('pane', {});
  detach();
  changed.mockClear();
  runtime.state.isStreaming = true;
  runtime.state.messages = [];
  runtime.state.messages = [];
  expect(changed).toHaveBeenCalledTimes(1);
  release();
  changed.mockClear();
  runtime.state.isStreaming = false;
  expect(changed).not.toHaveBeenCalled();
});

it('still stops native background work when the foreground turn fails', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'runtime-1', conversationId: 'conversation-1', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  const stopSessionWork = jest.fn(async () => undefined);
  runtime.setExecutionCoordinator({ cancel: jest.fn(), stopSessionWork } as any);
  runtime.activeTurn = Promise.reject(new Error('Turn persistence failed'));
  registry.register(runtime);
  await expect(registry.stop('conversation-1')).rejects.toThrow('Turn persistence failed');
  expect(stopSessionWork).toHaveBeenCalledTimes(1);
});

it('shares retirement with unload and refuses new work or attachments while closing', async () => {
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const dispose = jest.fn(() => gate);
  const registry = new ConversationRuntimeRegistry(dispose);
  const runtime = new ConversationRuntime({ id: 'r', conversationId: 'c', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  registry.register(runtime);
  const first = registry.retire(runtime);
  const second = registry.retire(runtime);
  runtime.lifecycleState = 'warm';
  expect(runtime.lifecycleState).toBe('closing');
  expect(runtime.enqueueBackgroundWork(async () => undefined)).toBeNull();
  expect(() => registry.attach('r', 'pane')).toThrow();
  await expect(registry.getOrCreate('c', jest.fn())).rejects.toThrow();
  const unloading = registry.dispose();
  finish();
  await Promise.all([first, second, unloading]);
  expect(dispose).toHaveBeenCalledTimes(1);
  expect(runtime.releaseRegistration).toBeNull();
});

it('drains queued background work even when session cancellation fails', async () => {
  const runtime = new ConversationRuntime({ id: 'r', conversationId: 'c', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const events: string[] = [];
  runtime.enqueueBackgroundWork(async () => { await gate; events.push('drained'); });
  runtime.setExecutionCoordinator({ stopSessionWork: async () => { throw new Error('stop failed'); } } as any);
  const stopped = runtime.stop().finally(() => { events.push('stopped'); });
  const rejection = stopped.catch((error: Error) => error.message);
  await new Promise<void>(resolve => setImmediate(resolve));
  finish();
  await expect(rejection).resolves.toBe('stop failed');
  expect(events).toEqual(['drained', 'stopped']);
});

describe('idle retention', () => {
  function setup(limit = 3) {
    const release = jest.fn(async (_id: string, eligible: () => boolean) => eligible());
    const onError = jest.fn();
    const registry = new ConversationRuntimeRegistry(undefined, undefined, { limit, release, onError });
    function detach(id: string) {
      const runtime = new ConversationRuntime({ id, conversationId: id, providerId: 'claude', lifecycleState: 'cold', draftModel: null });
      runtime.hydrationState = 'ready';
      registry.register(runtime);
      registry.detach(registry.attach(id, 'view').handle);
      return runtime;
    }
    return { registry, release, detach, onError };
  }

  it('retains the three most recently detached eligible conversations out of 100', async () => {
    const { registry, release, detach } = setup();
    for (let index = 0; index < 100; index++) detach(String(index));
    await registry.trimDetached();
    expect(registry.getAll().map(runtime => runtime.id)).toEqual(['97', '98', '99']);
    expect(release).toHaveBeenCalledTimes(97);
    const handle = registry.attach('97', 'other').handle;
    registry.detach(handle);
    detach('100');
    await registry.trimDetached();
    expect(registry.get('97')).toBeTruthy();
    expect(registry.get('98')).toBeNull();
    await registry.dispose();
  });

  it('keeps work, approvals, unsaved changes, drafts and file context even past the limit', async () => {
    const { registry, detach, release } = setup(0);
    detach('active').state.isStreaming = true;
    detach('dirty').state.hasPendingConversationSave = true;
    detach('draft').composer.value = 'unsent';
    detach('rewind').state.isRewinding = true;
    detach('notes').retainedFileContext = { files: ['a'], manualFiles: ['a'], currentNoteSent: false, sessionStarted: true };
    detach('approval').state.interactions.requestLocalPlanApproval(
      { kind: 'local-plan', interactionId: 'approve' }, new AbortController().signal,
    );
    const open = detach('open');
    registry.attach(open.id, 'other');
    await registry.trimDetached();
    expect(release).not.toHaveBeenCalled();
    expect(registry.getAll()).toHaveLength(7);
    await registry.dispose();
  });

  it('cancels an in-flight release if another presentation attaches', async () => {
    const { registry, detach, release } = setup(0);
    const runtime = detach('one');
    let resume!: () => void;
    let started!: () => void;
    const barrier = new Promise<void>(resolve => { resume = resolve; });
    const releasing = new Promise<void>(resolve => { started = resolve; });
    release.mockImplementationOnce(async (_id, eligible) => {
      started();
      await barrier;
      return eligible();
    });
    const trimming = registry.trimDetached();
    await releasing;
    const replacement = registry.attach(runtime.id, 'replacement');
    resume();
    await trimming;
    expect(registry.getAttachment(runtime.id)).toEqual(replacement.handle);
    expect(registry.get('one')).toBe(runtime);
    expect(runtime.lifecycleState).toBe('cold');
    await registry.dispose();
  });

  it('keeps a failed flush recoverable and retries on the next trim', async () => {
    const { registry, detach, onError } = setup(0);
    const runtime = detach('one');
    jest.spyOn(runtime, 'flushComposerDraft').mockRejectedValueOnce(new Error('disk'));
    await registry.trimDetached();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(registry.get('one')).toBe(runtime);
    await registry.trimDetached();
    expect(registry.get('one')).toBeNull();
  });
});

it('joins an idle retirement before allocating a replacement and releases the old coordinator once', async () => {
  let started!: () => void;
  let finish!: () => void;
  const retiring = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const release = jest.fn(async () => true);
  const registry = new ConversationRuntimeRegistry(undefined, undefined, { limit: 0, release, onError: jest.fn() });
  const binding = { id: 'old', conversationId: 'c', providerId: 'claude', lifecycleState: 'cold', draftModel: null } as const;
  const old = new ConversationRuntime({ ...binding });
  const dispose = jest.fn(async () => { started(); await gate; });
  old.setExecutionCoordinator({ state: 'absent', dispose } as any);
  registry.register(old);
  registry.detach(registry.attach(old.id, 'view').handle);
  const trim = registry.trimDetached();
  await retiring;
  const create = jest.fn(async () => new ConversationRuntime({ ...binding, id: 'replacement' }));
  const reading = registry.getOrCreate('c', create);
  expect(create).not.toHaveBeenCalled();
  finish();
  await trim;
  expect((await reading).id).toBe('replacement');
  expect(dispose).toHaveBeenCalledTimes(1);
  await registry.dispose();
});

it('drains both input stores before unregistering and preserves independent failures', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'closing', conversationId: 'one', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  const stop = new Error('stop');
  const draft = new Error('draft');
  const save = jest.fn(async () => undefined);
  runtime.controllers.conversationController = { save } as any;
  jest.spyOn(runtime, 'stop').mockRejectedValue(stop);
  jest.spyOn(runtime, 'disposeComposerDraft').mockRejectedValue(draft);
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  jest.spyOn(runtime, 'disposeFollowUps').mockReturnValue(gate);
  const dispose = jest.spyOn(runtime, 'disposeModels');
  registry.register(runtime);
  const retiring = registry.retire(runtime).catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 0));
  const before = [registry.get('one') === runtime, dispose.mock.calls.length];
  unblock();
  const error = await retiring;
  expect(before).toEqual([true, 0]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(AggregateError);
  expect(error.errors).toEqual([stop, draft]);
  expect(registry.get('one')).toBeNull();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('does not publish an unsettled turn after cancellation fails', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'closing', conversationId: 'one', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  const save = jest.fn();
  runtime.controllers.conversationController = { save } as any;
  runtime.activeTurn = new Promise<void>(() => undefined);
  jest.spyOn(runtime, 'stop').mockRejectedValue(new Error('still running'));
  registry.register(runtime);
  await expect(registry.retire(runtime)).rejects.toThrow('still running');
  expect(save).not.toHaveBeenCalled();
});

it('continues shutdown when a synchronous cancellation throws', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'cancel', conversationId: 'one', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  runtime.services.titleGenerationService = { cancel: () => { throw new Error('cancel failed'); } } as any;
  const dispose = jest.spyOn(runtime, 'disposeModels');
  registry.register(runtime);
  await expect(registry.retire(runtime)).rejects.toThrow('cancel failed');
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('joins an active turn and stops the native session even if input cancellation throws', async () => {
  const registry = new ConversationRuntimeRegistry();
  const runtime = new ConversationRuntime({ id: 'turn', conversationId: 'one', providerId: 'claude', lifecycleState: 'warm', draftModel: null });
  const stopSessionWork = jest.fn(async () => undefined);
  const dispose = jest.fn(async () => undefined);
  runtime.setExecutionCoordinator({ stopSessionWork, dispose } as any);
  runtime.controllers.inputController = { cancelStreaming: () => { throw new Error('input'); } } as any;
  let finish!: () => void;
  runtime.activeTurn = new Promise<void>(resolve => { finish = resolve; });
  registry.register(runtime);
  const retired = registry.retire(runtime).catch(error => error);
  await new Promise(resolve => setTimeout(resolve, 0));
  const disposedEarly = dispose.mock.calls.length;
  finish();
  expect((await retired).message).toBe('input');
  expect(disposedEarly).toBe(0);
  expect(stopSessionWork).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('refreshes detached task counts without changing foreground or retention state', () => {
  const changed = jest.fn();
  const registry = new ConversationRuntimeRegistry(undefined, changed);
  const runtime = new ConversationRuntime({ id: 'owner', conversationId: 'owner', providerId: 'claude', lifecycleState: 'cold', draftModel: null });
  registry.register(runtime);
  let tasks = 0;
  let publish = () => {};
  const unsubscribe = jest.fn();
  runtime.setExecutionCoordinator({
    getBackgroundTasks: () => Array.from({ length: tasks }),
    subscribeBackgroundTasks(listener: () => void) {
      publish = listener;
      return unsubscribe;
    },
  } as any);
  changed.mockClear();
  for (tasks of [2, 1, 0]) {
    publish();
    expect(runtime.backgroundTaskCount).toBe(tasks);
    expect(runtime.isRunning).toBe(false);
    expect(runtime.hasWork).toBe(false);
  }
  expect(changed).toHaveBeenCalledTimes(3);
  runtime.setExecutionCoordinator(null);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});
