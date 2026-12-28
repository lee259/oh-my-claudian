import { ComposerDraftStorage } from '@/core/bootstrap/ComposerDraftStorage';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { Conversation } from '@/core/types';
import { createQueuedMessage } from '@/features/chat/controllers/QueuedTurn';
import { ConversationRuntime } from '@/features/chat/sessions/ConversationRuntime';
import { rewriteVaultPathAfterRename } from '@/utils/path';

function createState() {
  return {
    conversationId: null,
    draftModel: null,
    id: 'tab-1',
    lifecycleState: 'cold' as const,
    providerId: 'claude' as const,
  };
}

describe('ConversationRuntime', () => {
  it('reopens follow-ups paused with their original order and context, without replaying an interrupted handoff', async () => {
    const files = new Map<string, string>();
    const adapter = {
      verifyManagedPath: async (path: string) => files.has(path),
      ensureManagedFolder: async () => undefined,
      readManagedFile: async (path: string) => files.get(path)!,
      writeManagedFile: async (path: string, data: string) => { files.set(path, data); },
      removeManagedFile: async (path: string) => { files.delete(path); },
    };
    const image = { id: 'img', name: 'diagram.png', mediaType: 'image/png', data: 'YWJj', size: 3, source: 'file' } as const;
    const binding = { ...createState(), conversationId: 'c1' };
    const original = new ConversationRuntime({ ...binding });
    await original.initializeFollowUps(new ComposerDraftStorage(adapter as never), jest.fn());
    const queue = original.state.followUps;
    queue.enqueue('in-flight', createQueuedMessage('Check indexing', { text: 'Check indexing' }));
    expect(queue.takeNext()?.id).toBe('in-flight');
    queue.enqueue('first', createQueuedMessage('Expand @note.md', {
      text: 'Expand @Folder/note.md', contextFiles: ['Folder/note.md'], images: [image],
      enabledMcpServers: new Set(['notes']),
    }));
    queue.enqueue('second', createQueuedMessage('Review the result', { text: 'Review the result' }));
    queue.enqueue('accepted', createQueuedMessage('Already delivered', { text: 'Already delivered' }));
    queue.setStatus('accepted', 'accepted');
    await original.flushFollowUps();
    await original.disposeFollowUps();

    const reopened = new ConversationRuntime({ ...binding });
    await reopened.initializeFollowUps(new ComposerDraftStorage(adapter as never), jest.fn());
    const restored = reopened.state.followUps;
    expect(restored.items.map(item => [item.id, item.status])).toEqual([
      ['in-flight', 'uncertain'], ['first', 'queued'], ['second', 'queued'],
    ]);
    expect(restored.takeNext()).toBeNull();
    restored.resume();
    expect(restored.takeNext()).toMatchObject({
      id: 'first',
      message: {
        content: 'Expand @note.md',
        turnRequest: {
          text: 'Expand @Folder/note.md', images: [image],
          contextFiles: ['Folder/note.md'], enabledMcpServers: new Set(['notes']),
        },
      },
    });
    restored.remove('first');
    expect(restored.takeNext()?.id).toBe('second');
    restored.remove('second');
    expect(restored.takeNext()).toBeNull();
    await reopened.disposeFollowUps();
  });

  it('continues saving new drafts after an initial read fails', async () => {
    const runtime = new ConversationRuntime(createState());
    const error = new Error('disk temporarily unavailable');
    const storage = { readDraft: jest.fn().mockRejectedValueOnce(error), write: jest.fn().mockResolvedValue(undefined) };
    const onError = jest.fn();
    await runtime.initializeComposerDraft(storage as never, onError);
    expect(onError).toHaveBeenCalledWith(error);
    expect(storage.write).not.toHaveBeenCalled();
    runtime.composer.value = 'new unsent text';
    await runtime.flushComposerDraft();
    expect(storage.write).toHaveBeenCalledWith('tab', 'tab-1', 'new unsent text', []);
    await runtime.disposeComposerDraft();
  });

  it('keeps the original current note when saving before prompt edit disposal', () => {
    const runtime = new ConversationRuntime(createState());
    let currentNote: string | null = 'original.md';
    const ui = { fileContextManager: { getCurrentNotePath: () => currentNote } };
    runtime.presentation = { ui } as never;
    runtime.captureMetadataContext();
    Object.assign(ui, { promptEdit: { dispose: jest.fn() } });
    currentNote = null;
    runtime.captureMetadataContext();

    expect(runtime.context.snapshot.currentNote).toBe('original.md');
  });

  it('keeps retained manual context in sync when a note or its parent is renamed', () => {
    const runtime = new ConversationRuntime(createState());
    runtime.context.capture({ currentNote: 'old/note.md', externalContextPaths: ['/outside'], enabledMcpServers: ['server'] });
    runtime.retainedFileContext = {
      files: ['old/note.md', 'old/other.md', 'older/keep.md'],
      manualFiles: ['old/note.md', 'older/keep.md'],
      currentNoteSent: true, sessionStarted: true,
    };
    const rewrite = (value: string) => rewriteVaultPathAfterRename(value, 'old', 'new', true) ?? value;
    runtime.rewriteLinkedVaultPaths(rewrite);
    expect(runtime.context.snapshot).toEqual({ currentNote: 'new/note.md', externalContextPaths: ['/outside'], enabledMcpServers: ['server'] });
    expect(runtime.retainedFileContext).toEqual({
      files: ['new/note.md', 'new/other.md', 'older/keep.md'],
      manualFiles: ['new/note.md', 'older/keep.md'],
      currentNoteSent: true, sessionStarted: true,
    });
  });

  it('does not publish history after retirement begins during a reload', async () => {
    const runtime = new ConversationRuntime({ ...createState(), conversationId: 'c1', providerId: 'codex' });
    runtime.hydrationState = 'ready';
    const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      readNativeHistoryRevision: jest.fn(),
    } as any);
    try {
      const current = await runtime.ensureNativeHistoryCurrent({
        getConversationSync: () => null,
        readNativeHistoryRevision: async () => 'revision',
        reloadNativeHistory: async () => {
          runtime.lifecycleState = 'closing';
          return { messages: [{ id: 'late' }] } as any;
        },
      });
      expect(current).toBe(false);
      expect(runtime.state.messages).toEqual([]);
    } finally {
      history.mockRestore();
    }
  });

  it('distinguishes a new unwritten session after rewind from missing history in the same session', async () => {
    const runtime = new ConversationRuntime({ ...createState(), conversationId: 'c1', providerId: 'antigravity' });
    runtime.hydrationState = 'ready';
    const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      readNativeHistoryRevision: jest.fn(),
    } as any);
    let sessionId: string | null = 'original';
    let revision: string | null = 'saved';
    const host = {
      getConversationSync: () => ({ sessionId }),
      readNativeHistoryRevision: async () => revision,
      reloadNativeHistory: async () => ({ id: 'c1', providerId: 'antigravity', messages: [] }),
    } as any;
    try {
      expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
      revision = null;
      expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(false);
      sessionId = 'child';
      expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
      revision = 'child-first-turn';
      expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
      sessionId = null;
      revision = null;
      expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
    } finally {
      history.mockRestore();
    }
  });

  it('reloads changed native history only after cooling the old execution owner', async () => {
    const runtime = new ConversationRuntime({ ...createState(), conversationId: 'c1', providerId: 'codex' });
    runtime.hydrationState = 'ready';
    runtime.state.messages = [{ id: 'old', role: 'user', content: 'old', timestamp: 1 }];
    let revision = 'first';
    const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      readNativeHistoryRevision: jest.fn(),
    } as any);
    const coordinator = { state: 'idle', canCool: jest.fn(() => true), cool: jest.fn(async () => undefined) };
    runtime.setExecutionCoordinator(coordinator as any);
    const host = {
      readNativeHistoryRevision: jest.fn(async () => revision),
      reloadNativeHistory: jest.fn(async () => ({ id: 'c1', providerId: 'codex', messages: [
        { id: 'new', role: 'user', content: 'external', timestamp: 2 },
      ] })),
    } as any;
    expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
    expect(coordinator.cool).toHaveBeenCalledTimes(1);
    expect(runtime.state.messages[0].content).toBe('external');
    revision = 'second';
    expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
    expect(coordinator.cool).toHaveBeenCalledTimes(2);
    expect(host.reloadNativeHistory).toHaveBeenCalledWith('c1');
    expect(runtime.state.messages[0].content).toBe('external');
    history.mockRestore();
  });

  it('hides the welcome surface after reloading native history into a conversation', async () => {
    const runtime = new ConversationRuntime({ ...createState(), conversationId: 'c1', providerId: 'codex' });
    runtime.hydrationState = 'ready';
    runtime.state.messages = [{ id: 'old', role: 'user', content: 'old', timestamp: 1 }];
    const welcomeEl = {} as HTMLElement;
    runtime.messagePresentation.attach({ renderMessages: jest.fn(() => welcomeEl) } as any);
    const updateWelcomeVisibility = jest.fn();
    runtime.controllers.conversationController = {
      getGreeting: () => 'How is it going?',
      updateWelcomeVisibility,
    } as any;
    const presentation = { dom: { welcomeEl: null } } as any;
    runtime.presentation = presentation;
    const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      readNativeHistoryRevision: jest.fn(),
    } as any);
    const coordinator = { state: 'idle', canCool: jest.fn(() => true), cool: jest.fn(async () => undefined) };
    runtime.setExecutionCoordinator(coordinator as any);
    const host = {
      readNativeHistoryRevision: jest.fn(async () => 'first'),
      reloadNativeHistory: jest.fn(async () => ({ id: 'c1', providerId: 'codex', messages: [
        { id: 'new', role: 'user', content: 'external', timestamp: 2 },
      ] })),
    } as any;

    expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
    expect(presentation.dom.welcomeEl).toBe(welcomeEl);
    expect(updateWelcomeVisibility).toHaveBeenCalledTimes(1);
    history.mockRestore();
  });

  it('refuses a changed native history while background work owns the execution', async () => {
    const runtime = new ConversationRuntime({ ...createState(), conversationId: 'c1', providerId: 'codex' });
    runtime.hydrationState = 'ready';
    let revision = 'first';
    const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      readNativeHistoryRevision: jest.fn(),
    } as any);
    const host = {
      readNativeHistoryRevision: jest.fn(async () => revision),
      reloadNativeHistory: jest.fn(async () => ({ id: 'c1', providerId: 'codex', messages: [] })),
    } as any;
    expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(true);
    host.reloadNativeHistory.mockClear();

    let finish!: () => void;
    runtime.enqueueBackgroundWork(() => new Promise<void>(resolve => { finish = resolve; }));
    revision = 'second';
    expect(await runtime.ensureNativeHistoryCurrent(host)).toBe(false);
    expect(host.reloadNativeHistory).not.toHaveBeenCalled();

    finish();
    await runtime.awaitBackgroundWork();
    history.mockRestore();
  });

  it('refreshes history for the reserved preflight turn without treating it as provider work', async () => {
    const runtime = new ConversationRuntime({ ...createState(), conversationId: 'c1', providerId: 'codex' });
    runtime.hydrationState = 'ready';
    const turn = new Promise<void>(() => undefined);
    const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      readNativeHistoryRevision: jest.fn(),
    } as any);
    const coordinator = { state: 'idle', canCool: jest.fn(() => false), cool: jest.fn(),
      coolForHistoryRefresh: jest.fn(async () => undefined) };
    runtime.setExecutionCoordinator(coordinator as any);
    const host = {
      readNativeHistoryRevision: jest.fn(async () => { runtime.activeTurn = turn; return 'revision'; }),
      reloadNativeHistory: jest.fn(async () => ({ id: 'c1', providerId: 'codex', messages: [] })),
    } as any;
    expect(await runtime.ensureNativeHistoryCurrent(host, { preflight: true })).toBe(true);
    expect(coordinator.coolForHistoryRefresh).toHaveBeenCalledWith(turn);
    expect(host.reloadNativeHistory).toHaveBeenCalledWith('c1');
    history.mockRestore();
  });

  it('reports queued background work until it settles', async () => {
    let release!: () => void;
    const onWorkChanged = jest.fn();
    const session = new ConversationRuntime(createState(), onWorkChanged);
    const pending = session.enqueueBackgroundWork(() => new Promise<void>((resolve) => {
      release = resolve;
    }));

    expect(session.hasBackgroundWork).toBe(true);
    expect(onWorkChanged).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    await Promise.resolve();
    release();
    await pending;
    await Promise.resolve();

    expect(session.hasBackgroundWork).toBe(false);
    expect(onWorkChanged).toHaveBeenCalledTimes(2);
  });
});

it('publishes model changes after presentation callbacks detach and fences old callback cleanup', () => {
  const runtime = new ConversationRuntime(createState());
  const previous = jest.fn();
  const current = jest.fn();
  const changes = jest.fn();
  runtime.subscribe(changes);
  const detach = runtime.bindPresentationCallbacks('pane', { onStreamingStateChanged: previous });
  runtime.state.isStreaming = true;
  detach();
  runtime.state.isStreaming = false;
  runtime.bindPresentationCallbacks('pane', { onStreamingStateChanged: current });
  detach();
  runtime.state.isStreaming = true;
  expect(previous.mock.calls).toEqual([[true]]);
  expect(current.mock.calls).toEqual([[true]]);
  expect(changes).toHaveBeenCalledTimes(3);
});

it('retains review attention after detach without keeping a presentation callback alive', () => {
  const runtime = new ConversationRuntime(createState());
  let revision = 1;
  runtime.presentation = { epoch: Symbol('pane'), isActive: () => false, getActivationRevision: () => revision } as any;
  const stale = runtime.captureReviewableSettlement('completed');
  revision++;
  stale();
  expect(runtime.state.attention).toBeNull();
  const target = { messageId: 'background-reply', nativeMessageId: 'native-reply' };
  const detached = runtime.captureReviewableSettlement('completed', target);
  runtime.presentation = null;
  detached();
  expect(runtime.state.attention).toMatchObject({ kind: 'review', outcome: 'completed', target });
});


describe('incomplete history retry', () => {
  afterEach(() => jest.restoreAllMocks());
  const conversation: Conversation = { id: 'conversation', providerId: 'claude', title: 'History',
    createdAt: 1, lastActivityAt: 1, sessionId: null, messages: [] };

  function runtimeWithDiagnostic() {
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      needsConversationHistoryHydration: (projection: Conversation) => projection.messages[0]?.content === 'Unavailable',
    } as any);
    const runtime = new ConversationRuntime({ ...createState(), conversationId: conversation.id });
    runtime.hydrationState = 'ready';
    runtime.state.messages = [{ id: 'diagnostic', role: 'assistant', content: 'Unavailable', timestamp: 1 }];
    runtime.composer.value = 'Keep my draft';
    return runtime;
  }

  it('refreshes an incomplete idle projection without replacing the retained composer', async () => {
    const runtime = runtimeWithDiagnostic();
    const load = jest.fn(async () => ({ ...conversation,
      messages: [{ id: 'recovered', role: 'user' as const, content: 'Recovered', timestamp: 2 }] }));
    await runtime.retryIncompleteHistory(conversation, load);
    expect(runtime.state.messages[0].content).toBe('Recovered');
    expect(runtime.composer.value).toBe('Keep my draft');
    await runtime.retryIncompleteHistory(conversation, load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('does not hydrate a running runtime or overwrite work started during a retry', async () => {
    const runtime = runtimeWithDiagnostic();
    const load = jest.fn(async () => conversation);
    runtime.state.isStreaming = true;
    await runtime.retryIncompleteHistory(conversation, load);
    expect(load).not.toHaveBeenCalled();
    runtime.state.isStreaming = false;
    let resolve!: (value: Conversation) => void;
    const pending = runtime.retryIncompleteHistory(conversation, () => new Promise(next => { resolve = next; }));
    runtime.state.messages = [{ id: 'new', role: 'user', content: 'New work', timestamp: 3 }];
    resolve({ ...conversation, messages: [] });
    await pending;
    expect(runtime.state.messages[0].content).toBe('New work');
  });
});

it('reopens new edits without overwriting a valid draft that failed its first read', async () => {
  const files = new Map<string, string>();
  const read = jest.fn(async (path: string) => files.get(path)!);
  const open = () => new ComposerDraftStorage({
    verifyManagedPath: async (path: string) => files.has(path),
    ensureManagedFolder: async () => undefined,
    readManagedFile: read,
    writeManagedFile: async (path: string, data: string) => { files.set(path, data); },
    removeManagedFile: async (path: string) => { files.delete(path); },
    listManagedFolder: async () => ({ files: [...files.keys()], folders: [] }),
  } as never);
  const storage = open();
  await storage.write('tab', 'tab-1', 'old-unsent');
  const [path, original] = [...files][0];
  read.mockRejectedValueOnce(new Error('temporary outage'));
  const error = jest.fn();
  const runtime = new ConversationRuntime(createState());
  await runtime.initializeComposerDraft(storage, error);
  expect(error).toHaveBeenCalledTimes(1);
  runtime.composer.value = 'new-unsent';
  await runtime.disposeComposerDraft();
  const reopened = new ConversationRuntime(createState());
  await reopened.initializeComposerDraft(open(), error);
  expect(reopened.composer.value).toBe('new-unsent');
  expect(files.get(path)).toBe(original);
  await reopened.discardComposerDraft();
  expect(files.size).toBe(0);
});
