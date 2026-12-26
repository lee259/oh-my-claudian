/** @jest-environment jsdom */

import { tmpdir } from 'node:os';

import { createMockEl } from '@test/helpers/MockElement';
import { Menu, setIcon } from 'obsidian';
import { act } from 'preact/test-utils';

import type { ProviderApprovalInteractionRequest, ProviderPlanInteractionRequest } from '@/core/execution/ProviderInteractionPort';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ConversationController } from '@/features/chat/controllers/ConversationController';
import { StreamController } from '@/features/chat/controllers/StreamController';
import type {
  ChatExecutionCoordinatorDeps,
  ChatExecutionEventContext,
} from '@/features/chat/execution/ChatExecutionCoordinator';
import {
  createTab,
  destroyTab,
  detachTabPresentation,
  getBlankTabModelOptions,
  getRuntimeMessageProjection,
  initializeTabControllers,
  initializeTabExecution,
  initializeTabUI,
  onProviderAvailabilityChanged,
  refreshTabWorkspaceServices,
  updatePlanModeUI,
  updateSendButton,
  wireTabInputEvents,
} from '@/features/chat/tabs/Tab';

HTMLElement.prototype.empty = function empty(): void {
  this.replaceChildren();
};

HTMLElement.prototype.setText = function setText(text: string): void {
  this.textContent = text;
};

HTMLElement.prototype.setCssProps = function setCssProps(props: Record<string, string>): void {
  for (const [name, value] of Object.entries(props)) this.style.setProperty(name, value);
};

const coordinatorInstances: MockCoordinator[] = [];
const coordinatorDeps: ChatExecutionCoordinatorDeps[] = [];

interface MockCoordinator {
  bindConversation: jest.Mock;
  cancel: jest.Mock;
  dispose: jest.Mock;
  execute: jest.Mock;
  isEventContextCurrent: jest.Mock;
  notifyMayCool: jest.Mock;
  prepare: jest.Mock;
  resolveForkSource: jest.Mock;
  setMode: jest.Mock;
  snapshot: { providerSessionId?: string } | null;
  state: 'absent' | 'idle' | 'active' | 'stale' | 'disposed';
}

jest.mock('@/features/chat/execution/ChatExecutionCoordinator', () => ({
  ChatExecutionPreHandoffError: class ChatExecutionPreHandoffError extends Error {},
  ChatExecutionCoordinator: jest.fn().mockImplementation((deps) => {
    const coordinator: MockCoordinator = {
      bindConversation: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn(),
      dispose: jest.fn().mockResolvedValue(undefined),
      execute: jest.fn().mockResolvedValue({ accepted: true, planCompleted: false, status: 'completed' }),
      isEventContextCurrent: jest.fn().mockReturnValue(true),
      notifyMayCool: jest.fn(),
      prepare: jest.fn().mockResolvedValue(undefined),
      resolveForkSource: jest.fn().mockResolvedValue({ sessionId: 'native-session' }),
      setMode: jest.fn().mockResolvedValue(true),
      snapshot: null,
      state: 'absent',
    };
    coordinatorDeps.push(deps);
    coordinatorInstances.push(coordinator);
    return coordinator;
  }),
}));

const ensureInitialized = jest.fn().mockResolvedValue(undefined);
jest.mock('@/core/providers/ProviderWorkspaceRegistry', () => ({
  ProviderWorkspaceRegistry: {
    ensureInitialized: (...args: unknown[]) => ensureInitialized(...args),
    getAgentMentionProvider: jest.fn().mockReturnValue(null),
    getCommandCatalog: jest.fn().mockReturnValue(null),
    getIfInitialized: jest.fn().mockReturnValue(null),
    getMcpServerManager: jest.fn().mockReturnValue(null),
    getMcpManager: jest.fn().mockReturnValue(null),
    getCommandLoader: jest.fn().mockReturnValue(null),
    getTabWarmupPolicy: jest.fn().mockReturnValue(null),
  },
}));

jest.mock('@/core/providers/ProviderRegistry', () => ({
  ProviderRegistry: {
    createExecutionBackend: jest.fn(),
    collectDiagnostics: jest.fn(),
    createInstructionRefineService: jest.fn().mockReturnValue(null),
    createSubagentHistoryService: jest.fn().mockReturnValue(null),
    createTitleGenerationService: jest.fn().mockReturnValue(null),
    getCapabilities: jest.fn().mockReturnValue({
      providerId: 'claude',
      supportsFork: true,
      supportsImageAttachments: true,
      supportsPlanMode: true,
    }),
    getCliLifecycleAdapter: jest.fn().mockReturnValue(null),
    getModelPolicy(id: string) {
      return { ...this.getChatUIConfig(id), getPermissionPolicy: () => null, getServiceTierPolicy: () => null };
    },
    getChatUIConfig: jest.fn().mockReturnValue({
      applyPermissionMode: (_mode: string, settings: Record<string, unknown>) => {
        settings.permissionMode = _mode;
      },
      getContextWindowSize: jest.fn().mockReturnValue(200000),
      getDefaultModel: jest.fn().mockReturnValue('claude-default'),
      getDefaultReasoningValue: jest.fn().mockReturnValue('off'),
      getModelOptions: jest.fn().mockReturnValue([
        { label: 'Claude Default', value: 'claude-default' },
        { label: 'Claude Alternate', value: 'claude-alternate' },
      ]),
      getPermissionModeOptions: jest.fn().mockReturnValue([]),
      getReasoningOptions: jest.fn().mockReturnValue([]),
      isAdaptiveReasoningModel: jest.fn().mockReturnValue(false),
      isDefaultModel: jest.fn().mockReturnValue(true),
      normalizeModelVariant: jest.fn((model: string) => model),
      ownsModel: jest.fn().mockReturnValue(true),
    }),
    getConversationHistoryService: jest.fn().mockReturnValue({
      resolveSessionIdForConversation: jest.fn().mockReturnValue(null),
    }),
    getBlankTabProviderIds: jest.fn().mockReturnValue(['claude']),
    getEnabledProviderIds: jest.fn().mockReturnValue(['claude']),
    getRegisteredProviderIds: jest.fn().mockReturnValue(['claude']),
    getProviderDisplayName: jest.fn().mockReturnValue('Claude'),
    getTaskResultInterpreter: jest.fn(),
    isEnabled: jest.fn().mockReturnValue(true),
    resolveProviderForModel: jest.fn().mockReturnValue('claude'),
    resolveSettingsProviderId: jest.fn().mockReturnValue('claude'),
  },
}));

jest.mock('@/core/providers/ProviderSettingsCoordinator', () => ({
  ProviderSettingsCoordinator: {
    commitProviderSettingsSnapshot: (
      settings: Record<string, unknown>,
      _providerId: string,
      snapshot: Record<string, unknown>,
    ) => Object.assign(settings, snapshot),
    getProviderSettingsSnapshot: (settings: Record<string, unknown>) => ({
      effortLevel: '',
      model: 'claude-default',
      permissionMode: 'normal',
      serviceTier: 'standard',
      thinkingBudget: '',
      ...settings,
    }),
    projectModelSelection: (
      settings: Record<string, unknown>,
      _providerId: string,
      model: string,
    ) => {
      settings.model = model;
    },
  },
}));

function createPlugin(overrides: Record<string, unknown> = {}) {
  const settings: Record<string, unknown> = {
    model: 'claude-default',
    permissionMode: 'normal',
    persistentExternalContextPaths: [],
  };
  let nextModelSelectionIntent = 0;
  return {
    app: {
      vault: {
        adapter: { basePath: '/vault' },
        getAbstractFileByPath: jest.fn().mockReturnValue(null),
        getFiles: jest.fn().mockReturnValue([]),
        on: jest.fn().mockReturnValue({}),
      },
      workspace: {
        getActiveFile: jest.fn().mockReturnValue(null),
        getLeaf: jest.fn().mockReturnValue({ openFile: jest.fn() }),
        on: jest.fn().mockReturnValue({}),
      },
    },
    providerHost: {
      executionLifecycleRegistry: {},
    },
    chatModelSelection: {
      beginIntent: jest.fn(() => {
        nextModelSelectionIntent += 1;
        return nextModelSelectionIntent;
      }),
      commitIntent: jest.fn(async (_intent, selection) => {
        settings.lastSelectedChatModel = selection;
        return true;
      }),
    },
    settings,
    getActiveEnvironmentVariables: jest.fn().mockReturnValue({}),
    mutateSettings: jest.fn(async (mutation) => {
      await mutation(settings);
    }),
    getAllViews: jest.fn().mockReturnValue([]),
    getConversationById: jest.fn().mockResolvedValue(null),
    getConversationSync: jest.fn().mockReturnValue(null),
    handleMissingProviderSession: jest.fn(),
    updateConversation: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function createConversation() {
  return {
    id: 'conversation-1',
    providerId: 'claude',
    sessionId: 'native-session',
    providerState: { threadId: 'thread-1' },
    resumeAtMessageId: 'checkpoint-1',
    selectedModel: 'claude-default',
    title: 'Conversation',
    messages: [],
    createdAt: 1,
    lastActivityAt: 1,
  } as any;
}

function createEventContext(
  overrides: Partial<ChatExecutionEventContext> = {},
): ChatExecutionEventContext {
  return {
    bindingId: 'binding-1',
    conversationId: 'conversation-1',
    providerGeneration: 0,
    session: { sessionInstanceId: 'session-instance-1' } as any,
    ...overrides,
  };
}

function installTransitionController(
  tab: ReturnType<typeof createTab>,
  plugin: ReturnType<typeof createPlugin>,
): ConversationController {
  const controller = new ConversationController({
    plugin,
    state: tab.state,
    renderer: tab.renderer!,
    subagentManager: tab.services.subagentManager,
    getHistoryDropdown: () => null,
    getWelcomeEl: () => tab.dom.welcomeEl,
    setWelcomeEl: (element) => { tab.dom.welcomeEl = element; },
    getMessagesEl: () => tab.dom.messagesEl,
    getInputEl: () => tab.dom.inputEl,
    getFileContextManager: () => null,
    getImageContextManager: () => null,
    getMcpServerSelector: () => null,
    getExternalContextSelector: () => null,
    clearQueuedMessage: jest.fn(),
    getTitleGenerationService: () => null,
    getStatusPanel: () => null,
    getExecutionCoordinator: () => tab.executionCoordinator,
    awaitBackgroundWork: () => tab.session.awaitBackgroundWork(),
    ensureExecutionForConversation: async (conversation) => {
      tab.conversationId = conversation?.id ?? null;
      await tab.executionCoordinator?.bindConversation(conversation
        ? {
          conversationId: conversation.id,
          providerId: conversation.providerId,
          resumeSeed: conversation.sessionId
            ? { providerSessionId: conversation.sessionId }
            : undefined,
        }
        : null);
    },
  });
  tab.controllers.conversationController = controller;
  return controller;
}

const menuInstances = (Menu as unknown as {
  instances: { items: { icon: string; disabled: boolean; clickHandler: (() => void) | null }[] }[];
}).instances;

// clearAllMocks only clears call history. A test can replace the entire UI
// config (including its model methods), or enable a capability for one turn.
const registryDefaults = {
  config: ProviderRegistry.getChatUIConfig('claude'),
  capabilities: ProviderRegistry.getCapabilities('claude'),
};

afterEach(() => {
  jest.mocked(ProviderRegistry.getChatUIConfig).mockReturnValue(registryDefaults.config);
  jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(registryDefaults.capabilities);
  jest.mocked(ProviderRegistry.getEnabledProviderIds).mockReturnValue(['claude']);
});

describe('Tab provider execution ownership', () => {
  it('retains and seals unsolicited background output after the presentation closes', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    tab.controllers.streamController = new StreamController({
      plugin: plugin as any, state: tab.state, renderer: tab.session.messagePresentation,
      subagentManager: tab.services.subagentManager, getProviderId: () => 'claude',
      getMessagesEl: () => tab.session.presentation?.dom.messagesEl ?? null,
      getFileContextManager: () => null,
    });
    const save = jest.fn().mockResolvedValue(undefined);
    tab.controllers.conversationController = { save, detachPresentation: jest.fn() } as any;
    const scope = { kind: 'background' as const, sessionInstanceId: 'session-instance-1', turnId: 'detached-background', sequence: 1 };
    const context = createEventContext();
    await coordinatorDeps[0].onSessionEvent?.({ type: 'background_turn_started', scope }, context);
    await coordinatorDeps[0].onSessionEvent?.({ type: 'text_delta', text: 'Before ', scope: { ...scope, sequence: 2 } }, context);
    await detachTabPresentation(tab);
    await coordinatorDeps[0].onSessionEvent?.({ type: 'text_delta', text: 'after.', scope: { ...scope, sequence: 3 } }, context);
    expect(tab.state.messages[0].content).toBe('Before after.');
    expect(getRuntimeMessageProjection(tab)[0].content).toBe('');
    await coordinatorDeps[0].onSessionEvent?.({ type: 'background_turn_completed', reason: 'completed', scope: { ...scope, sequence: 4 } }, context);
    expect(tab.state.messages[0].contentBlocks).toEqual([
      expect.objectContaining({ type: 'text', content: 'Before after.' }),
    ]);
    expect(save).toHaveBeenCalledWith(true);
    expect(tab.state.attention?.kind).toBe('review');
    tab.controllers.streamController.dispose();
  });

  it('detaches without cancelling execution and fences a replacement presentation from old cleanup', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const runtime = tab.session;
    const coordinator = coordinatorInstances[0];
    runtime.state.messages = [{ id: 'answer', role: 'assistant', content: '', timestamp: 1 }];
    runtime.state.isStreaming = true;
    runtime.state.response.messageId = 'answer';
    runtime.state.response.text = 'retained';
    await detachTabPresentation(tab);
    expect(runtime.presentation).toBeNull();
    expect(runtime.state.isStreaming).toBe(true);
    expect(coordinator.cancel).not.toHaveBeenCalled();
    expect(coordinator.dispose).not.toHaveBeenCalled();
    const replacement = createTab({ plugin, containerEl: createMockEl() as any, runtime });
    const presentation = runtime.presentation;
    expect(replacement.session).toBe(runtime);
    expect(runtime.state.response.text).toBe('retained');
    expect(coordinatorInstances).toHaveLength(1);
    await detachTabPresentation(tab);
    expect(runtime.presentation).toBe(presentation);
    await detachTabPresentation(replacement);
  });

  beforeEach(() => {
    coordinatorInstances.length = 0;
    coordinatorDeps.length = 0;
    jest.clearAllMocks();
    const uiConfig = ProviderRegistry.getChatUIConfig('claude');
    (uiConfig.getDefaultModel as jest.Mock).mockReturnValue('claude-default');
    (uiConfig.getModelOptions as jest.Mock).mockReturnValue([
      { label: 'Claude Default', value: 'claude-default' },
      { label: 'Claude Alternate', value: 'claude-alternate' },
    ]);
  });

  it('creates exactly one tab-owned execution coordinator', () => {
    const tab = createTab({
      plugin: createPlugin(),
      containerEl: createMockEl() as any,
    });

    expect(tab.executionCoordinator).toBe(coordinatorInstances[0]);
    expect(coordinatorInstances).toHaveLength(1);
  });

  it('shows the permission mode menu when the provider exposes options without a toggle descriptor', () => {
    const plugin = createPlugin();
    const uiConfig = ProviderRegistry.getChatUIConfig('antigravity');
    (uiConfig.getPermissionModeOptions as jest.Mock).mockReturnValue([
      { label: 'Ask', value: 'normal' },
      { label: 'Auto', value: 'auto' },
    ]);
    expect('getPermissionModeToggle' in uiConfig).toBe(false);
    const setVisible = jest.fn();
    const tab = {
      conversationId: null,
      draftModel: 'antigravity-model',
      providerId: 'antigravity',
      session: {
        permissionSelections: new Map(),
        providerId: 'antigravity',
        reasoningSelections: new Map(),
      },
      state: {},
      ui: { permissionToggle: { setVisible } },
    } as any;

    refreshTabWorkspaceServices(tab, plugin);

    expect(setVisible).toHaveBeenCalledWith(true);
  });

  it('snapshots the global provider-qualified model without changing an existing blank tab', () => {
    const plugin = createPlugin();
    plugin.settings.lastSelectedChatModel = {
      providerId: 'claude',
      model: 'claude-default',
    };
    const existing = createTab({ plugin, containerEl: createMockEl() as any });

    plugin.settings.lastSelectedChatModel = {
      providerId: 'claude',
      model: 'claude-alternate',
    };
    const next = createTab({ plugin, containerEl: createMockEl() as any });

    expect(existing.draftModel).toBe('claude-default');
    expect(next.draftModel).toBe('claude-alternate');
    expect(next.providerId).toBe('claude');
  });

  it('adopts a provider default when a model-less blank tab gains available options', () => {
    const plugin = createPlugin();
    const uiConfig = ProviderRegistry.getChatUIConfig('claude');
    (uiConfig.getDefaultModel as jest.Mock).mockReturnValue(null);
    (uiConfig.getModelOptions as jest.Mock).mockReturnValue([]);
    const tab = createTab({ plugin, containerEl: createMockEl() as any });

    expect(tab.draftModel).toBeNull();

    (uiConfig.getDefaultModel as jest.Mock).mockReturnValue('claude-default');
    (uiConfig.getModelOptions as jest.Mock).mockReturnValue([
      { label: 'Claude Default', value: 'claude-default' },
    ]);

    expect(onProviderAvailabilityChanged(tab, plugin)).toBe(true);
    expect(tab.draftModel).toBe('claude-default');
    expect(tab.providerId).toBe('claude');
  });

  it('does not invalidate provider commands when model availability is unchanged', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const invalidate = jest.fn();
    tab.providerCatalogResolver = () => ({
      config: { providerId: 'claude', triggerChars: ['/'] },
      discovery: { invalidate },
    } as any);

    expect(onProviderAvailabilityChanged(tab, plugin)).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('keeps an explicit unavailable draft and composer until the user reselects', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any, draftModel: 'missing-choice' });
    tab.session.composer.value = 'pending input';
    expect(onProviderAvailabilityChanged(tab, plugin)).toBe(false);
    expect(tab.draftModel).toBe('missing-choice');
    expect(tab.session.composer.value).toBe('pending input');
  });

  it('keeps provider commands while replacing an unavailable model within the same provider', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const uiConfig = ProviderRegistry.getChatUIConfig('claude');
    (uiConfig.getModelOptions as jest.Mock).mockReturnValue([
      { label: 'Claude Default', value: 'claude-default' },
    ]);
    tab.draftModel = 'claude-stale';
    const invalidate = jest.fn();
    tab.providerCatalogResolver = () => ({
      config: { providerId: 'claude', triggerChars: ['/'] },
      discovery: { invalidate },
    } as any);

    expect(onProviderAvailabilityChanged(tab, plugin)).toBe(true);
    expect(tab.draftModel).toBe('claude-default');
    expect(tab.providerId).toBe('claude');
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('records an explicit blank-tab model choice as the future-tab seed', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: document.createElement('div') as any });
    initializeTabUI(tab, plugin);
    const modelOptions = Array.from(
      tab.dom.inputContainerEl.querySelectorAll('.claudian-model-option'),
    );
    const alternate = modelOptions.find(option =>
      Array.from(option.children).some(child => child.textContent === 'Claude Alternate')
    );

    (alternate as HTMLElement | undefined)?.click();
    await new Promise<void>(resolve => window.setTimeout(resolve, 0));

    expect(tab.draftModel).toBe('claude-alternate');
    expect(plugin.settings.lastSelectedChatModel).toEqual({
      providerId: 'claude',
      model: 'claude-alternate',
    });
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('does not seed an uninitialized provider after overlapping same-provider choices fail', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const getChatUIConfig = ProviderRegistry.getChatUIConfig as jest.Mock;
    const getEnabledProviderIds = ProviderRegistry.getEnabledProviderIds as jest.Mock;
    const resolveProviderForModel = ProviderRegistry.resolveProviderForModel as jest.Mock;
    const claudeConfig = getChatUIConfig('claude');
    const codexConfig = {
      ...claudeConfig,
      getModelOptions: jest.fn().mockReturnValue([
        { label: 'Codex First', value: 'codex-first' },
        { label: 'Codex Latest', value: 'codex-latest' },
      ]),
    };
    getChatUIConfig.mockImplementation((providerId: string) => (
      providerId === 'codex' ? codexConfig : claudeConfig
    ));
    getEnabledProviderIds.mockReturnValue(['claude', 'codex']);
    resolveProviderForModel.mockImplementation((model: string) => (
      model.startsWith('codex-') ? 'pi' : 'claude'
    ));
    let rejectCodexSwitch!: (error: Error) => void;
    const codexSwitch = new Promise<void>((_resolve, reject) => {
      rejectCodexSwitch = reject;
    });

    try {
      const plugin = createPlugin();
      const tab = createTab({ plugin, containerEl: document.createElement('div') as any });
      const initializeWelcome = jest.fn();
      tab.controllers.conversationController = { initializeWelcome } as any;
      initializeTabUI(tab, plugin, {
        onProviderChanged: () => codexSwitch,
      });
      await act(() => {
        tab.dom.inputContainerEl.querySelector<HTMLButtonElement>('[data-provider-filter="all"]')!.click();
      });
      const modelOptions = Array.from(
        tab.dom.inputContainerEl.querySelectorAll('.claudian-model-option'),
      );
      const first = modelOptions.find(option =>
        Array.from(option.children).some(child => child.textContent === 'Codex First')
      );
      const latest = modelOptions.find(option =>
        Array.from(option.children).some(child => child.textContent === 'Codex Latest')
      );

      (first as HTMLElement | undefined)?.click();
      (latest as HTMLElement | undefined)?.click();
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));

      expect(tab.providerId).toBe('codex');
      expect(tab.draftModel).toBe('codex-latest');
      expect(initializeWelcome).toHaveBeenCalledTimes(1);

      rejectCodexSwitch(new Error('Codex initialization failed'));
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));

      expect(tab.providerId).toBe('claude');
      expect(tab.draftModel).toBe('claude-default');
      expect(plugin.settings.lastSelectedChatModel).toBeUndefined();
    } finally {
      getChatUIConfig.mockReturnValue(claudeConfig);
      getEnabledProviderIds.mockReturnValue(['claude']);
      resolveProviderForModel.mockReturnValue('claude');
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  describe('favorite model settings', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    beforeEach(() => {
      globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
        disconnect: jest.fn(),
        observe: jest.fn(),
        unobserve: jest.fn(),
      })) as unknown as typeof ResizeObserver;
    });
    afterEach(() => { globalThis.ResizeObserver = originalResizeObserver; });

    it('persists favorites through the settings boundary without changing the model', async () => {
      const plugin = createPlugin();
      const refreshModelSelector = jest.fn();
      plugin.getAllViews.mockReturnValue([{ refreshModelSelector }]);
      const tab = createTab({ plugin, containerEl: document.createElement('div') as any });
      initializeTabUI(tab, plugin);
      const originalModel = tab.draftModel;
      const favorite = tab.dom.inputContainerEl.querySelector<HTMLButtonElement>('.claudian-model-favorite')!;
      expect(favorite).not.toBeNull();
      await act(async () => { favorite.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(plugin.mutateSettings).toHaveBeenCalled();
      expect(plugin.settings.favoriteModels).toHaveLength(1);
      expect(plugin.settings.favoriteModels[0].providerId).toBe('claude');
      expect(favorite.getAttribute('aria-pressed')).toBe('true');
      expect(tab.draftModel).toBe(originalModel);
      expect(plugin.chatModelSelection.commitIntent).not.toHaveBeenCalled();
      expect(refreshModelSelector).toHaveBeenCalledTimes(1);
      await act(async () => { favorite.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(plugin.settings.favoriteModels).toEqual([]);
      expect(favorite.getAttribute('aria-pressed')).toBe('false');
    });

    it('keeps favorite state unchanged when persistence fails', async () => {
      const plugin = createPlugin({ mutateSettings: jest.fn().mockRejectedValue(new Error('Disk full')) });
      const tab = createTab({ plugin, containerEl: document.createElement('div') as any });
      initializeTabUI(tab, plugin);
      const favorite = tab.dom.inputContainerEl.querySelector<HTMLButtonElement>('.claudian-model-favorite')!;
      expect(favorite).not.toBeNull();
      await act(async () => { favorite.click(); await new Promise(resolve => setTimeout(resolve, 0)); });
      expect(favorite.getAttribute('aria-pressed')).toBe('false');
      expect(plugin.getAllViews).not.toHaveBeenCalled();
      expect(plugin.chatModelSelection.commitIntent).not.toHaveBeenCalled();
    });

  });

  it('records an explicit bound-conversation model choice without changing its provider', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const conversation = createConversation();
    const plugin = createPlugin({
      updateConversation: jest.fn().mockResolvedValue(undefined),
    });
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      conversation,
    });
    initializeTabUI(tab, plugin);
    const modelOptions = Array.from(
      tab.dom.inputContainerEl.querySelectorAll('.claudian-model-option'),
    );
    const alternate = modelOptions.find(option =>
      Array.from(option.children).some(child => child.textContent === 'Claude Alternate')
    );

    (alternate as HTMLElement | undefined)?.click();
    await new Promise<void>(resolve => window.setTimeout(resolve, 0));

    expect(plugin.updateConversation).toHaveBeenCalledWith(conversation.id, {
      selectedModel: 'claude-alternate',
    });
    expect(plugin.settings.lastSelectedChatModel).toEqual({
      providerId: 'claude',
      model: 'claude-alternate',
    });
    expect(tab.providerId).toBe('claude');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('persists external context changes for a bound conversation', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const conversation = createConversation();
    const updateConversation = jest.fn().mockResolvedValue(undefined);
    const plugin = createPlugin({ updateConversation });
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      conversation,
    });
    initializeTabUI(tab, plugin);

    const result = tab.ui.externalContextSelector?.addExternalContext(tmpdir());
    await new Promise<void>(resolve => window.setTimeout(resolve, 0));

    expect(result?.success).toBe(true);
    expect(updateConversation).toHaveBeenCalledWith(conversation.id, {
      externalContextPaths: [tmpdir()],
    });
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('binds persisted native state and prepares only for a bound conversation', async () => {
    const conversation = createConversation();
    const plugin = createPlugin({
      getConversationById: jest.fn().mockResolvedValue(conversation),
    });
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      conversation,
    });
    const coordinator = coordinatorInstances[0];

    await initializeTabExecution(tab, plugin);

    expect(ensureInitialized).toHaveBeenCalledWith(
      plugin.providerHost,
      'claude',
      'tab-execution',
    );
    expect(coordinator.bindConversation).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      providerId: 'claude',
      resumeSeed: {
        providerSessionId: 'native-session',
        providerState: { threadId: 'thread-1' },
        resumeCheckpoint: 'checkpoint-1',
      },
    });
    expect(coordinator.prepare).toHaveBeenCalledTimes(1);
    expect(tab.lifecycleState).toBe('warm');
  });

  it('keeps blank-tab initialization session-free', async () => {
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
    });
    const coordinator = coordinatorInstances[0];

    await initializeTabExecution(tab, plugin, null);

    expect(coordinator.bindConversation).toHaveBeenCalledWith(null);
    expect(coordinator.prepare).not.toHaveBeenCalled();
  });

  it('routes /clear through the view layout before resetting the current tab', async () => {
    const conversation = createConversation();
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      conversation,
    });
    const handleNewConversationCommand = jest.fn().mockResolvedValue(true);
    initializeTabControllers(tab, plugin, {
      addChild: jest.fn(),
      handleNewConversationCommand,
      registerDomEvent: jest.fn(),
      registerEvent: jest.fn(),
    } as any);
    tab.dom.inputEl.value = '/clear';

    await tab.controllers.inputController!.sendMessage();

    expect(handleNewConversationCommand).toHaveBeenCalledTimes(1);
    expect(tab.conversationId).toBe(conversation.id);
  });

  it('preserves a continued turn when its provider is disabled before send', async () => {
    jest.mocked(ProviderRegistry.collectDiagnostics).mockResolvedValue({
      readiness: {
        status: 'disabled',
        checks: [
          { id: 'enabled', status: 'disabled', remediation: 'enableProvider' },
          { id: 'cli', status: 'disabled' },
          { id: 'models', status: 'disabled' },
          { id: 'selection', status: 'disabled' },
        ],
      },
    });
    const conversation = createConversation();
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      conversation,
    });
    const coordinator = coordinatorInstances.at(-1)!;
    initializeTabControllers(tab, plugin, {
      addChild: jest.fn(),
      registerDomEvent: jest.fn(),
      registerEvent: jest.fn(),
    } as any);
    tab.state.messages = [
      { id: 'user-1', role: 'user', content: 'Earlier request', timestamp: 1 },
      { id: 'assistant-1', role: 'assistant', content: 'Earlier response', timestamp: 2 },
    ];
    tab.state.currentConversationId = conversation.id;
    const messagesBeforeSend = tab.state.messages;
    tab.dom.inputEl.value = 'Keep this continued turn';

    await tab.controllers.inputController!.sendMessage();

    expect(tab.dom.inputEl.value).toBe('Keep this continued turn');
    expect(tab.state.messages).toEqual(messagesBeforeSend);
    expect(coordinator.execute).not.toHaveBeenCalled();
  });

  it('commits a provisional preview to cold state when the user types', () => {
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      lifecycleState: 'provisional',
    });

    wireTabInputEvents(tab, plugin);
    tab.dom.inputEl.value = 'Keep this draft';
    tab.dom.inputEl.dispatchEvent(new Event('input'));

    expect(tab.lifecycleState).toBe('cold');
  });

  it('commits a provisional preview to cold state when the user attaches an image', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      lifecycleState: 'provisional',
    });
    initializeTabUI(tab, plugin);

    const attached = await (tab.ui.imageContextManager as any).addImageFromFile({
      arrayBuffer: async () => new Uint8Array([1]).buffer,
      name: 'draft.png',
      size: 1,
      type: 'image/png',
    }, 'paste');

    expect(attached).toBe(true);
    expect(tab.lifecycleState).toBe('cold');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('commits a provisional preview when the user removes captured editor context', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      lifecycleState: 'provisional',
    });
    initializeTabUI(tab, plugin);
    initializeTabControllers(tab, plugin, {
      addChild: jest.fn(),
      registerDomEvent: jest.fn(),
      registerEvent: jest.fn(),
    } as any);
    const selectionController = tab.controllers.selectionController as any;
    selectionController.storedSelection = {
      lineCount: 1,
      notePath: 'note.md',
      selectedText: 'draft context',
    };
    selectionController.updateIndicator();

    const removeButton = tab.dom.contextRowEl.querySelector(
      '.claudian-context-chip-remove',
    ) as any;
    removeButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(tab.lifecycleState).toBe('cold');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('starts the floating jump pill timer from the current turn even if responseStartTime is stale', () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const nowSpy = jest.spyOn(performance, 'now').mockReturnValue(200_000);

    try {
      const plugin = createPlugin();
      const tab = createTab({
        plugin,
        containerEl: document.createElement('div') as any,
      });
      initializeTabUI(tab, plugin);

      const setLiveStatusSpy = jest.spyOn(tab.ui.navigationSidebar!, 'setLiveStatus');
      // Simulate a stale timestamp left over from a previous turn before InputController resets responseStartTime.
      tab.state.responseStartTime = 86_000;
      tab.state.isStreaming = true;

      expect(setLiveStatusSpy).toHaveBeenLastCalledWith({
        working: true,
        requiresAction: false,
        startedAt: 200_000,
      });

      nowSpy.mockReturnValue(205_000);
      tab.state.isStreaming = false;
      expect(setLiveStatusSpy).toHaveBeenLastCalledWith({
        working: false,
        requiresAction: false,
        startedAt: null,
      });
    } finally {
      nowSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('keeps a browsed conversation provisional after hydration', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const conversation = createConversation();
    const plugin = createPlugin({
      getConversationSync: jest.fn().mockReturnValue(conversation),
      switchConversation: jest.fn().mockResolvedValue(conversation),
      updateConversation: jest.fn().mockResolvedValue(undefined),
    });
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      conversation,
      lifecycleState: 'provisional',
    });
    initializeTabUI(tab, plugin);
    initializeTabControllers(tab, plugin, {
      addChild: jest.fn(),
      registerDomEvent: jest.fn(),
      registerEvent: jest.fn(),
    } as any);

    await tab.controllers.conversationController!.switchTo(conversation.id);

    expect(tab.lifecycleState).toBe('provisional');
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('activates conversation-owned input after the real tab switch callback settles', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const oldConversation = createConversation();
    const nextConversation = {
      ...createConversation(),
      id: 'conversation-2',
      sessionId: 'native-session-2',
    };
    const plugin = createPlugin({
      getConversationSync: jest.fn((id) => (
        id === oldConversation.id ? oldConversation : nextConversation
      )),
      switchConversation: jest.fn().mockResolvedValue(nextConversation),
      updateConversation: jest.fn().mockResolvedValue(undefined),
    });
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      conversation: oldConversation,
    });
    tab.state.currentConversationId = oldConversation.id;
    initializeTabUI(tab, plugin);
    initializeTabControllers(tab, plugin, {
      addChild: jest.fn(),
      registerDomEvent: jest.fn(),
      registerEvent: jest.fn(),
    } as any);
    const onConversationActivated = jest.spyOn(
      tab.controllers.inputController!,
      'onConversationActivated',
    ).mockImplementation(() => {
      expect(tab.state.isSwitchingConversation).toBe(false);
    });

    await tab.controllers.conversationController!.switchTo(nextConversation.id);

    expect(onConversationActivated).toHaveBeenCalledTimes(1);
    expect(tab.state.currentConversationId).toBe(nextConversation.id);
    globalThis.ResizeObserver = originalResizeObserver;
  });

  it('routes requested events through the current input controller', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const handleExecutionEvent = jest.fn();
    tab.controllers.inputController = { handleExecutionEvent } as any;
    const event = { type: 'text_delta' } as any;

    await coordinatorDeps[0].onRequestedEvent?.(event, {} as any);

    expect(handleExecutionEvent).toHaveBeenCalledWith(event);
  });

  it('applies requested plan-mode changes to the tab UI', async () => {
    const plugin = createPlugin();
    plugin.settings.permissionMode = 'yolo';
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const handleExecutionEvent = jest.fn();
    const handleExitPlanMode = jest.fn().mockResolvedValue({ type: 'approve' });
    tab.controllers.inputController = { handleExecutionEvent, handleExitPlanMode } as any;
    tab.state.interactions.attachPresentation({
      requestPlanDecision: async (request: ProviderPlanInteractionRequest) => ({ interactionId: request.interactionId, decision: await handleExitPlanMode() }),
      dismissInteraction: jest.fn(),
    } as any);

    await coordinatorDeps[0].onRequestedEvent?.({
      mode: 'plan',
      scope: {
        executionId: 'execution-1',
        kind: 'requested',
        sequence: 1,
        sessionInstanceId: 'session-instance-1',
        turnId: 'turn-1',
      },
      snapshot: {
        permissionMode: 'plan',
      },
      type: 'mode_changed',
    } as any, {} as any);

    expect(plugin.settings.permissionMode).toBe('plan');
    expect(tab.state.prePlanPermissionMode).toBe('yolo');
    expect(tab.dom.inputWrapper.hasClass('claudian-input-plan-mode')).toBe(false);
    expect(handleExecutionEvent).not.toHaveBeenCalled();

    await coordinatorDeps[0].interactionPort.requestPlanDecision({
      input: {},
      interactionId: 'interaction-1',
      kind: 'plan-decision',
      presentation: {},
      sessionInstanceId: 'session-instance-1',
      turnId: 'turn-1',
    }, new AbortController().signal);

    expect(plugin.settings.permissionMode).toBe('yolo');
    expect(tab.state.prePlanPermissionMode).toBeNull();
  });

  it('preserves Grok native permission modes from provider events', async () => {
    const conversation = {
      ...createConversation(),
      providerId: 'grok',
      selectedModel: 'grok/grok-4',
    };
    const plugin = createPlugin({
      getConversationSync: jest.fn().mockReturnValue(conversation),
    });
    const getChatUIConfig = jest.mocked(ProviderRegistry.getChatUIConfig);
    const originalGetChatUIConfig = getChatUIConfig.getMockImplementation();
    const grokUiConfig = getChatUIConfig('claude');
    getChatUIConfig.mockReturnValue({
      ...grokUiConfig,
      applyPermissionMode: (mode: string, settings: Record<string, unknown>) => {
        settings.permissionMode = mode;
      },
      getPermissionModeOptions: () => [{ value: 'auto', label: 'Auto' }],
    } as any);
    const tab = createTab({ plugin, containerEl: createMockEl() as any, conversation });
    expect(tab.conversationId).toBe(conversation.id);

    await coordinatorDeps[0].onRequestedEvent?.({
      mode: 'auto',
      scope: {
        executionId: 'execution-1',
        kind: 'requested',
        sequence: 1,
        sessionInstanceId: 'session-instance-1',
        turnId: 'turn-1',
      },
      snapshot: { permissionMode: 'auto' },
      type: 'mode_changed',
    } as any, {} as any);
    if (originalGetChatUIConfig) getChatUIConfig.mockImplementation(originalGetChatUIConfig);

    expect(plugin.settings.permissionMode).toBe('auto');
  });

  it('retains approval identity and permissions until presentation becomes available', async () => {
    const tab = createTab({ plugin: createPlugin(), containerEl: createMockEl() as any });
    const additionalPermissions = { network: { allowedDomains: ['example.com'] } };
    const request = {
      kind: 'approval' as const, interactionId: 'headless-approval',
      sessionInstanceId: 'session-instance-1', turnId: 'turn-1',
      toolName: 'Bash', input: { command: 'curl example.com' }, description: 'Fetch page',
      additionalPermissions,
    };
    let settled = false;
    const result = coordinatorDeps[0].interactionPort.requestApproval(request, new AbortController().signal);
    void result.then(() => { settled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(tab.state.requiresAction).toBe(true);
    expect(tab.state.interactions.pending).toEqual([request]);
    const present = jest.fn(async request => ({ interactionId: request.interactionId, decision: 'allow' }));
    tab.state.interactions.attachPresentation({ requestApproval: present, dismissInteraction: jest.fn() } as any);
    await expect(result).resolves.toEqual({ interactionId: 'headless-approval', decision: 'allow' });
    expect(present.mock.calls[0][0].additionalPermissions).toBe(additionalPermissions);
    expect(tab.state.requiresAction).toBe(false);
  });

  it('routes provider interactions through the registered presentation', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const handleApprovalRequest = jest.fn().mockResolvedValue('allow');
    tab.state.interactions.attachPresentation({
      requestApproval: async (request: ProviderApprovalInteractionRequest) => ({ interactionId: request.interactionId,
        decision: await handleApprovalRequest(request.toolName, request.input, request.description, {}) }),
      dismissInteraction: jest.fn(),
    } as any);

    await expect(coordinatorDeps[0].interactionPort.requestApproval({
      description: 'Read note',
      input: { path: 'note.md' },
      interactionId: 'interaction-1',
      kind: 'approval',
      sessionInstanceId: 'session-instance-1',
      toolName: 'Read',
      turnId: 'turn-1',
    }, new AbortController().signal)).resolves.toEqual({
      decision: 'allow',
      interactionId: 'interaction-1',
    });
    expect(handleApprovalRequest).toHaveBeenCalledWith(
      'Read',
      { path: 'note.md' },
      'Read note',
      {},
    );
    expect(tab.state.attention).toBeNull();
  });

  it('keeps provider interactions action-required until they settle', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    let resolveApproval!: (decision: string) => void;
    const handleApprovalRequest = jest.fn().mockReturnValue(new Promise((resolve) => {
      resolveApproval = resolve;
    }));
    tab.state.interactions.attachPresentation({
      requestApproval: async (request: ProviderApprovalInteractionRequest) => ({ interactionId: request.interactionId, decision: await handleApprovalRequest() }),
      dismissInteraction: jest.fn(),
    } as any);

    const request = coordinatorDeps[0].interactionPort.requestApproval({
      description: 'Read note',
      input: {},
      interactionId: 'interaction-1',
      kind: 'approval',
      sessionInstanceId: 'session-instance-1',
      toolName: 'Read',
      turnId: 'turn-1',
    }, new AbortController().signal);

    await Promise.resolve();
    expect(tab.state.requiresAction).toBe(true);
    expect(coordinatorDeps[0].warmExecution?.canCool()).toBe(false);

    resolveApproval('allow');
    await request;

    expect(tab.state.attention).toBeNull();
  });

  it('allows review-only tabs to cool', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });

    tab.state.markReviewRequired();

    expect(coordinatorDeps[0].warmExecution?.canCool()).toBe(true);
  });

  it.each([true, false])('buffers and saves background output with connected presentation=%s', async connected => {
    const now = jest.spyOn(performance, 'now')
      .mockReturnValueOnce(10_000)
      .mockReturnValueOnce(15_000);
    const plugin = createPlugin();
    const onReviewableSettlement = jest.fn();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      captureReviewableSettlement: () => onReviewableSettlement,
    });
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: connected });
    const assistantEl = createMockEl();
    assistantEl.querySelector = jest.fn().mockReturnValue(createMockEl());
    tab.renderer = {
      addMessage: jest.fn().mockReturnValue(assistantEl),
      finalizeCompletedWork: jest.fn(),
      scrollToBottom: jest.fn(),
    } as any;
    tab.controllers.streamController = {
      appendText: jest.fn(),
      finalizeCurrentTextBlock: jest.fn(),
      finalizeCurrentThinkingBlock: jest.fn(),
      handleStreamChunk: jest.fn(),
      hideThinkingIndicator: jest.fn(),
    } as any;
    tab.controllers.conversationController = {
      save: jest.fn().mockResolvedValue(undefined),
    } as any;
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'background-turn-1',
    };

    const context = createEventContext();
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'text_delta',
      text: 'background result',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);

    expect(tab.controllers.streamController!.handleStreamChunk).toHaveBeenCalledWith(
      { content: 'background result', type: 'text' },
      expect.objectContaining({ role: 'assistant' }),
    );
    expect(tab.controllers.conversationController!.save).not.toHaveBeenCalled();

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 3 },
    }, context);

    expect(tab.controllers.streamController!.handleStreamChunk).toHaveBeenCalledWith(
      { content: 'background result', type: 'text' },
      expect.objectContaining({ role: 'assistant' }),
    );
    expect(tab.controllers.conversationController!.save).toHaveBeenCalledWith(true);
    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
    expect(tab.renderer!.finalizeCompletedWork).toHaveBeenCalledWith(
      expect.objectContaining({ durationSeconds: 5 }),
    );
    now.mockRestore();
  });

  it('records a background turn that completed without visible output', async () => {
    const write = jest.fn(async () => undefined);
    const plugin = createPlugin({
      providerHost: { diagnosticLog: { write }, executionLifecycleRegistry: {} },
    });
    const onReviewableSettlement = jest.fn();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      captureReviewableSettlement: () => onReviewableSettlement,
    });
    tab.controllers.conversationController = {
      save: jest.fn().mockResolvedValue(undefined),
    } as any;
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'quiet-turn',
    };
    const context = createEventContext();

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);

    expect(onReviewableSettlement).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith(expect.objectContaining({
      event: 'background-turn-completion-dropped',
      message: expect.stringContaining('no-visible-output'),
      source: 'claude',
    }));
  });

  it('restores the foreground stream target between background output events', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: true });
    const foregroundContentEl = createMockEl();
    const foregroundTextEl = createMockEl();
    const backgroundContentEl = createMockEl();
    const assistantEl = createMockEl();
    assistantEl.querySelector = jest.fn().mockReturnValue(backgroundContentEl);
    tab.renderer = {
      addMessage: jest.fn().mockReturnValue(assistantEl),
      scrollToBottom: jest.fn(),
    } as any;
    tab.state.currentContentEl = foregroundContentEl as any;
    tab.state.currentTextEl = foregroundTextEl as any;
    tab.state.currentTextContent = 'foreground output';
    tab.state.responseStartTime = 42;
    const appendBackgroundText = jest.fn();
    tab.controllers.streamController = {
      appendBackgroundText,
      handleStreamChunk: jest.fn(),
    } as any;
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'background-turn-interleaved',
    };
    const context = createEventContext();

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'text_delta',
      text: 'child result',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);

    expect(appendBackgroundText).toHaveBeenCalledWith('child result', expect.objectContaining({ role: 'assistant' }));
    expect(tab.state.currentContentEl).toBe(foregroundContentEl);
    expect(tab.state.currentTextEl).toBe(foregroundTextEl);
    expect(tab.state.currentTextContent).toBe('foreground output');
    expect(tab.state.responseStartTime).toBe(42);
  });

  it('captures background review activity before persistence completes', async () => {
    const plugin = createPlugin();
    const reportReviewableSettlement = jest.fn();
    let resolveCapture!: () => void;
    const captureReached = new Promise<void>((resolve) => {
      resolveCapture = resolve;
    });
    const captureReviewableSettlement = jest.fn(() => {
      resolveCapture();
      return reportReviewableSettlement;
    });
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      captureReviewableSettlement,
    });
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: true });
    const assistantEl = createMockEl();
    assistantEl.querySelector = jest.fn().mockReturnValue(createMockEl());
    tab.renderer = {
      addMessage: jest.fn().mockReturnValue(assistantEl),
      scrollToBottom: jest.fn(),
    } as any;
    tab.controllers.streamController = {
      appendText: jest.fn(),
      finalizeCurrentTextBlock: jest.fn(),
      finalizeCurrentThinkingBlock: jest.fn(),
      handleStreamChunk: jest.fn(),
      hideThinkingIndicator: jest.fn(),
    } as any;
    let resolveSave!: () => void;
    const save = jest.fn().mockReturnValue(new Promise<void>((resolve) => {
      resolveSave = resolve;
    }));
    tab.controllers.conversationController = { save, detachPresentation: jest.fn() } as any;
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'background-turn-slow-save',
    };
    const context = createEventContext();

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'text_delta',
      text: 'background result',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);
    const completion = coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 3 },
    }, context);

    await captureReached;
    expect(captureReviewableSettlement).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(true);
    expect(reportReviewableSettlement).not.toHaveBeenCalled();

    resolveSave();
    await completion;

    expect(reportReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('records background completion activity without renderable output', async () => {
    const plugin = createPlugin();
    const onReviewableSettlement = jest.fn();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      captureReviewableSettlement: () => onReviewableSettlement,
    });
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: true });
    const save = jest.fn().mockResolvedValue(undefined);
    tab.controllers.conversationController = {
      save,
    } as any;
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'background-turn-empty',
    };
    const context = createEventContext();

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);

    expect(save).toHaveBeenCalledWith(true);
    expect(onReviewableSettlement).not.toHaveBeenCalled();
  });

  it('does not request review for metadata-only background output', async () => {
    const plugin = createPlugin();
    const onReviewableSettlement = jest.fn();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      captureReviewableSettlement: () => onReviewableSettlement,
    });
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: true });
    const handleStreamChunk = jest.fn();
    const save = jest.fn().mockResolvedValue(undefined);
    tab.controllers.streamController = { handleStreamChunk } as any;
    tab.controllers.conversationController = { save } as any;
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'background-turn-metadata',
    };
    const context = createEventContext();

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'usage_updated',
      usage: {
        contextTokens: 10,
        contextWindow: 100,
        inputTokens: 10,
        percentage: 10,
      },
      scope: { ...backgroundScope, sequence: 2 },
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 3 },
    }, context);

    expect(handleStreamChunk).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'usage' }),
      expect.objectContaining({ role: 'assistant' }),
    );
    expect(save).toHaveBeenCalledWith(true);
    expect(onReviewableSettlement).not.toHaveBeenCalled();
  });

  it('discards binding output when a transition rejects session-event admission', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: true });
    const assistantEl = createMockEl();
    assistantEl.querySelector = jest.fn().mockReturnValue(createMockEl());
    tab.renderer = {
      addMessage: jest.fn().mockReturnValue(assistantEl),
      scrollToBottom: jest.fn(),
    } as any;
    const handleStreamChunk = jest.fn();
    tab.controllers.streamController = {
      appendText: jest.fn(),
      finalizeCurrentTextBlock: jest.fn(),
      finalizeCurrentThinkingBlock: jest.fn(),
      handleStreamChunk,
      hideThinkingIndicator: jest.fn(),
    } as any;
    const save = jest.fn().mockResolvedValue(undefined);
    tab.controllers.conversationController = { save } as any;
    const context = createEventContext();
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'reused-background-turn',
    };

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    await coordinatorDeps[0].onSessionEvent?.({
      type: 'text_delta',
      text: 'discarded old output',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);

    tab.state.isSwitchingConversation = true;
    await coordinatorDeps[0].onSessionEvent?.({
      category: 'provider',
      message: 'transition boundary',
      recoverable: true,
      scope: {
        kind: 'session',
        sequence: 1,
        sessionInstanceId: 'session-instance-1',
      },
      type: 'session_error',
    }, context);
    tab.state.isSwitchingConversation = false;

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 3 },
    }, context);

    expect(handleStreamChunk).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
  });

  it('routes async subagent completion without transcript mutation', async () => {
    const plugin = createPlugin();
    const onReviewableSettlement = jest.fn();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      captureReviewableSettlement: () => onReviewableSettlement,
    });
    const subagent = { id: 'task-1', mode: 'async', status: 'completed' } as any;
    const applyAsyncSubagentCompletion = jest.fn().mockReturnValue(subagent);
    const recoverAsyncSubagentCompletion = jest.fn().mockResolvedValue(undefined);
    tab.controllers.streamController = {
      applyAsyncSubagentCompletion,
      recoverAsyncSubagentCompletion,
      showThinkingIndicator: jest.fn(),
    } as any;
    tab.controllers.conversationController = {
      save: jest.fn().mockResolvedValue(undefined),
    } as any;
    coordinatorInstances[0].snapshot = { providerSessionId: 'native-session' };

    await coordinatorDeps[0].onSessionEvent?.({
      originatingTurnId: 'turn-1',
      result: 'done',
      scope: {
        kind: 'session',
        sequence: 1,
        sessionInstanceId: 'session-instance-1',
      },
      status: 'completed',
      subagentId: 'subagent-1',
      toolCallId: 'spawning-tool',
      type: 'async_subagent_completed',
    }, createEventContext());

    expect(applyAsyncSubagentCompletion).toHaveBeenCalledWith({
      providerSessionId: 'native-session',
      result: 'done',
      status: 'completed',
      taskId: 'subagent-1',
      toolUseId: 'spawning-tool',
      type: 'async_subagent_completion',
    });
    expect(recoverAsyncSubagentCompletion).toHaveBeenCalledWith(
      subagent,
      'native-session',
    );
    expect(tab.controllers.conversationController!.save).toHaveBeenCalledWith(true);
    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('applies async subagent completion before queued background recovery', async () => {
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
    });
    const subagent = {
      id: 'task-1',
      mode: 'async' as const,
      status: 'completed' as const,
    };
    const applyAsyncSubagentCompletion = jest.fn().mockReturnValue(subagent);
    const recoverAsyncSubagentCompletion = jest.fn().mockResolvedValue(undefined);
    const showThinkingIndicator = jest.fn();
    const save = jest.fn().mockResolvedValue(undefined);
    tab.controllers.streamController = {
      applyAsyncSubagentCompletion,
      recoverAsyncSubagentCompletion,
      showThinkingIndicator,
    } as any;
    tab.controllers.conversationController = { save } as any;
    coordinatorInstances[0].snapshot = { providerSessionId: 'native-session' };

    let releaseBackgroundWork!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseBackgroundWork = resolve;
    });
    tab.session.enqueueBackgroundWork(() => blocked);
    await Promise.resolve();

    const completion = coordinatorDeps[0].onSessionEvent?.({
      originatingTurnId: 'turn-1',
      scope: {
        kind: 'session',
        sequence: 1,
        sessionInstanceId: 'session-instance-1',
      },
      status: 'completed',
      subagentId: 'subagent-1',
      type: 'async_subagent_completed',
    }, createEventContext());

    expect(applyAsyncSubagentCompletion).toHaveBeenCalledWith({
      providerSessionId: 'native-session',
      status: 'completed',
      taskId: 'subagent-1',
      type: 'async_subagent_completion',
    });
    expect(showThinkingIndicator).not.toHaveBeenCalled();
    expect(recoverAsyncSubagentCompletion).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();

    releaseBackgroundWork();
    await completion;

    expect(recoverAsyncSubagentCompletion).toHaveBeenCalledWith(
      subagent,
      'native-session',
    );
    expect(save).toHaveBeenCalledWith(true);
  });

  it('drains deferred background rendering before a conversation transition can proceed', async () => {
    const oldConversation = createConversation();
    const nextConversation = {
      ...createConversation(),
      id: 'conversation-2',
      sessionId: 'native-session-2',
      title: 'Next conversation',
    };
    const updateConversation = jest.fn().mockResolvedValue(undefined);
    const switchConversation = jest.fn().mockResolvedValue(nextConversation);
    const plugin = createPlugin({
      getConversationSync: jest.fn((id) => (
        id === oldConversation.id ? oldConversation : nextConversation
      )),
      switchConversation,
      updateConversation,
    });
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      conversation: oldConversation,
    });
    tab.state.currentConversationId = oldConversation.id;
    Object.defineProperty(tab.dom.contentEl, 'isConnected', { value: true });
    const assistantEl = createMockEl();
    assistantEl.querySelector = jest.fn().mockReturnValue(createMockEl());
    tab.renderer = {
      addMessage: jest.fn().mockReturnValue(assistantEl),
      renderMessages: jest.fn().mockReturnValue(createMockEl()),
      scrollToBottom: jest.fn(),
    } as any;
    let releaseRender!: () => void;
    const renderBlocked = new Promise<void>((resolve) => {
      releaseRender = resolve;
    });
    const handleStreamChunk = jest.fn().mockReturnValue(renderBlocked);
    tab.controllers.streamController = {
      appendText: jest.fn(),
      finalizeCurrentTextBlock: jest.fn(),
      finalizeCurrentThinkingBlock: jest.fn(),
      handleStreamChunk,
      hideThinkingIndicator: jest.fn(),
    } as any;
    const conversationController = installTransitionController(tab, plugin);
    const context = createEventContext();
    const backgroundScope = {
      kind: 'background' as const,
      sequence: 1,
      sessionInstanceId: 'session-instance-1',
      turnId: 'background-turn-race',
    };

    await coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_started',
      scope: backgroundScope,
    }, context);
    const textDelta = coordinatorDeps[0].onSessionEvent?.({
      type: 'text_delta',
      text: 'old conversation result',
      scope: { ...backgroundScope, sequence: 2 },
    }, context);
    const completion = coordinatorDeps[0].onSessionEvent?.({
      type: 'background_turn_completed',
      reason: 'completed',
      scope: { ...backgroundScope, sequence: 3 },
    }, context);
    for (let attempt = 0; attempt < 10 && handleStreamChunk.mock.calls.length === 0; attempt++) {
      await Promise.resolve();
    }
    expect(handleStreamChunk).toHaveBeenCalledTimes(1);

    const transition = conversationController.switchTo('conversation-2');
    const earlyTransition = await Promise.race([
      transition.then(() => 'completed' as const),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 0)),
    ]);
    expect(earlyTransition).toBe('blocked');
    expect(switchConversation).not.toHaveBeenCalled();

    releaseRender();
    await textDelta;
    await completion;
    await transition;

    expect(updateConversation).toHaveBeenCalled();
    expect(updateConversation.mock.calls.every(([id]) => id === oldConversation.id)).toBe(true);
    expect(tab.state.currentConversationId).toBe('conversation-2');
  });

  it('fences async-subagent recovery while a conversation switch waits for it', async () => {
    const oldConversation = createConversation();
    const nextConversation = {
      ...createConversation(),
      id: 'conversation-2',
      sessionId: 'native-session-2',
      title: 'Next conversation',
    };
    const updateConversation = jest.fn().mockResolvedValue(undefined);
    const switchConversation = jest.fn().mockResolvedValue(nextConversation);
    const plugin = createPlugin({
      getConversationSync: jest.fn((id) => (
        id === oldConversation.id ? oldConversation : nextConversation
      )),
      switchConversation,
      updateConversation,
    });
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      conversation: oldConversation,
    });
    tab.state.currentConversationId = oldConversation.id;
    tab.renderer = {
      renderMessages: jest.fn().mockReturnValue(createMockEl()),
    } as any;
    let releaseRecovery!: () => void;
    const recoveryBlocked = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    const applyAsyncSubagentCompletion = jest.fn().mockReturnValue({
      id: 'task-1',
      mode: 'async',
      status: 'completed',
    });
    const recoverAsyncSubagentCompletion = jest.fn().mockReturnValue(recoveryBlocked);
    tab.controllers.streamController = {
      applyAsyncSubagentCompletion,
      recoverAsyncSubagentCompletion,
      showThinkingIndicator: jest.fn(),
    } as any;
    const conversationController = installTransitionController(tab, plugin);
    const save = jest.spyOn(conversationController, 'save');
    coordinatorInstances[0].snapshot = { providerSessionId: 'native-session' };
    const context = createEventContext();

    const completion = coordinatorDeps[0].onSessionEvent?.({
      originatingTurnId: 'turn-1',
      scope: {
        kind: 'session',
        sequence: 1,
        sessionInstanceId: 'session-instance-1',
      },
      status: 'completed',
      subagentId: 'subagent-1',
      type: 'async_subagent_completed',
    }, context);
    for (
      let attempt = 0;
      attempt < 10 && recoverAsyncSubagentCompletion.mock.calls.length === 0;
      attempt++
    ) {
      await Promise.resolve();
    }
    expect(applyAsyncSubagentCompletion).toHaveBeenCalledTimes(1);
    expect(recoverAsyncSubagentCompletion).toHaveBeenCalledTimes(1);

    const transition = conversationController.switchTo(nextConversation.id);
    const earlyTransition = await Promise.race([
      transition.then(() => 'completed' as const),
      new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 0)),
    ]);
    expect(earlyTransition).toBe('blocked');
    expect(switchConversation).not.toHaveBeenCalled();

    coordinatorInstances[0].isEventContextCurrent.mockReturnValue(false);
    releaseRecovery();
    await completion;
    await transition;

    expect(save).toHaveBeenCalledTimes(1);
    expect(updateConversation.mock.calls.every(([id]) => id === oldConversation.id)).toBe(true);
    expect(tab.state.currentConversationId).toBe(nextConversation.id);
  });

  it('disposes coordinator ownership on tab close', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const coordinator = coordinatorInstances[0];

    await destroyTab(tab);

    expect(coordinator.dispose).toHaveBeenCalledTimes(1);
    expect(tab.executionCoordinator).toBeNull();
  });

  it('cancels and awaits an active turn before disposing coordinator ownership', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const coordinator = coordinatorInstances[0];
    let resolveTurn!: () => void;
    tab.session.activeTurn = new Promise<void>((resolve) => {
      resolveTurn = resolve;
    });
    tab.state.currentConversationId = 'active-conversation';
    const save = jest.fn().mockResolvedValue(undefined);
    tab.controllers.conversationController = { save, detachPresentation: jest.fn() } as any;
    coordinator.cancel.mockImplementation(() => resolveTurn());

    await destroyTab(tab);

    expect(coordinator.cancel).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(true);
    expect(coordinator.dispose).toHaveBeenCalledTimes(1);
  });

  it('numbers a fork from canonical user turns while retaining non-canonical history', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({
      disconnect: jest.fn(),
      observe: jest.fn(),
      unobserve: jest.fn(),
    })) as unknown as typeof ResizeObserver;
    const conversation = createConversation();
    const plugin = createPlugin({
      getConversationSync: jest.fn().mockReturnValue(conversation),
    });
    const forkRequest = jest.fn().mockResolvedValue(undefined);
    const tab = createTab({
      plugin,
      containerEl: document.createElement('div') as any,
      conversation,
    });
    initializeTabUI(tab, plugin);
    initializeTabControllers(
      tab,
      plugin,
      {
        addChild: jest.fn(),
        registerDomEvent: jest.fn(),
        registerEvent: jest.fn(),
      } as any,
      forkRequest,
    );
    tab.state.messages = [
      {
        content: 'A',
        id: 'user-a',
        role: 'user',
        timestamp: 1,
        userMessageId: 'native-user-a',
      },
      {
        assistantMessageId: 'assistant-a',
        content: 'reply A',
        id: 'assistant-a',
        role: 'assistant',
        timestamp: 2,
      },
      {
        content: 'interrupt marker',
        id: 'interrupt-a',
        isInterrupt: true,
        role: 'user',
        timestamp: 3,
      },
      {
        content: 'rebuilt context',
        id: 'rebuilt-a',
        isRebuiltContext: true,
        role: 'user',
        timestamp: 4,
      },
      {
        content: 'B',
        id: 'user-b',
        role: 'user',
        timestamp: 5,
        userMessageId: 'native-user-b',
      },
      {
        assistantMessageId: 'assistant-b',
        content: 'reply B',
        id: 'assistant-b',
        role: 'assistant',
        timestamp: 6,
      },
    ];

    await (tab.renderer as any).forkCallback('assistant-b');

    expect(coordinatorInstances[0].resolveForkSource).toHaveBeenCalledWith(
      'assistant-b',
      expect.any(Function),
    );
    expect(forkRequest).toHaveBeenCalledWith(expect.objectContaining({
      forkAtUserMessage: 2,
      messages: expect.arrayContaining([
        expect.objectContaining({ id: 'interrupt-a', isInterrupt: true }),
        expect.objectContaining({ id: 'rebuilt-a', isRebuiltContext: true }),
      ]),
      resumeAt: 'assistant-b',
      sourceSessionId: 'native-session',
    }));

    globalThis.ResizeObserver = originalResizeObserver;
  });

  it.each([true, false])('handles /side during a turn with checkpoint support %s', async checkpoint => {
    const capabilities = jest.mocked(ProviderRegistry.getCapabilities);
    const original = capabilities('claude');
    capabilities.mockReturnValue({
      ...original, supportsFork: true, forkMode: checkpoint ? 'checkpoint' : 'full-session',
      supportsForkDuringTurn: checkpoint ? true : undefined,
    });
    try {
      const conversation = createConversation();
      const plugin = createPlugin({ getConversationSync: jest.fn().mockReturnValue(conversation) });
      const tab = createTab({ plugin, containerEl: createMockEl() as any, conversation });
      const request = jest.fn().mockResolvedValue(true);
      initializeTabControllers(tab, plugin, {
        addChild: jest.fn(), registerDomEvent: jest.fn(), registerEvent: jest.fn(),
      } as any, request);
      tab.state.messages = [
        { id: 'first', role: 'user', content: 'First', timestamp: 1 },
        { id: 'done', role: 'assistant', assistantMessageId: 'step-1', content: 'Done', timestamp: 2 },
      ];
      tab.state.isStreaming = true;
      tab.state.addMessage({ id: 'next', role: 'user', content: 'Next', timestamp: 3 });
      tab.state.addMessage({ id: 'partial', role: 'assistant', assistantMessageId: 'step-3', content: 'Partial', timestamp: 4 });
      tab.dom.inputEl.value = '/side inspect';
      await tab.controllers.inputController!.sendMessage();
      const expected = expect.objectContaining({
        resumeAt: 'step-1', sideQuestion: 'inspect', messages: tab.state.messages.slice(0, 2),
      });
      expect(request.mock.calls).toEqual(checkpoint ? [[expected]] : []);
      expect(tab.dom.inputEl.value).toBe(checkpoint ? '' : '/side inspect');
      expect(tab.state.isStreaming).toBe(true);
      expect(tab.state.messages).toHaveLength(4);
    } finally { capabilities.mockReturnValue(original); }
  });

  it('honors an explicit busy fork veto for /side and preserves the draft', async () => {
    const capabilities = jest.mocked(ProviderRegistry.getCapabilities);
    const original = capabilities('claude');
    capabilities.mockReturnValue({ ...original, supportsFork: true, supportsForkDuringTurn: false });
    try {
      const conversation = createConversation();
      const plugin = createPlugin({ getConversationSync: jest.fn().mockReturnValue(conversation) });
      const tab = createTab({ plugin, containerEl: createMockEl() as any, conversation });
      const request = jest.fn().mockResolvedValue(true);
      initializeTabControllers(tab, plugin, {
        addChild: jest.fn(), registerDomEvent: jest.fn(), registerEvent: jest.fn(),
      } as any, request);
      tab.state.messages = [
        { id: 'first', role: 'user', content: 'First', timestamp: 1 },
        { id: 'done', role: 'assistant', assistantMessageId: 'checkpoint', content: 'Done', timestamp: 2 },
      ];
      tab.state.isStreaming = true;
      tab.state.addMessage({ id: 'next', role: 'user', content: 'Next', timestamp: 3 });
      tab.dom.inputEl.value = '/side inspect';
      await tab.controllers.inputController!.sendMessage();
      expect(request).not.toHaveBeenCalled();
      expect(tab.dom.inputEl.value).toBe('/side inspect');
      expect(tab.state.isStreaming).toBe(true);
      tab.state.isStreaming = false;
      await tab.controllers.inputController!.sendMessage();
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ resumeAt: 'checkpoint', sideQuestion: 'inspect' }));
    } finally { capabilities.mockReturnValue(original); }
  });

  it('forks only the settled prefix before a streaming submission, even with early IDs and steers', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({ disconnect: jest.fn(), observe: jest.fn(), unobserve: jest.fn() })) as unknown as typeof ResizeObserver;
    const originalCapabilities = ProviderRegistry.getCapabilities('claude');
    jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({ ...originalCapabilities, supportsFork: true, supportsForkDuringTurn: true });
    try {
      const conversation = createConversation();
      const plugin = createPlugin({ getConversationSync: jest.fn().mockReturnValue(conversation) });
      const forkRequest = jest.fn().mockResolvedValue(undefined);
      const tab = createTab({ plugin, containerEl: document.createElement('div') as any, conversation });
      initializeTabUI(tab, plugin);
      initializeTabControllers(tab, plugin, { addChild: jest.fn(), registerDomEvent: jest.fn(), registerEvent: jest.fn() } as any, forkRequest);
      tab.state.messages = [
        { id: 'q', role: 'user', content: 'Question', timestamp: 1 },
        { id: 'done', role: 'assistant', assistantMessageId: 'checkpoint', content: 'Done', timestamp: 2 },
      ];
      tab.state.isStreaming = true;
      tab.state.addMessage({ id: 'next', role: 'user', content: 'Continue', timestamp: 3 });
      tab.state.addMessage({ id: 'partial', role: 'assistant', assistantMessageId: 'early', content: 'Partial', timestamp: 4 });
      tab.state.addMessage({ id: 'steer', role: 'user', content: 'Steer', timestamp: 5 });
      const fork = (tab.renderer as any).forkCallback;
      await fork('partial');
      const background = tab.session.enqueueBackgroundWork(async () => {});
      await fork('done');
      await background;
      const resolving = fork('done');
      Object.assign(tab.executionCoordinator!, { blocksStreamingFork: true });
      await resolving;
      await fork('done');
      await tab.controllers.inputController!.sendMessage({ content: '/fork' });
      Object.assign(tab.executionCoordinator!, { blocksStreamingFork: false });
      expect(forkRequest).not.toHaveBeenCalled();
      await fork('done');
      expect(forkRequest).toHaveBeenCalledTimes(1);
      expect(forkRequest).toHaveBeenCalledWith(expect.objectContaining({
        messages: tab.state.messages.slice(0, 2), resumeAt: 'checkpoint', requireNewTab: true,
      }));
      expect(tab.state.isStreaming).toBe(true);
      expect(tab.state.messages).toHaveLength(5);
      await tab.controllers.inputController!.sendMessage({ content: '/fork' });
      expect(forkRequest).toHaveBeenCalledTimes(2);
      expect(forkRequest).toHaveBeenLastCalledWith(expect.objectContaining({
        messages: tab.state.messages.slice(0, 2), resumeAt: 'checkpoint', requireNewTab: true,
      }));
      const pending = fork('done');
      tab.conversationId = 'another-conversation';
      await pending;
      expect(forkRequest).toHaveBeenCalledTimes(2);
      tab.conversationId = conversation.id;
      jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(originalCapabilities);
      await fork('done');
      expect(forkRequest).toHaveBeenCalledTimes(2);
    } finally {
      jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(originalCapabilities);
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('forks a full session after a live reply without a native assistant ID', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({ disconnect: jest.fn(), observe: jest.fn(), unobserve: jest.fn() })) as unknown as typeof ResizeObserver;
    const originalCapabilities = ProviderRegistry.getCapabilities('claude');
    jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({ ...originalCapabilities, supportsFork: true, forkMode: 'full-session' });
    try {
      const conversation = createConversation();
      const plugin = createPlugin({ getConversationSync: jest.fn().mockReturnValue(conversation) });
      const forkRequest = jest.fn().mockResolvedValue(undefined);
      const tab = createTab({ plugin, containerEl: document.createElement('div') as any, conversation });
      initializeTabUI(tab, plugin);
      initializeTabControllers(tab, plugin, { addChild: jest.fn(), registerDomEvent: jest.fn(), registerEvent: jest.fn() } as any, forkRequest);
      tab.state.messages = [{ id: 'user', role: 'user', content: 'Hello', timestamp: 1 }, { id: 'local-answer', role: 'assistant', content: 'Hi', timestamp: 2 }];
      await (tab.renderer as any).forkCallback('local-answer');
      expect(forkRequest).toHaveBeenCalledWith(expect.objectContaining({ resumeAt: 'local-answer', sourceSessionId: 'native-session' }));
    } finally {
      jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(originalCapabilities);
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('synchronizes explicit mode changes through the coordinator', async () => {
    const plugin = createPlugin();
    const tab = createTab({
      plugin,
      containerEl: createMockEl() as any,
      conversation: createConversation(),
    });
    const coordinator = coordinatorInstances[0];

    await updatePlanModeUI(tab, plugin, 'plan', { syncExecution: true });

    expect(plugin.settings.permissionMode).toBe('plan');
    expect(coordinator.setMode).toHaveBeenCalledWith('plan');
  });

  it('gates slash session actions and invokes the existing plan and history paths', async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    globalThis.ResizeObserver = jest.fn().mockImplementation(() => ({ disconnect: jest.fn(), observe: jest.fn(), unobserve: jest.fn() })) as unknown as typeof ResizeObserver;
    HTMLElement.prototype.scrollIntoView = jest.fn();
    const originalCapabilities = ProviderRegistry.getCapabilities('claude');
    const getUIConfig = jest.mocked(ProviderRegistry.getChatUIConfig);
    const uiConfig = ProviderRegistry.getChatUIConfig('claude');
    const capabilities = jest.mocked(ProviderRegistry.getCapabilities);
    getUIConfig.mockReturnValue({
      ...uiConfig, applyPermissionMode: undefined,
      getPermissionModeOptions: () => [{ value: 'plan', label: 'Plan', isPlanMode: true }],
    });
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: document.createElement('div') });
    initializeTabUI(tab, plugin);
    initializeTabControllers(tab, plugin, { addChild: jest.fn(), registerDomEvent: jest.fn(), registerEvent: jest.fn() } as any);
    const openHistory = jest.spyOn(tab.controllers.inputController!, 'showResumeDropdown').mockImplementation(() => {});
    const dropdown = tab.ui.slashCommandDropdown!;
    const open = (value: string) => {
      tab.dom.inputEl.value = value;
      tab.dom.inputEl.selectionStart = value.length;
      dropdown.handleInputChange();
      return dropdown.isVisible();
    };
    const select = () => dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'Enter' }));
    try {
      capabilities.mockReturnValue({ ...originalCapabilities, supportsPlanMode: false, supportsNativeHistory: false });
      expect(open('/plan')).toBe(false);
      expect(open('/resume')).toBe(false);
      capabilities.mockReturnValue({ ...originalCapabilities, supportsPlanMode: true, supportsNativeHistory: true });
      tab.state.isSwitchingConversation = true;
      expect(open('/resume')).toBe(false);
      tab.state.isSwitchingConversation = false;
      tab.state.isStreaming = true;
      expect(open('/plan')).toBe(false);
      tab.state.isStreaming = false;
      expect(open('/plan')).toBe(true);
      expect(select()).toBe(true);
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));
      expect(plugin.settings.permissionMode).toBe('plan');
      expect(tab.dom.inputEl.value).toBe('');
      // A provider default can change while the tab retains its own mode.
      plugin.settings.permissionMode = 'normal';
      expect(open('/plan')).toBe(false);
      expect(open('/resume')).toBe(true);
      expect(select()).toBe(true);
      expect(openHistory).toHaveBeenCalledTimes(1);
      expect(tab.dom.inputEl.value).toBe('');
    } finally {
      capabilities.mockReturnValue(originalCapabilities);
      getUIConfig.mockReturnValue(uiConfig);
      await destroyTab(tab);
      globalThis.ResizeObserver = originalResizeObserver;
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('keeps plan mode as draft state when a blank tab has no execution conversation', async () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    const coordinator = coordinatorInstances[0];

    await updatePlanModeUI(tab, plugin, 'plan', { syncExecution: true });

    expect(plugin.settings.permissionMode).toBe('plan');
    expect(coordinator.setMode).not.toHaveBeenCalled();
  });

  it('reflects draft and streaming state in the send button', () => {
    const tab = createTab({ plugin: createPlugin(), containerEl: createMockEl() as any });

    updateSendButton(tab);
    expect(tab.dom.sendButtonEl.disabled).toBe(true);

    tab.dom.inputEl.value = 'send this';
    updateSendButton(tab);
    expect(tab.dom.sendButtonEl.disabled).toBe(false);
    expect(tab.dom.sendButtonEl.getAttribute('aria-label')).toBe('Send message');

    tab.dom.sendButtonEl.createSpan();
    (setIcon as jest.Mock).mockClear();
    tab.dom.inputEl.value = 'send this now';
    updateSendButton(tab);
    expect(setIcon).not.toHaveBeenCalled();

    tab.state.isStreaming = true;
    updateSendButton(tab);
    expect(tab.dom.sendButtonEl.disabled).toBe(false);
    expect(tab.dom.sendButtonEl.getAttribute('aria-label')).toBe('Queue message');
    expect(tab.dom.stopButtonEl.getAttribute('aria-label')).toBe('Stop');
  });

  it('switches the single action slot between Send and Stop while streaming', () => {
    const tab = createTab({ plugin: createPlugin(), containerEl: createMockEl() as any });
    tab.state.isStreaming = true;
    tab.dom.inputEl.value = '21';
    updateSendButton(tab);
    expect(setIcon).toHaveBeenLastCalledWith(tab.dom.sendButtonEl, 'arrow-up');
    expect(tab.dom.sendButtonEl.classList.contains('is-streaming')).toBe(false);
    expect(tab.dom.sendButtonEl.classList.contains('claudian-hidden')).toBe(false);
    expect(tab.dom.sendButtonEl.getAttribute('title')).toBeNull();
    expect(tab.dom.sendButtonEl.getAttribute('data-tooltip-position')).toBe('top');
    expect(tab.dom.stopButtonEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.inputContainerEl.querySelector('.claudian-follow-up-mode')).toBeNull();
    tab.dom.inputEl.value = '';
    updateSendButton(tab);
    expect(tab.dom.sendButtonEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.stopButtonEl.classList.contains('claudian-hidden')).toBe(false);
    expect(tab.dom.stopButtonEl.classList.contains('claudian-input-stop-button--primary')).toBe(true);
  });

  it('queues a draft and keeps Stop available when the draft is empty', () => {
    const sendMessage = jest.fn();
    const cancelStreaming = jest.fn();
    const tab = createTab({ plugin: createPlugin(), containerEl: createMockEl() as any });
    tab.controllers.inputController = { sendMessage, cancelStreaming } as any;
    tab.dom.inputEl.value = 'send this';

    wireTabInputEvents(tab, createPlugin());
    tab.dom.sendButtonEl.click();
    expect(sendMessage).toHaveBeenCalledTimes(1);

    tab.state.isStreaming = true;
    tab.dom.sendButtonEl.click();
    expect(sendMessage).toHaveBeenLastCalledWith({ deliveryMode: 'queue' });
    expect(cancelStreaming).not.toHaveBeenCalled();
    tab.dom.inputEl.value = '';
    updateSendButton(tab);
    expect(tab.dom.sendButtonEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.stopButtonEl.classList.contains('claudian-hidden')).toBe(false);
    tab.dom.stopButtonEl.click();
    expect(cancelStreaming).toHaveBeenCalledTimes(1);
  });

  it('stops from the composer keyboard shortcut with a draft intact', () => {
    const tab = createTab({ plugin: createPlugin(), containerEl: createMockEl() as any });
    const cancelStreaming = jest.fn(() => { tab.state.cancelRequested = true; });
    tab.controllers.inputController = { cancelStreaming, handleResumeKeydown: () => false } as any;
    tab.state.isStreaming = true;
    tab.dom.inputEl.value = 'Keep this draft';
    wireTabInputEvents(tab, createPlugin());
    updateSendButton(tab);

    expect(tab.dom.sendButtonEl.classList.contains('claudian-hidden')).toBe(false);
    expect(tab.dom.stopButtonEl.classList.contains('claudian-hidden')).toBe(true);
    tab.dom.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(cancelStreaming).toHaveBeenCalledWith({ withdrawUnansweredPrompt: true });
    expect(tab.dom.inputEl.value).toBe('Keep this draft');
    updateSendButton(tab);
    expect(tab.dom.sendButtonEl.classList.contains('claudian-hidden')).toBe(true);
    expect(tab.dom.stopButtonEl.classList.contains('claudian-hidden')).toBe(false);
    expect(tab.dom.stopButtonEl.disabled).toBe(true);
    expect(tab.dom.stopButtonEl.getAttribute('aria-label')).toBe('Stopping…');
  });

  it('uses the selected follow-up mode for both keyboard and mouse and steers with the chord', () => {
    jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({
      ...ProviderRegistry.getCapabilities('claude'), supportsTurnSteer: true,
    });
    const sendMessage = jest.fn();
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    tab.controllers.inputController = { sendMessage, canSteerFollowUp: () => true,
      handleResumeKeydown: () => false } as any;
    tab.state.isStreaming = true;
    tab.dom.inputEl.value = 'Keep the fix narrow';
    wireTabInputEvents(tab, plugin);
    tab.dom.sendButtonEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    menuInstances.at(-1)!.items.find(item => item.icon === 'corner-down-right')!.clickHandler!();
    tab.dom.sendButtonEl.click();
    expect(sendMessage).toHaveBeenLastCalledWith({ deliveryMode: 'steer' });
    tab.dom.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(sendMessage).toHaveBeenLastCalledWith({ deliveryMode: 'steer' });
    // With Enter sending, the chord steers; its shifted form belongs to the editor.
    tab.dom.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, metaKey: true }));
    expect(tab.state.followUpMode).toBe('steer');
    const count = sendMessage.mock.calls.length;
    expect(sendMessage).toHaveBeenCalledTimes(count);
    tab.dom.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
    expect(sendMessage).toHaveBeenLastCalledWith({ deliveryMode: 'steer' });
    const chordCount = sendMessage.mock.calls.length;
    tab.dom.inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, shiftKey: true, isComposing: true }));
    expect(sendMessage).toHaveBeenCalledTimes(chordCount);
  });

  it('keeps auto-follow enabled when transcript layout growth moves the bottom', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    const messagesEl = tab.dom.messagesEl as unknown as {
      clientHeight: number;
      dispatchEvent: (event: string | { type: string; target?: unknown; button?: number }) => void;
      scrollHeight: number;
      scrollTop: number;
    };
    Object.assign(messagesEl, { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });

    messagesEl.dispatchEvent('scroll');
    expect(tab.state.autoScrollEnabled).toBe(true);

    messagesEl.scrollHeight = 1100;
    messagesEl.dispatchEvent('scroll');
    expect(tab.state.autoScrollEnabled).toBe(true);
  });

  it.each([['a queued scroll event', 900], ['a small upward scroll', 890]])(
    'does not resume following after user intent when receiving %s', (_label, scrollTop) => {
      const plugin = createPlugin();
      const tab = createTab({ plugin, containerEl: createMockEl() as any });
      wireTabInputEvents(tab, plugin);
      const messages = tab.dom.messagesEl;
      Object.assign(messages, { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });
      messages.dispatchEvent({ type: 'wheel', target: messages, deltaY: -10 } as unknown as Event);
      messages.scrollTop = scrollTop;
      messages.dispatchEvent('scroll' as unknown as Event);
      expect(tab.state.autoScrollEnabled).toBe(false);

      messages.scrollTop = 800;
      messages.dispatchEvent('scroll' as unknown as Event);
      messages.scrollTop = 900;
      messages.dispatchEvent('scroll' as unknown as Event);
      expect(tab.state.autoScrollEnabled).toBe(true);
    },
  );

  it('resumes transcript following immediately when the user returns to the bottom', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    tab.state.autoScrollEnabled = false;
    Object.assign(tab.dom.messagesEl, { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });
    tab.dom.messagesEl.dispatchEvent('scroll' as unknown as Event);
    // Streaming can grow the content before a delayed re-enable callback runs.
    Object.assign(tab.dom.messagesEl, { scrollHeight: 1100 });
    expect(tab.state.autoScrollEnabled).toBe(true);
  });

  it('keeps transcript following enabled when the user scrolls inside streaming work', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    const history = { scrollHeight: 1000, clientHeight: 280 };
    const target = { closest: () => history };
    tab.dom.messagesEl.dispatchEvent({ type: 'wheel', target } as unknown as Event);
    expect(tab.state.autoScrollEnabled).toBe(true);
  });

  it('keeps transcript following independent when scrolling inside expanded thinking', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    const thinking = { scrollHeight: 1000, clientHeight: 400 };
    const target = { closest: (selector: string) => selector.includes('thinking-content') ? thinking : null };
    tab.dom.messagesEl.dispatchEvent({ type: 'wheel', target } as unknown as Event);
    expect(tab.state.autoScrollEnabled).toBe(true);
  });

  it.each([[0, -10], [600, 10]])('pauses outer following when a nested wheel chains at %s', (scrollTop, deltaY) => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    const region = { scrollHeight: 1000, clientHeight: 400, scrollTop };
    const target = { closest: () => region };
    tab.dom.messagesEl.dispatchEvent({ type: 'wheel', target, deltaY } as unknown as Event);
    expect(tab.state.autoScrollEnabled).toBe(false);
  });

  it('pauses auto-follow for wheel scrolling and middle-button autoscroll', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    const messagesEl = tab.dom.messagesEl as unknown as {
      dispatchEvent: (event: string | { type: string; target?: unknown; button?: number }) => void;
    };

    messagesEl.dispatchEvent({ type: 'wheel', target: messagesEl });
    expect(tab.state.autoScrollEnabled).toBe(false);

    tab.state.autoScrollEnabled = true;
    messagesEl.dispatchEvent({
      type: 'pointerdown',
      target: messagesEl,
      button: 1,
    });
    expect(tab.state.autoScrollEnabled).toBe(false);
  });

  it('pauses auto-follow when a held pointer drag scrolls the transcript', () => {
    const plugin = createPlugin();
    const tab = createTab({ plugin, containerEl: createMockEl() as any });
    wireTabInputEvents(tab, plugin);
    const messagesEl = tab.dom.messagesEl as unknown as {
      clientHeight: number;
      dispatchEvent: (event: string | { type: string; target?: unknown; button?: number }) => void;
      scrollHeight: number;
      scrollTop: number;
    };
    Object.assign(messagesEl, { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 });
    messagesEl.dispatchEvent({ type: 'pointerdown', target: messagesEl, button: 0 });

    messagesEl.scrollTop = 850;
    messagesEl.dispatchEvent('scroll');
    expect(tab.state.autoScrollEnabled).toBe(false);
  });
});


describe('blank-tab installation availability', () => {
  it('hides missing or broken providers and restores only their explicitly enabled options', () => {
    const getSnapshot = jest.fn();
    const enabled = [{ label: 'Explicit model', value: 'enabled-model' }];
    (ProviderRegistry.getChatUIConfig as jest.Mock).mockReturnValue({ getModelOptions: () => enabled });
    getSnapshot.mockReturnValue({ status: 'missing' });
    expect(getBlankTabModelOptions({}, { getSnapshot })).toEqual([]);
    getSnapshot.mockReturnValue({ status: 'broken' });
    expect(getBlankTabModelOptions({}, { getSnapshot })).toEqual([]);
    getSnapshot.mockReturnValue({ status: 'ready' });
    expect(getBlankTabModelOptions({}, { getSnapshot })).toHaveLength(1);
    getSnapshot.mockReturnValue(null);
    expect(getBlankTabModelOptions({}, { getSnapshot })).toHaveLength(1);
  });
});
