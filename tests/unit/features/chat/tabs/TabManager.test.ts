import { createMockEl } from '@test/helpers/MockElement';
import { Notice } from 'obsidian';

import { ProviderExecutionLifecycleRegistry } from '@/core/execution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { initializeTabUI } from '@/features/chat/tabs/Tab';
import { TabManager } from '@/features/chat/tabs/TabManager';

const mockInitializeTabExecution = jest.fn().mockResolvedValue(undefined);
const mockInitializeTabControllers = jest.fn();
const mockDestroyTab = jest.fn().mockResolvedValue(undefined);
const mockTabs: any[] = [];
const mockCreateTab = jest.fn((options: Record<string, any>) => createMockTab(options));
const mockChooseForkTarget = jest.fn();

function createMockTab(options: Record<string, any>): any {
  const tab = {
    id: options.tabId ?? `tab-${mockTabs.length + 1}`,
    conversationId: options.conversation?.id ?? null,
    draftModel: options.conversation ? null : 'claude-default',
    executionCoordinator: {
      copyInputsForFork: jest.fn().mockResolvedValue(undefined),
      notifyMayCool: jest.fn(),
      prepare: jest.fn().mockResolvedValue(undefined),
      state: 'absent',
    },
    hydrationState: options.conversation ? 'idle' : 'ready',
    lifecycleState: options.lifecycleState ?? 'cold',
    providerId: options.conversation?.providerId ?? 'claude',
    captureReviewableSettlement: options.captureReviewableSettlement ?? null,
    state: {
      acknowledgeReview: jest.fn(),
      attention: null,
      currentConversationId: options.conversation?.id ?? null,
      hasPendingConversationSave: false,
      isRewinding: false,
      isStreaming: false,
      isSwitchingConversation: false,
      messages: [],
      markReviewRequired: jest.fn(),
      needsAttention: false,
      requiresAction: false,
    },
    controllers: {
      conversationController: {
        createNew: jest.fn().mockResolvedValue(undefined),
        initializeWelcome: jest.fn(),
        loadActive: jest.fn().mockResolvedValue(undefined),
        save: jest.fn().mockResolvedValue(undefined),
        switchTo: jest.fn().mockResolvedValue(undefined),
      },
    },
    session: {
      discardComposerDraft: jest.fn().mockResolvedValue(undefined),
      disposeExecutionCoordinator: jest.fn().mockResolvedValue(undefined),
    },
    dom: {
      contentEl: createMockEl(),
      messagesEl: createMockEl(),
    },
    ui: {},
  };
  mockTabs.push(tab);
  return tab;
}

jest.mock('@/features/chat/tabs/Tab', () => ({
  activateTab: jest.fn(),
  createTab: (options: Record<string, any>) => mockCreateTab(options),
  deactivateTab: jest.fn(),
  detachTabPresentation: jest.fn(),
  destroyTab: (...args: unknown[]) => mockDestroyTab(...args),
  getTabTitle: jest.fn().mockReturnValue('Tab'),
  initializeTabRuntimeControllers: (...args: unknown[]) => mockInitializeTabControllers(...args),
  initializeTabExecution: (...args: unknown[]) => mockInitializeTabExecution(...args),
  initializeTabUI: jest.fn(),
  onProviderAvailabilityChanged: jest.fn().mockReturnValue(false),
  refreshTabWorkspaceServices: jest.fn(),
  wireTabInputEvents: jest.fn(),
}));

jest.mock('@/shared/modals/ForkTargetModal', () => ({
  chooseForkTarget: (...args: unknown[]) => mockChooseForkTarget(...args),
}));

const commandLoader = {
  invalidate: jest.fn(),
  getCacheFingerprint: jest.fn().mockReturnValue('commands-v1'),
  isAvailable: jest.fn().mockReturnValue(true),
  loadCommands: jest.fn().mockResolvedValue({
    status: 'ready',
    items: [{ description: 'Review changes', name: 'review' }],
  }),
};
const commandCatalog = {
  getDropdownConfig: jest.fn().mockReturnValue({}),
  listDropdownEntries: jest.fn().mockResolvedValue([]),
  setCommandSnapshot: jest.fn(),
};
const warmupPolicy = {
  resolveMode: jest.fn().mockReturnValue('none'),
};

jest.mock('@/core/providers/ProviderWorkspaceRegistry', () => ({
  ProviderWorkspaceRegistry: {
    ensureInitialized: jest.fn().mockResolvedValue(undefined),
    getCommandCatalog: jest.fn().mockImplementation(() => commandCatalog),
    getIfInitialized: jest.fn().mockReturnValue({}),
    getCommandLoader: jest.fn().mockImplementation(() => commandLoader),
    getTabWarmupPolicy: jest.fn().mockImplementation(() => warmupPolicy),
  },
}));

jest.mock('@/core/providers/ProviderRegistry', () => ({
  ProviderRegistry: {
    getCapabilities: jest.fn().mockReturnValue({
      providerId: 'claude',
      supportsProviderCommands: true,
    }),
    getConversationHistoryService: jest.fn().mockReturnValue({
      buildForkProviderState: jest.fn().mockReturnValue({ fork: true }),
    }),
    resolveProviderForModel: jest.fn().mockReturnValue('claude'),
  },
}));

function createPlugin(overrides: Record<string, unknown> = {}) {
  return {
    app: {
      vault: { adapter: { basePath: '/vault' } },
      workspace: {
        revealLeaf: jest.fn(),
        setActiveLeaf: jest.fn(),
      },
    },
    settings: {
      maxWarmAgentProcesses: 5,
      persistentExternalContextPaths: [],
    },
    providerHost: {
      executionLifecycleRegistry: {
        getProviderGeneration: jest.fn().mockReturnValue(0),
      },
    },
    createConversation: jest.fn().mockResolvedValue({
      id: 'forked',
      providerId: 'claude',
    }),
    deleteConversation: jest.fn().mockResolvedValue(undefined),
    findConversationAcrossViews: jest.fn().mockReturnValue(null),
    getAgentSkillResourceGeneration: jest.fn().mockReturnValue(0),
    getCachedConversation: jest.fn().mockReturnValue(null),
    getConversationById: jest.fn().mockResolvedValue(null),
    getConversationList: jest.fn().mockReturnValue([]),
    getConversationSync: jest.fn().mockReturnValue(null),
    updateConversation: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function createManager(plugin = createPlugin(), callbacks: Record<string, unknown> = {}) {
  const view = {
    leaf: {},
    getTabManager: jest.fn(),
  } as any;
  return {
    manager: new TabManager(plugin, createMockEl() as any, view, callbacks),
    plugin,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  reject: (error: unknown) => void;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolver, rejecter) => {
    resolve = resolver;
    reject = rejecter;
  });
  return { promise, reject, resolve };
}

function mockTabPaintDocument(hidden: boolean) {
  const frameRequested = deferred<void>();
  const ownerWindow = {
    requestAnimationFrame: jest.fn(() => {
      frameRequested.resolve(undefined);
      return 1;
    }),
    cancelAnimationFrame: jest.fn(),
  };
  const ownerDocument = Object.assign(new EventTarget(), { defaultView: ownerWindow, hidden });
  mockCreateTab.mockImplementationOnce(options => {
    const tab = createMockTab(options);
    tab.dom.contentEl.ownerDocument = ownerDocument;
    return tab;
  });
  return { frameRequested: frameRequested.promise, ownerDocument, ownerWindow };
}

describe('TabManager provider execution orchestration', () => {
  beforeEach(() => {
    mockTabs.length = 0;
    jest.clearAllMocks();
    warmupPolicy.resolveMode.mockReturnValue('none');
    commandLoader.loadCommands.mockResolvedValue({
      status: 'ready',
      items: [{ description: 'Review changes', name: 'review' }],
    });
  });

  it('retires only idle discarded blank runtimes on explicit close', async () => {
    const { manager, plugin } = createManager();
    const blank = await manager.createTab();
    const busy = await manager.createTab();
    await manager.createTab();
    const retire = jest.fn(() => {
      // The registry publishes a synchronous refresh to every remaining tab.
      expect(manager.getTab(blank!.id)).toBeNull();
    });
    plugin.conversationRuntimes = { retire, getAttachment: () => null };
    Object.defineProperty(busy!.session, 'hasWork', { value: true });
    await manager.closeTab(busy!.id);
    await manager.closeTab(blank!.id);
    expect(retire).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(blank!.session);
    expect(busy!.session.discardComposerDraft).not.toHaveBeenCalled();
  });

  it('creates tabs without installing runtime callbacks', async () => {
    const { manager } = createManager();

    const tab = await manager.createTab();

    expect(tab).not.toBeNull();
    expect(tab?.lifecycleState).toBe('cold');
    const options = mockCreateTab.mock.calls[0]?.[0];
    expect(options).not.toHaveProperty('onRuntimeInstalled');
    expect(options).not.toHaveProperty('defaultProviderId');
  });

  it('opens saved history when the owning window is already hidden', async () => {
    const { frameRequested, ownerWindow } = mockTabPaintDocument(true);
    const { manager } = createManager(createPlugin({
      getCachedConversation: jest.fn().mockReturnValue({ id: 'saved', providerId: 'claude' }),
    }));

    const opening = manager.createTab('saved');

    await expect(Promise.race([opening.then(() => 'opened'), frameRequested.then(() => 'waiting for paint')]))
      .resolves.toBe('opened');
    const tab = await opening;
    expect(tab?.hydrationState).toBe('ready');
    expect(tab?.controllers.conversationController?.switchTo).toHaveBeenCalledWith('saved', { preserveComposer: true });
    expect(ownerWindow.requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('continues opening history when the owning window becomes hidden before painting', async () => {
    const { frameRequested, ownerDocument, ownerWindow } = mockTabPaintDocument(false);
    const { manager } = createManager(createPlugin({
      getCachedConversation: jest.fn().mockReturnValue({ id: 'saved', providerId: 'claude' }),
    }));

    const opening = manager.createTab('saved');
    await frameRequested;
    expect(manager.getActiveTab()?.hydrationState).toBe('loading');
    expect(manager.getActiveTab()?.controllers.conversationController?.switchTo).not.toHaveBeenCalled();

    ownerDocument.hidden = true;
    ownerDocument.dispatchEvent(new Event('visibilitychange'));

    expect(ownerWindow.cancelAnimationFrame).toHaveBeenCalledWith(1);
    await expect(opening).resolves.toHaveProperty('hydrationState', 'ready');
  });

  it('notifies the view when the active tab becomes a new draft conversation', async () => {
    const onTabConversationChanged = jest.fn();
    const { manager } = createManager(createPlugin(), { onTabConversationChanged });
    const activeTab = await manager.createTab();
    const createNew = jest.fn().mockResolvedValue(undefined);
    activeTab!.controllers.conversationController!.createNew = createNew;
    activeTab!.state.currentConversationId = null;

    await manager.createNewConversation();

    expect(createNew).toHaveBeenCalledTimes(1);
    expect(onTabConversationChanged).toHaveBeenCalledWith(activeTab!.id, null);
  });

  it('runs a new-conversation intent after an in-flight history switch', async () => {
    const plugin = createPlugin({
      getCachedConversation: jest.fn((id: string) => ({ id, providerId: 'claude' })),
    });
    const { manager } = createManager(plugin);
    const activeTab = await manager.createTab('current');
    const switchGate = deferred<void>();
    const switchTo = activeTab!.controllers.conversationController!.switchTo as jest.Mock;
    switchTo.mockImplementation(async (id: string) => {
      activeTab!.state.isSwitchingConversation = true;
      try {
        await switchGate.promise;
        activeTab!.state.currentConversationId = id;
      } finally {
        activeTab!.state.isSwitchingConversation = false;
      }
    });
    const createNew = jest.fn(async () => {
      if (activeTab!.state.isSwitchingConversation) return;
      activeTab!.state.currentConversationId = null;
    });
    activeTab!.controllers.conversationController!.createNew = createNew;
    createNew.mockClear();
    switchTo.mockClear();

    const opening = manager.openConversation('history-target');
    for (let attempt = 0; attempt < 20 && switchTo.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    const creating = manager.createNewConversation();

    expect(createNew).not.toHaveBeenCalled();
    switchGate.resolve(undefined);
    await Promise.all([opening, creating]);

    expect(createNew).toHaveBeenCalledTimes(1);
    expect(activeTab!.conversationId).toBeNull();
  });

  it('opens a history selection after an in-flight new-conversation reset', async () => {
    const plugin = createPlugin({
      getCachedConversation: jest.fn((id: string) => ({ id, providerId: 'claude' })),
    });
    const { manager } = createManager(plugin);
    const activeTab = await manager.createTab('current');
    const createGate = deferred<void>();
    const createNew = jest.fn(async () => {
      activeTab!.state.isCreatingConversation = true;
      try {
        await createGate.promise;
        activeTab!.state.currentConversationId = null;
      } finally {
        activeTab!.state.isCreatingConversation = false;
      }
    });
    const switchTo = activeTab!.controllers.conversationController!.switchTo as jest.Mock;
    switchTo.mockImplementation(async (id: string) => {
      if (activeTab!.state.isCreatingConversation) return;
      activeTab!.state.currentConversationId = id;
      activeTab!.conversationId = id;
    });
    activeTab!.controllers.conversationController!.createNew = createNew;
    createNew.mockClear();
    switchTo.mockClear();

    const creating = manager.createNewConversation();
    for (let attempt = 0; attempt < 20 && createNew.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    const opening = manager.openConversation('history-target');
    for (let attempt = 0; attempt < 20; attempt++) {
      await Promise.resolve();
    }

    expect(switchTo).not.toHaveBeenCalled();
    createGate.resolve(undefined);
    await Promise.all([creating, opening]);

    expect(switchTo).toHaveBeenCalledWith('history-target');
    expect(activeTab!.conversationId).toBe('history-target');
  });

  it('does not inherit the active tab provider when creating another blank tab', async () => {
    const { manager } = createManager();
    const active = await manager.createTab();
    active!.providerId = 'codex';

    await manager.createTab();

    expect(mockCreateTab.mock.calls[1]?.[0]).not.toHaveProperty('defaultProviderId');
  });

  it('acknowledges review attention when a tab becomes active', async () => {
    const { manager } = createManager();
    await manager.createTab();
    const target = await manager.createTab(null, undefined, { activate: false });

    await manager.switchToTab(target!.id);

    expect(target!.state.acknowledgeReview).toHaveBeenCalledTimes(1);
  });

  it('jumps to the recorded result on history navigation before acknowledging review', async () => {
    const { manager } = createManager();
    const first = await manager.createTab();
    const tab = await manager.createTab(null, undefined, { activate: false });
    tab!.conversationId = 'result-conversation';
    Object.assign(tab!.state, {
      attention: { kind: 'review', since: 100, target: { messageId: 'old-reply', nativeMessageId: 'native-reply' } },
    });
    tab!.state.messages = [{ id: 'rehydrated-reply', role: 'assistant', content: 'The result', timestamp: 1, assistantMessageId: 'native-reply' }];
    const messages = tab!.dom.messagesEl;
    const reply = createMockEl() as HTMLElement;
    reply.getBoundingClientRect = jest.fn().mockReturnValue({ top: 300 });
    const scrollTo = jest.fn();
    Object.assign(messages, { scrollTo, getBoundingClientRect: () => ({ top: 100 }), scrollTop: 25 });
    const revealMessage = jest.fn(() => {
      expect(tab!.state.acknowledgeReview).not.toHaveBeenCalled();
      messages.appendChild(reply);
      return reply;
    });
    Object.assign(tab!, { renderer: { revealMessage } });

    await manager.switchToTab(tab!.id);
    expect(revealMessage).not.toHaveBeenCalled();
    expect(scrollTo).not.toHaveBeenCalled();
    expect(tab!.state.acknowledgeReview).not.toHaveBeenCalled();
    await manager.switchToTab(first!.id);

    await manager.openConversation('result-conversation', { revealPendingResult: true });

    expect(revealMessage).toHaveBeenCalledWith('rehydrated-reply');
    expect(scrollTo).toHaveBeenCalledWith({ top: 215, behavior: 'instant' });
    expect(tab!.state.acknowledgeReview).toHaveBeenCalledTimes(1);
  });

  it('keeps the review marker when its message cannot be revealed', async () => {
    const { manager } = createManager();
    const tab = await manager.createTab();
    tab!.conversationId = 'result-conversation';
    Object.assign(tab!.state, {
      attention: { kind: 'review', since: 100, target: { messageId: 'missing-reply' } },
    });
    const revealMessage = jest.fn().mockReturnValue(null);
    Object.assign(tab!, { renderer: { revealMessage } });
    jest.mocked(tab!.state.acknowledgeReview).mockClear();

    await manager.openConversation('result-conversation', { revealPendingResult: true });

    expect(revealMessage).toHaveBeenCalledWith('missing-reply');
    expect(tab!.state.acknowledgeReview).not.toHaveBeenCalled();
  });

  it('waits for prior tab switching to settle', async () => {
    const { manager } = createManager();
    const initial = await manager.createTab();
    const managerInternals = manager as any;
    const switching = deferred<void>();
    void managerInternals.tabSwitchCoordinator.request('pending-tab', () => switching.promise);

    const switchingIdle = manager.waitForTabSwitchIdle();
    await Promise.resolve();

    expect(manager.getActiveTabId()).toBe(initial!.id);

    switching.resolve();

    await expect(switchingIdle).resolves.toBeUndefined();
    expect(manager.getActiveTabId()).toBe(initial!.id);
  });

  it('marks only inactive tabs when a reviewable turn settles', async () => {
    const { manager } = createManager();
    const active = await manager.createTab();
    const background = await manager.createTab(null, undefined, { activate: false });
    const activeSettlement = mockCreateTab.mock.calls[0]?.[0].captureReviewableSettlement;
    const backgroundSettlement = mockCreateTab.mock.calls[1]?.[0].captureReviewableSettlement;

    activeSettlement()();
    backgroundSettlement()();

    expect(active!.state.markReviewRequired).not.toHaveBeenCalled();
    expect(background!.state.markReviewRequired).toHaveBeenCalledTimes(1);
  });

  it('uses activity at completion and invalidates review after activation', async () => {
    const { manager } = createManager();
    const active = await manager.createTab();
    const background = await manager.createTab(null, undefined, { activate: false });
    const activeSettlement = mockCreateTab.mock.calls[0]?.[0].captureReviewableSettlement;
    const backgroundSettlement = mockCreateTab.mock.calls[1]?.[0].captureReviewableSettlement;
    const reportActiveCompletion = activeSettlement();
    const reportBackgroundCompletion = backgroundSettlement();

    await manager.switchToTab(background!.id);
    await manager.switchToTab(active!.id);
    reportActiveCompletion();
    reportBackgroundCompletion();

    expect(active!.state.markReviewRequired).not.toHaveBeenCalled();
    expect(background!.state.markReviewRequired).not.toHaveBeenCalled();
  });

  it('allows unlimited runtime tabs independently from the warm process limit', async () => {
    const { manager } = createManager(createPlugin({
      settings: {
        maxWarmAgentProcesses: 1,
        persistentExternalContextPaths: [],
      },
    }));

    const tabs = await Promise.all(
      Array.from({ length: 12 }, () => manager.createTab()),
    );

    expect(tabs.every(Boolean)).toBe(true);
    expect(manager.getTabCount()).toBe(12);
    expect(manager.canCreateTab()).toBe(true);
  });

  it('reopens user-closed conversations newest first and keeps the replacement draft', async () => {
    const conversations = new Map([
      ['first', { id: 'first', providerId: 'claude' }],
      ['second', { id: 'second', providerId: 'claude' }],
    ]);
    const getConversation = (id: string) => conversations.get(id) ?? null;
    const { manager } = createManager(createPlugin({
      getCachedConversation: getConversation,
      getConversationSync: getConversation,
    }));

    await manager.createTab('first');
    expect(await manager.closeActiveTab()).toBe(true);
    const draft = manager.getActiveTab();

    await manager.createTab('second');
    expect(await manager.closeActiveTab()).toBe(true);
    expect(manager.getActiveTab()).toBe(draft);

    await manager.reopenClosedTab();
    expect(manager.getActiveTab()?.conversationId).toBe('second');
    expect(manager.getAllTabs()).toContain(draft);

    await manager.reopenClosedTab();
    expect(manager.getActiveTab()?.conversationId).toBe('first');
    expect(manager.canReopenClosedTab()).toBe(false);
  });

  it('skips unavailable conversations and programmatic or provisional closes', async () => {
    const conversations = new Map(['saved', 'archived', 'deleted', 'programmatic', 'preview'].map(id =>
      [id, { id, providerId: 'claude', isArchived: false }],
    ));
    const getConversation = (id: string) => conversations.get(id) ?? null;
    const { manager } = createManager(createPlugin({
      getCachedConversation: getConversation,
      getConversationSync: getConversation,
    }));

    for (const id of ['saved', 'archived', 'deleted']) {
      await manager.createTab(id);
      expect(await manager.closeActiveTab()).toBe(true);
    }
    conversations.get('archived')!.isArchived = true;
    conversations.delete('deleted');

    const programmatic = await manager.createTab('programmatic');
    await manager.closeTab(programmatic!.id);
    await manager.createTab('preview', undefined, { lifecycleState: 'provisional' });
    expect(await manager.closeActiveTab()).toBe(true);

    await manager.reopenClosedTab();
    expect(manager.getActiveTab()?.conversationId).toBe('saved');
    expect(manager.canReopenClosedTab()).toBe(false);
  });

  it('reveals an already reopened conversation without creating a duplicate tab', async () => {
    const conversation = { id: 'saved', providerId: 'claude' };
    const { manager } = createManager(createPlugin({
      getCachedConversation: () => conversation,
      getConversationSync: () => conversation,
    }));

    await manager.createTab('saved');
    expect(await manager.closeActiveTab()).toBe(true);
    await manager.openConversation('saved', { preferNewTab: true });
    const restored = manager.getActiveTab();
    await manager.createTab();

    await manager.reopenClosedTab();
    expect(manager.getActiveTab()).toBe(restored);
    expect(manager.getAllTabs().filter(tab => tab.conversationId === 'saved')).toHaveLength(1);
    expect(manager.canReopenClosedTab()).toBe(false);
  });

  it('creates session selections as provisional runtime tabs', async () => {
    const conversation = {
      id: 'conversation-1',
      providerId: 'claude',
    };
    const { manager } = createManager(createPlugin({
      getCachedConversation: jest.fn().mockReturnValue(conversation),
    }));

    await manager.openConversation(conversation.id, {
      activate: true,
      preferNewTab: true,
      provisional: true,
    });

    expect(manager.getActiveTab()?.lifecycleState).toBe('provisional');
  });

  it('reuses the provisional preview while browsing unopened sessions', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));

    await manager.openConversation('conversation-1', {
      preferNewTab: true,
      provisional: true,
    });
    const preview = manager.getActiveTab()!;
    await manager.openConversation('conversation-2', {
      preferNewTab: true,
      provisional: true,
    });

    expect(manager.getTabCount()).toBe(1);
    expect(preview.controllers.conversationController?.switchTo)
      .toHaveBeenCalledWith('conversation-2');
    expect(preview.lifecycleState).toBe('provisional');
  });

  it('keeps the latest provisional selection during overlapping preview hydration', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));
    await manager.openConversation('conversation-1', {
      preferNewTab: true,
      provisional: true,
    });
    const preview = manager.getActiveTab()!;
    const firstHydration = deferred<void>();
    const switchedConversationIds: string[] = [];
    let isSwitching = false;
    const switchTo = preview.controllers.conversationController!.switchTo as jest.Mock;
    switchTo.mockImplementation(
      async (conversationId: string) => {
        if (isSwitching) return;
        isSwitching = true;
        switchedConversationIds.push(conversationId);
        try {
          if (conversationId === 'conversation-2') {
            await firstHydration.promise;
          }
        } finally {
          isSwitching = false;
        }
      },
    );

    const firstSelection = manager.openConversation('conversation-2', {
      preferNewTab: true,
      provisional: true,
    });
    for (let attempt = 0;
      attempt < 20 && switchedConversationIds.length === 0;
      attempt += 1) {
      await Promise.resolve();
    }
    expect(switchedConversationIds).toEqual(['conversation-2']);
    const supersededSelection = manager.openConversation('conversation-3', {
      preferNewTab: true,
      provisional: true,
    });
    const latestSelection = manager.openConversation('conversation-4', {
      preferNewTab: true,
      provisional: true,
    });

    firstHydration.resolve(undefined);
    await Promise.all([firstSelection, supersededSelection, latestSelection]);

    expect(switchedConversationIds).toEqual(['conversation-2', 'conversation-4']);
    expect(preview.lifecycleState).toBe('provisional');
  });

  it('lets an immediate retained-tab selection supersede an in-flight preview', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));
    const retained = await manager.createTab('retained-conversation');
    await manager.openConversation('conversation-1', {
      preferNewTab: true,
      provisional: true,
    });
    const preview = manager.getActiveTab()!;
    const firstHydration = deferred<void>();
    const switchTo = preview.controllers.conversationController!.switchTo as jest.Mock;
    switchTo.mockImplementation(async () => firstHydration.promise);
    switchTo.mockClear();

    const previewSelection = manager.openConversation('conversation-2', {
      preferNewTab: true,
      provisional: true,
    });
    for (let attempt = 0; attempt < 20 && switchTo.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    expect(switchTo).toHaveBeenCalledWith('conversation-2');

    const retainedSelection = manager.openConversation('retained-conversation');
    firstHydration.resolve(undefined);
    await Promise.all([previewSelection, retainedSelection]);

    expect(manager.getActiveTab()).toBe(retained);
  });

  it('drains and invalidates preview navigation before provisional cleanup', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));
    await manager.openConversation('conversation-1', {
      preferNewTab: true,
      provisional: true,
    });
    const preview = manager.getActiveTab()!;
    const firstHydration = deferred<void>();
    const switchTo = preview.controllers.conversationController!.switchTo as jest.Mock;
    switchTo.mockImplementation(async () => firstHydration.promise);
    switchTo.mockClear();

    const previewSelection = manager.openConversation('conversation-2', {
      preferNewTab: true,
      provisional: true,
    });
    for (let attempt = 0; attempt < 20 && switchTo.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    const cleanup = manager.discardProvisionalTabs();
    const ignoredLateSelection = manager.openConversation('conversation-3', {
      preferNewTab: true,
      provisional: true,
    });

    firstHydration.resolve(undefined);
    await Promise.all([previewSelection, ignoredLateSelection, cleanup]);

    expect(manager.getAllTabs().every(tab => tab.lifecycleState !== 'provisional'))
      .toBe(true);
    expect(switchTo).toHaveBeenCalledTimes(1);
  });

  it('prevents queued preview navigation from creating tabs after destroy', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));
    await manager.openConversation('conversation-1', {
      preferNewTab: true,
      provisional: true,
    });
    const preview = manager.getActiveTab()!;
    const firstHydration = deferred<void>();
    const switchTo = preview.controllers.conversationController!.switchTo as jest.Mock;
    switchTo.mockImplementation(async () => firstHydration.promise);
    switchTo.mockClear();

    const firstSelection = manager.openConversation('conversation-2', {
      preferNewTab: true,
      provisional: true,
    });
    for (let attempt = 0; attempt < 20 && switchTo.mock.calls.length === 0; attempt += 1) {
      await Promise.resolve();
    }
    const queuedSelection = manager.openConversation('conversation-3', {
      preferNewTab: true,
      provisional: true,
    });
    const destruction = manager.destroy();

    firstHydration.resolve(undefined);
    await Promise.all([firstSelection, queuedSelection, destruction]);

    expect(manager.getAllTabs()).toHaveLength(0);
    expect(mockCreateTab).toHaveBeenCalledTimes(1);
  });

  it('finishes mandatory teardown when concurrent provisional cleanup fails', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));
    const retained = await manager.createTab('retained-conversation');
    await manager.openConversation('preview-conversation', {
      preferNewTab: true,
      provisional: true,
    });
    const preview = manager.getActiveTab()!;
    const saveFailure = deferred<void>();
    preview.controllers.conversationController!.save = jest.fn(
      async () => saveFailure.promise,
    );

    const cleanupResult = manager.discardProvisionalTabs().then(
      () => null,
      error => error,
    );
    for (let attempt = 0;
      attempt < 20
        && (preview.controllers.conversationController!.save as jest.Mock).mock.calls.length === 0;
      attempt += 1) {
      await Promise.resolve();
    }
    const destructionResult = manager.destroy().then(
      () => null,
      error => error,
    );

    saveFailure.reject(new Error('Failed to save preview'));
    const [cleanupError, destructionError] = await Promise.all([
      cleanupResult,
      destructionResult,
    ]);

    expect(cleanupError).toEqual(new Error('Failed to save preview'));
    expect(destructionError).toEqual(new Error('Failed to save preview'));
    expect(mockDestroyTab).toHaveBeenCalledWith(preview);
    expect(mockDestroyTab).toHaveBeenCalledWith(retained);
    expect(manager.getAllTabs()).toHaveLength(0);
  });

  it('discards provisional previews without removing cold or warm runtime tabs', async () => {
    const getCachedConversation = jest.fn((id: string) => ({
      id,
      providerId: 'claude',
    }));
    const { manager } = createManager(createPlugin({ getCachedConversation }));
    const cold = await manager.createTab('conversation-1');
    const warm = await manager.createTab('conversation-2', undefined, { activate: false });
    warm!.lifecycleState = 'warm';
    await manager.openConversation('conversation-3', {
      activate: false,
      preferNewTab: true,
      provisional: true,
    });

    await manager.discardProvisionalTabs();

    expect(manager.getAllTabs()).toEqual([cold, warm]);
    expect(mockDestroyTab).toHaveBeenCalledTimes(1);
  });

  it('keeps the active preview when every runtime tab is provisional', async () => {
    const { manager } = createManager();
    const first = await manager.createTab(null, undefined, {
      lifecycleState: 'provisional',
    });
    const current = await manager.createTab(null, undefined, {
      lifecycleState: 'provisional',
    });

    await manager.discardProvisionalTabs();

    expect(manager.getAllTabs()).toEqual([current]);
    expect(current?.lifecycleState).toBe('cold');
    expect(mockDestroyTab).toHaveBeenCalledWith(first);
  });

  it('runs command discovery without a runtime or provider session', async () => {
    const { manager } = createManager();
    await manager.createTab();

    await expect(manager.getSdkCommands()).resolves.toEqual([
      { description: 'Review changes', name: 'review' },
    ]);

    expect(commandLoader.loadCommands).toHaveBeenCalledWith(expect.objectContaining({
      allowIsolatedMetadataCreation: false,
      conversation: null,
      externalContextPaths: [],
    }));
    expect(commandLoader.loadCommands.mock.calls[0][0]).not.toHaveProperty('runtime');
  });

  it('evicts provider-owned metadata before retrying command discovery', async () => {
    const { manager } = createManager();
    await manager.createTab();
    const options = jest.mocked(initializeTabUI).mock.calls[0][2]!;
    const discovery = options.getProviderCatalogConfig!()!.discovery;
    await discovery.load();
    await discovery.retry();
    expect(commandLoader.invalidate).toHaveBeenCalledTimes(1);
    expect(commandLoader.loadCommands).toHaveBeenCalledTimes(2);
    expect(commandLoader.invalidate.mock.invocationCallOrder[0]).toBeLessThan(
      commandLoader.loadCommands.mock.invocationCallOrder[1],
    );
  });

  it('requests provider built-ins for main chat command discovery', async () => {
    commandCatalog.listDropdownEntries.mockResolvedValueOnce([]);
    const { manager } = createManager();
    const tab = await manager.createTab();

    await manager.getProviderCommandDiscovery(tab!.id);

    expect(commandCatalog.listDropdownEntries).toHaveBeenCalledWith(
      expect.objectContaining({ includeBuiltIns: true }),
    );
  });

  it('publishes late live catalog entries to the active tab and unsubscribes on destroy', async () => {
    let changed!: () => void;
    const unsubscribe = jest.fn();
    const subscribe = jest.fn((listener: () => void) => { changed = listener; return unsubscribe; });
    Object.assign(commandCatalog, { subscribe });
    commandCatalog.getDropdownConfig.mockReturnValue({ liveUpdates: true });
    commandCatalog.listDropdownEntries.mockResolvedValue([]);
    const { manager } = createManager();
    await manager.createTab();
    const options = jest.mocked(initializeTabUI).mock.calls[0][2]!;
    const discovery = options.getProviderCatalogConfig!()!.discovery;
    await discovery.load();
    expect(discovery.getSnapshot().status).toBe('empty');
    commandCatalog.listDropdownEntries.mockResolvedValue([{ id: 'late', name: 'late' }]);
    changed();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(discovery.getSnapshot()).toEqual({ status: 'ready', items: [{ id: 'late', name: 'late' }] });
    await manager.destroy();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    delete (commandCatalog as { subscribe?: unknown }).subscribe;
  });

  it('invalidates a hidden tab so its next command menu reads the live catalog', async () => {
    const listeners: Array<() => void> = [];
    Object.assign(commandCatalog, {
      subscribe: jest.fn((listener: () => void) => {
        listeners.push(listener);
        return jest.fn();
      }),
    });
    commandCatalog.getDropdownConfig.mockReturnValue({ liveUpdates: true });
    commandCatalog.listDropdownEntries.mockResolvedValue([]);
    const { manager } = createManager();
    await manager.createTab();
    await manager.createTab(undefined, undefined, { activate: false });
    const activeOptions = jest.mocked(initializeTabUI).mock.calls[0][2]!;
    const hiddenOptions = jest.mocked(initializeTabUI).mock.calls[1][2]!;
    const activeDiscovery = activeOptions.getProviderCatalogConfig!()!.discovery;
    const hiddenDiscovery = hiddenOptions.getProviderCatalogConfig!()!.discovery;
    await activeDiscovery.load();
    await hiddenDiscovery.load();
    commandCatalog.listDropdownEntries.mockClear();

    listeners[1]();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(hiddenDiscovery.getSnapshot()).toEqual({ status: 'idle' });
    expect(commandCatalog.listDropdownEntries).not.toHaveBeenCalled();
    await manager.destroy();
    delete (commandCatalog as { subscribe?: unknown }).subscribe;
  });

  it('reloads cached commands after the provider lifecycle generation advances', async () => {
    const executionLifecycleRegistry = new ProviderExecutionLifecycleRegistry();
    const { manager } = createManager(createPlugin({
      providerHost: { executionLifecycleRegistry },
    }));
    await manager.createTab();

    await expect(manager.getSdkCommands()).resolves.toEqual([
      { description: 'Review changes', name: 'review' },
    ]);
    await expect(manager.getSdkCommands()).resolves.toHaveLength(1);
    expect(commandLoader.loadCommands).toHaveBeenCalledTimes(1);

    await executionLifecycleRegistry.runTransition(['claude'], async () => undefined);

    await expect(manager.getSdkCommands()).resolves.toHaveLength(1);
    expect(commandLoader.loadCommands).toHaveBeenCalledTimes(2);
    await executionLifecycleRegistry.dispose();
  });

  it('rejects an old command result across a provider lifecycle transition', async () => {
    const executionLifecycleRegistry = new ProviderExecutionLifecycleRegistry();
    const oldDiscovery = deferred<{
      status: 'ready';
      items: [{ description: string; name: string }];
    }>();
    commandLoader.loadCommands.mockReturnValueOnce(oldDiscovery.promise);
    const { manager } = createManager(createPlugin({
      providerHost: { executionLifecycleRegistry },
    }));
    await manager.createTab();

    const oldLoad = manager.getSdkCommands();
    for (let attempt = 0; attempt < 10 && commandLoader.loadCommands.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(commandLoader.loadCommands).toHaveBeenCalledTimes(1);

    await executionLifecycleRegistry.runTransition(['claude'], async () => undefined);
    oldDiscovery.resolve({
      status: 'ready',
      items: [{ description: 'Old command', name: 'old' }],
    });
    await expect(oldLoad).resolves.toEqual([
      { description: 'Old command', name: 'old' },
    ]);
    expect(commandCatalog.setCommandSnapshot).not.toHaveBeenCalled();

    commandLoader.loadCommands.mockResolvedValueOnce({
      status: 'ready',
      items: [{ description: 'Fresh command', name: 'fresh' }],
    });
    await expect(manager.getSdkCommands()).resolves.toEqual([
      { description: 'Fresh command', name: 'fresh' },
    ]);
    expect(commandLoader.loadCommands).toHaveBeenCalledTimes(2);
    expect(commandCatalog.setCommandSnapshot).toHaveBeenCalledWith([
      { description: 'Fresh command', name: 'fresh' },
    ]);
    await executionLifecycleRegistry.dispose();
  });

  it('does not warm tab execution during metadata warmup', async () => {
    const { manager } = createManager();
    await manager.createTab();
    warmupPolicy.resolveMode.mockReturnValue('execution');

    manager.primeProviderExecution();
    await Promise.resolve();
    await Promise.resolve();

    expect(mockInitializeTabExecution).not.toHaveBeenCalled();
  });

  it('does not redirect version navigation into a different split', async () => {
    const { manager, plugin } = createManager();
    const source = (await manager.createTab())!;
    source.conversationId = 'source';
    plugin.getConversationList.mockReturnValue([
      { id: 'source' }, { id: 'alt', origin: { kind: 'fork', sourceConversationId: 'source', editTurn: 1 } },
    ]);
    const switchToTab = jest.fn();
    plugin.findConversationAcrossViews.mockReturnValue({
      view: { leaf: {}, getTabManager: () => ({ switchToTab }) }, tabId: 'other',
    });
    await manager.openConversation('alt');
    expect(switchToTab).not.toHaveBeenCalled();
    expect(manager.getActiveTab()).toBe(source);
  });

  it('starts an edited first prompt fresh without copying the previous native session or input ledger', async () => {
    const { manager, plugin } = createManager();
    const source = (await manager.createTab())!;
    source.conversationId = 'source';
    source.state.messages = [{ id: 'one', role: 'user', content: 'Old', timestamp: 1 }];
    plugin.getCachedConversation.mockReturnValue({ id: 'forked', providerId: 'claude', messages: [] });
    const sendMessage = jest.fn(async ({ onDelivery }) => onDelivery(true));
    mockInitializeTabControllers.mockImplementationOnce(tab => {
      tab.controllers.inputController = { sendMessage };
      tab.session.composer = createMockEl();
    });
    plugin.getConversationSync.mockImplementation((id: string) => ({ id, providerId: 'claude', messages: [] }));
    const fork = mockInitializeTabControllers.mock.calls[0][3];
    await fork({
      messages: [], providerId: 'claude', sourceConversationId: 'source', fresh: true,
      edit: { turn: 1, messageId: 'one', request: { text: 'Revised', images: [] } },
    });
    expect(plugin.createConversation).toHaveBeenCalledWith(expect.objectContaining({
      origin: { kind: 'fork', sourceConversationId: 'source', editTurn: 1 },
    }));
    expect(source.executionCoordinator!.copyInputsForFork).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Revised', literalContent: true, turnRequestOverride: { text: 'Revised', images: [] },
    }));
    expect(source.state.messages[0].content).toBe('Old');
    expect(manager.getAllTabs()).toHaveLength(1);
  });

  it.each(['rejected', 'thrown', 'changed', 'away', 'external'])('returns to the source editor on %s delivery', async mode => {
    const { manager, plugin } = createManager();
    const source = (await manager.createTab())!;
    source.conversationId = 'source';
    source.state.messages = [{ id: 'one', role: 'user', content: 'Old', timestamp: 1 }];
    plugin.getCachedConversation.mockReturnValue({ id: 'forked', providerId: 'claude', messages: [] });
    source.ui.promptEdit = { send: jest.fn(), cancel: jest.fn(), dispose: jest.fn() };
    plugin.getConversationList.mockReturnValue([{
      id: 'forked', pendingEdit: true, origin: { kind: 'fork', sourceConversationId: 'source', editTurn: 1 },
    }]);
    const sendMessage = jest.fn(async ({ onDelivery }) => {
      if (mode === 'external') {
        manager.getActiveTab()!.ui.fileContextManager = {
          getAttachedFiles: () => new Set(['/other/data.csv']), getManualFiles: () => [],
          restoreAttachedVaultFiles: jest.fn(), getCurrentNotePath: () => null,
        } as never;
      }
      if (mode === 'away') await manager.switchToTab(source.id);
      if (mode === 'thrown') throw new Error('delivery failed');
      if (mode === 'changed') manager.getActiveTab()!.session.composer.value = 'different draft';
      onDelivery(false);
    });
    mockInitializeTabControllers.mockImplementationOnce(tab => {
      tab.controllers.inputController = { sendMessage };
      tab.session.composer = createMockEl();
    });
    plugin.getConversationSync.mockImplementation((id: string) => ({ id, providerId: 'claude', messages: [] }));
    const fork = mockInitializeTabControllers.mock.calls[0][3];
    const accepted = await fork({
      messages: [], providerId: 'claude', sourceConversationId: 'source', fresh: true,
      edit: { turn: 1, messageId: 'one', request: { text: 'Revised', images: [] } },
    });
    expect(accepted).toBe(false);
    expect(manager.getActiveTab()).toBe(source);
    expect(plugin.deleteConversation.mock.calls).toEqual(mode === 'changed' || mode === 'external' ? [] : [['forked']]);
    expect(plugin.createConversation).toHaveBeenCalledWith(expect.objectContaining({
      origin: { kind: 'fork', sourceConversationId: 'source', editTurn: 1 },
    }));
    expect(source.executionCoordinator!.copyInputsForFork).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      content: 'Revised', literalContent: true, turnRequestOverride: { text: 'Revised', images: [] },
    }));
    expect(source.state.messages[0].content).toBe('Old');
  });

  it('copies the accepted input ledger when forking', async () => {
    const { manager, plugin } = createManager();
    const source = await manager.createTab();

    await manager.forkToNewTab({
      messages: [],
      providerId: 'claude',
      resumeAt: 'assistant-checkpoint',
      sourceSessionId: 'native-session',
    });

    expect((source!.executionCoordinator!.copyInputsForFork as jest.Mock)).toHaveBeenCalledWith(
      'forked',
      'assistant-checkpoint',
    );
    expect(plugin.updateConversation).toHaveBeenCalledWith(
      'forked',
      expect.objectContaining({ providerState: { fork: true } }),
    );
  });
  it('rejects an idle-only checkpoint fork while background work is active', async () => {
    const capabilities = jest.mocked(ProviderRegistry.getCapabilities);
    capabilities.mockReturnValue({ supportsFork: true, forkMode: 'checkpoint', supportsForkDuringTurn: false } as never);
    try {
      const { manager, plugin } = createManager();
      const source = (await manager.createTab())!;
      source.state.messages = [{ id: 'reply', role: 'assistant', content: 'done', timestamp: 1, assistantMessageId: 'checkpoint' }];
      Object.assign(source.session, { hasBackgroundWork: true });
      const forkRequest = mockInitializeTabControllers.mock.calls[0][3];
      await expect(forkRequest({
        messages: source.state.messages, resumeAt: 'checkpoint', sourceSessionId: 'native', requireNewTab: true,
      })).resolves.toBe(false);
      expect(plugin.createConversation).not.toHaveBeenCalled();
    } finally {
      capabilities.mockReturnValue({ providerId: 'claude', supportsProviderCommands: true } as never);
    }
  });

  it('copies all inputs for a full-session fork without a native checkpoint', async () => {
    const getCapabilities = jest.mocked(ProviderRegistry.getCapabilities);
    getCapabilities.mockReturnValue({ providerId: 'hermes', supportsFork: true, forkMode: 'full-session' } as never);
    try {
      const { manager } = createManager();
      const source = await manager.createTab();
      source!.state.messages = [{ id: 'local-assistant', role: 'assistant', content: 'done', timestamp: 1 }];
      await manager.forkToNewTab({ messages: source!.state.messages, providerId: 'hermes', resumeAt: 'local-assistant', sourceSessionId: 'native-session' });
      expect(source!.executionCoordinator!.copyInputsForFork).toHaveBeenCalledWith('forked', undefined);
    } finally {
      getCapabilities.mockReturnValue({ providerId: 'claude', supportsProviderCommands: true } as never);
    }
  });

  it('does not fork an interrupted full-session reply through /side', async () => {
    const getCapabilities = jest.mocked(ProviderRegistry.getCapabilities);
    getCapabilities.mockReturnValue({ providerId: 'antigravity', supportsFork: true, forkMode: 'full-session' } as never);
    try {
      const { manager, plugin } = createManager();
      const source = await manager.createTab();
      source!.state.messages = [{ id: 'reply', role: 'assistant', content: 'partial', timestamp: 1, isInterrupt: true }];
      Object.assign(source!.session, { permissionSelections: new Map() });
      const forkRequest = mockInitializeTabControllers.mock.calls[0]?.[3];

      await expect(forkRequest({
        messages: source!.state.messages,
        providerId: 'antigravity',
        resumeAt: 'reply',
        sourceSessionId: 'native-session',
        sideQuestion: '',
      })).resolves.toBe(false);

      expect(plugin.createConversation).not.toHaveBeenCalled();
    } finally {
      getCapabilities.mockReturnValue({ providerId: 'claude', supportsProviderCommands: true } as never);
    }
  });

  it('keeps a running source in its own tab and copies only through the captured checkpoint', async () => {
    const { manager } = createManager();
    const source = (await manager.createTab())!;
    source.state.isStreaming = true;
    source.state.messages = [{ id: 'reply', role: 'assistant', assistantMessageId: 'settled', content: 'Done', timestamp: 1 }];
    const forkRequest = mockInitializeTabControllers.mock.calls[0]?.[3];
    await expect(forkRequest({
      messages: source.state.messages, requireNewTab: true, providerId: 'codex',
      resumeAt: 'settled', sourceSessionId: 'native-session',
    })).resolves.toBe(true);
    expect(mockChooseForkTarget).not.toHaveBeenCalled();
    expect(manager.getTabCount()).toBe(2);
    expect(source.state.isStreaming).toBe(true);
    expect(source.executionCoordinator!.copyInputsForFork).toHaveBeenCalledWith('forked', 'settled');
  });

  it('rejects stale streaming fork targets and never rebinds a running source', async () => {
    const { manager, plugin } = createManager();
    const source = (await manager.createTab())!;
    source.state.isStreaming = true;
    const context = {
      messages: [{ id: 'gone', role: 'assistant' as const, assistantMessageId: 'past', content: 'Done', timestamp: 1 }],
      requireNewTab: true, providerId: 'codex', resumeAt: 'past', sourceSessionId: 'native',
    };
    const forkRequest = mockInitializeTabControllers.mock.calls[0]?.[3];
    await expect(forkRequest(context)).resolves.toBe(false);
    source.state.messages = context.messages;
    await expect(manager.forkInCurrentTab(context, source)).resolves.toBe(false);
    expect(plugin.createConversation).not.toHaveBeenCalled();
  });

  it('forks into a new runtime tab without prompting in dual mode', async () => {
    const { manager } = createManager(createPlugin(), {
      shouldForkToNewTab: () => true,
    });
    await manager.createTab();
    const forkRequest = mockInitializeTabControllers.mock.calls[0]?.[3];

    await forkRequest({
      messages: [],
      providerId: 'claude',
      resumeAt: 'assistant-checkpoint',
      sourceSessionId: 'native-session',
    });

    expect(mockChooseForkTarget).not.toHaveBeenCalled();
    expect(Notice).not.toHaveBeenCalled();
    expect(manager.getTabCount()).toBe(2);
  });

  it('opens the new fork conversation in the current tab', async () => {
    mockChooseForkTarget.mockResolvedValue('current-tab');
    const { manager, plugin } = createManager();
    const source = await manager.createTab();
    source!.conversationId = 'source';
    source!.state.currentConversationId = 'source';
    source!.controllers.conversationController!.switchTo = jest.fn(async (conversationId: string) => {
      source!.conversationId = conversationId;
      source!.state.currentConversationId = conversationId;
    });
    const forkRequest = mockInitializeTabControllers.mock.calls[0]?.[3];

    await forkRequest({
      messages: [],
      providerId: 'claude',
      resumeAt: 'assistant-checkpoint',
      sourceSessionId: 'native-session',
    });

    expect(mockChooseForkTarget).toHaveBeenCalledWith(plugin.app);
    expect(plugin.createConversation).toHaveBeenCalledWith({
      providerId: 'claude',
      origin: { kind: 'fork', sourceConversationId: 'source' },
    });
    expect(plugin.updateConversation).toHaveBeenCalledWith(
      'forked',
      expect.objectContaining({
        messages: [],
        providerState: { fork: true },
      }),
    );
    expect(source!.controllers.conversationController!.switchTo).toHaveBeenCalledWith('forked');
    expect(source!.conversationId).toBe('forked');
    expect(manager.getTabCount()).toBe(1);
    expect(Notice).toHaveBeenCalled();
  });

  it('deletes a partial fork if ledger copy fails', async () => {
    const { manager, plugin } = createManager();
    const source = await manager.createTab();
    (source!.executionCoordinator!.copyInputsForFork as jest.Mock).mockRejectedValueOnce(
      new Error('ledger copy failed'),
    );

    await expect(manager.forkToNewTab({
      messages: [],
      providerId: 'claude',
      resumeAt: 'assistant-checkpoint',
      sourceSessionId: 'native-session',
    })).rejects.toThrow('ledger copy failed');

    expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  });

  it('deletes a partial fork if async provider-state construction fails', async () => {
    const { manager, plugin } = createManager();
    await manager.createTab();
    (ProviderRegistry.getConversationHistoryService as jest.Mock).mockReturnValueOnce({
      buildForkProviderState: jest.fn().mockRejectedValue(new Error('fork state failed')),
    });

    await expect(manager.forkToNewTab({
      messages: [],
      providerId: 'claude',
      resumeAt: 'assistant-checkpoint',
      sourceSessionId: 'native-session',
    })).rejects.toThrow('fork state failed');

    expect(plugin.deleteConversation).toHaveBeenCalledWith('forked');
  });
});
