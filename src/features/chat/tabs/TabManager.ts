import { Notice } from 'obsidian';

import { PromptFamilies } from '@/core/types/PromptFamilies';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { StartupProfiler } from '../../../core/performance/StartupProfiler';
import { resolveCommandDiscoveryTimeoutMs } from '../../../core/providers/commands/catalogCommandDiscovery';
import type { ProviderCommandDiscoveryResult } from '../../../core/providers/commands/ProviderCommandDiscoveryResult';
import { normalizeProviderCommandDiscoveryItems } from '../../../core/providers/commands/ProviderCommandDiscoveryResult';
import { ProviderCommandDiscoveryStore } from '../../../core/providers/commands/ProviderCommandDiscoveryStore';
import type { ProviderCommandEntry } from '../../../core/providers/commands/ProviderCommandEntry';
import { getRuntimeEnvironmentVariables } from '../../../core/providers/providerEnvironment';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderId,
} from '../../../core/providers/types';
import type { Conversation, SlashCommand } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { chooseForkTarget } from '../../../shared/modals/ForkTargetModal';
import { throwIfAborted, toAbortError } from '../../../utils/abort';
import { cancelScheduledAnimationFrame, scheduleAnimationFrame } from '../../../utils/animationFrame';
import { revealWorkspaceLeaf } from '../../../utils/obsidianCompat';
import { getVaultPath } from '../../../utils/path';
import { canEditAtCheckpoint, editPoint, PromptVersions } from '../PromptVersions';
import { unmountWelcomeContent } from '../rendering/WelcomeRenderer';
import { dispatchComposerInputEvent } from '../ui/ComposerInputEvents';
import { ConversationNavigationQueue } from './ConversationNavigationQueue';
import { isUnchangedEditDraft } from './PromptEdit';
import { getTabProviderId } from './providerResolution';
import { ProvisionalTabCleanupCoordinator } from './ProvisionalTabCleanupCoordinator';
import {
  activateTab,
  attachBackgroundTurnPresentations,
  createTab,
  deactivateTab,
  destroyTab,
  detachTabPresentation,
  type ForkContext,
  getRuntimeMessageProjection,
  getTabTitle,
  initializeTabRuntimeControllers,
  initializeTabUI,
  onProviderAvailabilityChanged,
  refreshTabWorkspaceServices,
  wireTabInputEvents,
} from './Tab';
import { activateTabContent } from './TabActivationCoordinator';
import { resolveTabCloseFollowUp } from './TabCloseCoordinator';
import { createConversationRuntime } from './TabRuntimeFactory';
import { TabSwitchCoordinator } from './TabSwitchCoordinator';
import {
  generateTabId,
  type TabBarItem,
  type TabData,
  type TabId,
  type TabManagerCallbacks,
  type TabManagerInterface,
  type TabManagerViewHost,
} from './types';

function isTabManagerViewHost(value: unknown): value is TabManagerViewHost {
  return !!value
    && typeof value === 'object'
    && 'getTabManager' in (value as Record<string, unknown>);
}

const RECENTLY_CLOSED_TAB_LIMIT = 10;

type ClosedTab = { conversationId: string };

type CreateTabOptions = {
  activate?: boolean;
  draftModel?: string;
  lifecycleState?: Extract<TabData['lifecycleState'], 'provisional' | 'cold'>;
};

type OpenConversationOptions = {
  preferNewTab?: boolean;
  activate?: boolean;
  provisional?: boolean;
  revealPendingResult?: boolean;
};

type ProviderRuntimeCommandCacheEntry = {
  result: ProviderCommandDiscoveryResult<SlashCommand>;
  key: string;
};

type ProviderWarmupContext = {
  coordinatorState: 'absent' | 'idle' | 'active' | 'stale';
  conversation: Conversation | null;
  externalContextPaths: string[];
  hasResumableNativeSeed: boolean;
  plugin: ChatFeatureHost['providerHost'];
  tab: {
    conversationId: string | null;
    draftModel: string | null;
    lifecycleState: TabData['lifecycleState'];
    providerId: ProviderId;
  };
  warmupMode: 'none' | 'commands' | 'execution';
};

type ProviderCommandContext = ProviderWarmupContext & {
  cacheKey: string;
  commandContextRevision: number;
  providerGeneration: number;
  resourceGeneration: number;
};

type ProviderCommandWarmupEntry = {
  abortController: AbortController;
  key: string;
  promise: Promise<ProviderCommandDiscoveryResult<SlashCommand>>;
};

type SdkCommandDiscovery = {
  result: ProviderCommandDiscoveryResult<SlashCommand>;
  commandSnapshot?: readonly SlashCommand[];
};

/**
 * TabManager coordinates multiple chat tabs.
 */
export class TabManager implements TabManagerInterface {
  private plugin: ChatFeatureHost;
  private containerEl: HTMLElement;
  private view: TabManagerViewHost;

  private tabs: Map<TabId, TabData> = new Map();
  private activeTabId: TabId | null = null;
  private closedTabs: ClosedTab[] = [];
  private callbacks: TabManagerCallbacks;
  private providerRuntimeCommandWarmups = new Map<TabId, ProviderCommandWarmupEntry>();
  private providerRuntimeCommandCache = new Map<TabId, ProviderRuntimeCommandCacheEntry>();
  private providerCommandDiscoveryStores = new Map<
    TabId,
    ProviderCommandDiscoveryStore<ProviderCommandEntry>
  >();
  private readonly catalogSubscriptions = new Map<TabId, { catalog: object; unsubscribe: () => void }>();
  private providerResourceGenerations = new Map<ProviderId, number>();
  private tabCommandContextRevisions = new Map<TabId, number>();
  private tabActivationRevisions = new Map<TabId, number>();

  private readonly tabSwitchCoordinator: TabSwitchCoordinator;
  private readonly conversationNavigationQueue = new ConversationNavigationQueue();
  private readonly provisionalCleanupCoordinator = new ProvisionalTabCleanupCoordinator();
  private profiledFirstHydration = false;
  private destroyed = false;
  private readonly presentationOwnerId = generateTabId();

  constructor(
    plugin: ChatFeatureHost,
    containerEl: HTMLElement,
    view: TabManagerViewHost,
    callbacks?: TabManagerCallbacks,
  );
  constructor(
    plugin: ChatFeatureHost,
    legacyArg: unknown,
    containerEl: HTMLElement,
    view: TabManagerViewHost,
    callbacks?: TabManagerCallbacks,
  );
  constructor(
    plugin: ChatFeatureHost,
    arg2: unknown,
    arg3: HTMLElement | TabManagerViewHost,
    arg4?: TabManagerViewHost | TabManagerCallbacks,
    arg5: TabManagerCallbacks = {},
  ) {
    this.plugin = plugin;
    this.tabSwitchCoordinator = new TabSwitchCoordinator(tabId => this.activeTabId === tabId);

    if (isTabManagerViewHost(arg3)) {
      this.containerEl = arg2 as HTMLElement;
      this.view = arg3;
      this.callbacks = (arg4 as TabManagerCallbacks | undefined) ?? {};
      return;
    }

    this.containerEl = arg3;
    this.view = arg4 as TabManagerViewHost;
    this.callbacks = arg5;
  }

  // ============================================
  // Tab Lifecycle
  // ============================================

  /**
   * Creates a new tab.
   * @param conversationId Optional conversation to load into the tab.
   * @param tabId Optional caller-provided runtime tab ID.
   * @param options Controls whether the new tab becomes active immediately.
   * @returns The created runtime tab.
   */
  async createTab(
    conversationId?: string | null,
    tabId?: TabId,
    options: CreateTabOptions = {},
  ): Promise<TabData | null> {
    const { activate = true, draftModel, lifecycleState = 'cold' } = options;

    let conversation = conversationId ? this.plugin.getCachedConversation(conversationId) : undefined;
    const registry = this.plugin.conversationRuntimes;
    let runtime = tabId ? registry?.getByRuntimeId(tabId) : null;
    if (runtime?.lifecycleState === 'closing' && conversationId) runtime = null;
    if (registry && !runtime) {
      if (conversationId) runtime = await registry.getOrCreate(conversationId, async () => {
        conversation ??= await this.plugin.getConversationById(conversationId) ?? undefined;
        if (!conversation) throw new Error('Conversation no longer exists.');
        return createConversationRuntime({ plugin: this.plugin, conversation, tabId, draftModel, lifecycleState });
      });
      else {
        runtime = createConversationRuntime({ plugin: this.plugin, tabId, draftModel, lifecycleState });
        registry.register(runtime);
      }
    }
    if (runtime && registry) {
      registry.claimPresentation(runtime);
      let ready = false;
      try {
        if (this.destroyed) return null;
        const storage = this.plugin.storage?.composerDrafts;
        if (storage) {
          await Promise.all([
            runtime.initializeComposerDraft(storage, () => { new Notice(t('chat.errors.draftPersistence')); }),
            runtime.initializeFollowUps(storage, () => { new Notice(t('chat.followUp.persistenceFailed')); }),
          ]);
          if (this.destroyed) return null;
        }
        if (runtime.conversationId && !conversation) {
          conversation = this.plugin.getCachedConversation(runtime.conversationId) ?? undefined;
        }
        if (conversation) {
          const id = conversation.id;
          await runtime.retryIncompleteHistory(conversation, () => this.plugin.getConversationById(id));
          if (this.destroyed) return null;
        }
        ready = true;
      } finally {
        if (!ready) registry.trackDetached(runtime);
      }
    }
    if (this.destroyed) return null;
    const attachment = runtime && registry ? registry.attach(runtime.id, this.presentationOwnerId) : null;
    if (attachment?.kind === 'existing') {
      const owner = runtime?.presentation?.viewHost;
      if (owner?.leaf) await revealWorkspaceLeaf(this.plugin.app.workspace, owner.leaf);
      await owner?.getTabManager?.()?.switchToTab(runtime!.id);
      return attachment.handle.ownerId === this.presentationOwnerId ? this.tabs.get(runtime!.id) ?? null : null;
    }

    let createdTab: TabData | null = null;
    try {
      const tab: TabData = createdTab = createTab({
        plugin: this.plugin,
        ...(runtime ? { runtime } : {}),
        containerEl: this.containerEl,
        conversation: conversation ?? undefined,
        tabId,
        ...(typeof draftModel === 'string' ? { draftModel } : {}),
        lifecycleState,
        isActive: () => this.activeTabId === tab.id,
        getActivationRevision: () => this.tabActivationRevisions.get(tab.id) ?? 0,
        getWelcomeHomeOptions: () => this.view.getWelcomeHomeOptions?.() ?? {
          getConversations: () => new PromptVersions(this.plugin.getConversationList()).history(),
        },
        onStreamingChanged: (isStreaming) => {
          this.callbacks.onTabStreamingChanged?.(tab.id, isStreaming);
          if (!isStreaming) tab.executionCoordinator?.notifyMayCool();
        },
        onWorkChanged: () => {
          this.callbacks.onTabWorkChanged?.(tab.id);
        },
        onRewindingChanged: (isRewinding) => {
          this.callbacks.onTabRewindingChanged?.(tab.id, isRewinding);
          if (!isRewinding) tab.executionCoordinator?.notifyMayCool();
        },
        onTitleChanged: (title) => {
          this.callbacks.onTabTitleChanged?.(tab.id, title);
        },
        onAttentionChanged: (attention) => {
          this.callbacks.onTabAttentionChanged?.(tab.id, attention);
          if (attention?.kind !== 'action-required') {
            tab.executionCoordinator?.notifyMayCool();
          }
        },
        captureReviewableSettlement: (outcome, target) => {
          if (runtime) return runtime.captureReviewableSettlement(outcome, target);
          const shouldReport = this.isTabAlive(tab) && this.activeTabId !== tab.id;
          const activationRevision = this.tabActivationRevisions.get(tab.id) ?? 0;
          return () => {
            if (
              shouldReport
              && this.isTabAlive(tab)
              && (this.tabActivationRevisions.get(tab.id) ?? 0) === activationRevision
            ) {
              tab.state.markReviewRequired(outcome, target);
            }
          };
        },
        onConversationIdChanged: (conversationId) => {
          this.bumpTabCommandContextRevision(tab.id);
          // Sync tab.conversationId when conversation is lazily created
          tab.conversationId = conversationId;
          this.callbacks.onTabConversationChanged?.(tab.id, conversationId);
        },
      });

      if (attachment?.kind === 'attached') tab.dom.eventCleanups.push(() => registry.detach(attachment.handle));
      this.tabCommandContextRevisions.set(tab.id, 0);
      this.tabActivationRevisions.set(tab.id, 0);
      this.ensureProviderCommandDiscoveryStore(tab.id);

      // Initialize UI components with provider catalog
      initializeTabUI(tab, this.plugin, {
        getProviderCatalogConfig: () => this.getProviderCatalogConfig(tab),
        onCommandContextChanged: () => {
          this.bumpTabCommandContextRevision(tab.id);
        },
        onProviderChanged: async (providerId) => {
          this.bumpTabCommandContextRevision(tab.id);
          await this.ensureTabWorkspaceServices(tab, providerId, 'provider-selection');
          this.callbacks.onTabProviderChanged?.(tab.id, providerId);
        },
      });

      initializeTabRuntimeControllers(
        tab,
        this.plugin,
        this.view,
        (forkContext) => this.handleForkRequest(forkContext),
        (conversationId) => this.openConversation(conversationId),
        () => this.getProviderCatalogConfig(tab),
      );

      let projectionWork: Promise<void> | undefined;
      if (runtime && runtime.hydrationState === 'ready') {
        const presentation = runtime.presentation;
        projectionWork = runtime.enqueueBackgroundWork(async () => {
          if (!presentation || runtime.presentation !== presentation) return;
          const active = runtime.state.response.messageId;
          const messages = getRuntimeMessageProjection(tab);
          presentation.dom.welcomeEl = presentation.renderer?.renderMessages(messages, () => runtime.controllers.conversationController?.getGreeting() ?? '') ?? null;
          runtime.controllers.conversationController?.updateWelcomeVisibility();
          let responseEl = active
            ? presentation.renderer?.revealMessage(active)
              ?.querySelector<HTMLElement>('.claudian-message-content') ?? null
            : null;
          if (!responseEl && active) {
            const message = messages.find(message => message.id === active);
            if (message) responseEl = presentation.renderer?.addMessage(message) ?? null;
          }
          await runtime.controllers.streamController?.attachPresentation(responseEl);
          if (runtime.presentation === presentation) await attachBackgroundTurnPresentations(tab);
        }) ?? undefined;
        const context = runtime.context.snapshot;
        tab.ui.fileContextManager?.resetForLoadedConversation(runtime.state.messages.length > 0);
        tab.ui.fileContextManager?.setCurrentNote(context.currentNote ?? null);
        if (runtime.retainedFileContext) tab.ui.fileContextManager?.restoreSessionContext(runtime.retainedFileContext, context.currentNote);
        tab.ui.externalContextSelector?.setExternalContexts([...context.externalContextPaths]);
        tab.ui.mcpServerSelector?.setEnabledServers([...context.enabledMcpServers]);
        tab.ui.imageContextManager?.setImages([...runtime.retainedImages]);
        tab.ui.statusPanel?.updateTodos(runtime.state.currentTodos);
        runtime.controllers.inputController?.attachInteractionPresentation();
      }

      // Wire input event handlers
      wireTabInputEvents(tab, this.plugin);
      if (runtime) tab.dom.inputEl.dispatchEvent(new Event('input', { bubbles: true }));

      this.tabs.set(tab.id, tab);
      this.callbacks.onTabCreated?.(tab);
      await projectionWork;
      if (this.destroyed || !this.tabs.has(tab.id)) return null;

      if (activate || !this.activeTabId) {
        await this.switchToTab(tab.id);
      }
      const pendingPlan = runtime?.state.pendingNewSessionPlan;
      if (pendingPlan && runtime?.presentation && !runtime.state.isStreaming) {
        runtime.state.pendingNewSessionPlan = null;
        try {
          if (!await this.view.handleNewSessionPlan?.(pendingPlan)) runtime.state.pendingNewSessionPlan = pendingPlan;
        } catch (error) {
          runtime.state.pendingNewSessionPlan = pendingPlan;
          throw error;
        }
      }

      return tab;
    } catch (error) {
      if (createdTab) {
        await detachTabPresentation(createdTab);
        if (this.tabs.get(createdTab.id) === createdTab) this.tabs.delete(createdTab.id);
        if (this.activeTabId === createdTab.id) this.activeTabId = null;
      }
      if (attachment?.kind === 'attached') registry?.detach(attachment.handle);
      throw error;
    }
  }

  /**
   * Switches to a different tab.
   * @param tabId The tab to switch to.
   */
  async switchToTab(tabId: TabId): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return;
    }
    await this.tabSwitchCoordinator.request(tabId, async requestedTabId => {
      const requestedTab = this.tabs.get(requestedTabId);
      if (!requestedTab) return;
      const previousTabId = this.activeTabId;

      // Deactivate current tab
      if (previousTabId && previousTabId !== requestedTabId) {
        const currentTab = this.tabs.get(previousTabId);
        if (currentTab) {
          deactivateTab(currentTab);
        }
      }

      // Activate new tab
      this.activeTabId = requestedTabId;
      this.tabActivationRevisions.set(
        requestedTabId,
        (this.tabActivationRevisions.get(requestedTabId) ?? 0) + 1,
      );
      activateTab(requestedTab);
      if (!requestedTab.state.attention?.target) requestedTab.state.acknowledgeReview();
      this.callbacks.onActiveTabChanged?.(previousTabId, requestedTabId);

      const activationResult = await activateTabContent({
        tab: requestedTab,
        ensureWorkspaceServices: () => this.ensureTabWorkspaceServices(
          requestedTab,
          requestedTab.providerId,
          'tab-activation',
        ),
        isTabAlive: () => this.isTabAlive(requestedTab),
        renderHydrationState: (error) => this.renderTabHydrationState(requestedTab, error),
        waitForPaint: () => this.waitForTabPaint(requestedTab),
        startHydrationProfile: () => {
          const span = this.profiledFirstHydration
            ? null
            : StartupProfiler.start('active-hydration');
          this.profiledFirstHydration = true;
          return span ? { finish: () => StartupProfiler.finish(span) } : null;
        },
      });
      if (activationResult.status !== 'activated') return;
      if (requestedTab.session.ensureNativeHistoryCurrent) {
        await requestedTab.session.ensureNativeHistoryCurrent(this.plugin);
      }
      requestedTab.renderer?.refreshPromptActions?.(requestedTab.state.messages);
      this.callbacks.onTabSwitched?.(previousTabId, requestedTabId);
    });
  }

  getTabSwitchRequestRevision(): number {
    return this.tabSwitchCoordinator.getRequestRevision();
  }

  async waitForTabSwitchIdle(): Promise<void> {
    await this.tabSwitchCoordinator.waitForIdle();
  }

  /**
   * Closes a tab.
   * @param tabId The tab to close.
   * @param force If true, close even if streaming.
   * @returns True if the tab was closed.
   */
  async closeTab(tabId: TabId, force = false): Promise<boolean> {
    return this.closeTabInternal(tabId, { force });
  }

  /** Remembers explicit closes from the command palette. */
  async closeActiveTab(): Promise<boolean> {
    const tabId = this.activeTabId;
    return tabId ? this.closeTabInternal(tabId, { remember: true }) : false;
  }

  private async closeTabInternal(
    tabId: TabId,
    { force = false, remember = false }: { force?: boolean; remember?: boolean },
  ): Promise<boolean> {
    const tab = this.tabs.get(tabId);
    if (!tab) {
      return false;
    }

    // Rewind is a provider/local-state transaction and cannot be interrupted by teardown.
    if (tab.state.isRewinding) {
      return false;
    }

    // Don't close if streaming unless forced
    if (!this.plugin.conversationRuntimes && tab.state.isStreaming && !force) {
      return false;
    }

    // If this is the last tab and it's already empty (no conversation),
    // don't close it - it's already a blank draft container.
    if (this.tabs.size === 1 && !tab.conversationId && tab.state.messages.length === 0) {
      return false;
    }

    const closedConversationId = remember && (tab.lifecycleState === 'cold' || tab.lifecycleState === 'warm')
      ? tab.conversationId
      : null;

    // Prevent in-flight hydration from mutating this tab while close awaits persistence.
    if (!this.plugin.conversationRuntimes) tab.lifecycleState = 'closing';
    this.providerCommandDiscoveryStores.get(tabId)?.invalidate();
    this.cancelProviderRuntimeCommandWarmup(tabId);

    // Save conversation before closing. Cleanup remains mandatory if save fails.
    let saveError: unknown;
    let didSaveFail = false;
    try {
      await tab.controllers.conversationController?.save();
      if (!this.plugin.conversationRuntimes && !tab.conversationId) await tab.session.discardComposerDraft();
    } catch (error) {
      tab.state.hasPendingConversationSave = true;
      didSaveFail = true;
      saveError = error;
    }

    // Capture tab order BEFORE deletion for fallback calculation
    const tabIdsBefore = Array.from(this.tabs.keys());

    // Destroy tab resources (async for proper cleanup)
    const registry = this.plugin.conversationRuntimes;
    if (registry) await detachTabPresentation(tab);
    else await destroyTab(tab);
    this.providerRuntimeCommandCache.delete(tabId);
    this.catalogSubscriptions.get(tabId)?.unsubscribe();
    this.catalogSubscriptions.delete(tabId);
    this.providerCommandDiscoveryStores.delete(tabId);
    this.tabCommandContextRevisions.delete(tabId);
    this.tabActivationRevisions.delete(tabId);
    const removed = this.tabs.delete(tabId);
    if (removed && closedConversationId && !this.destroyed) {
      this.closedTabs = [
        { conversationId: closedConversationId },
        ...this.closedTabs.filter(closed => closed.conversationId !== closedConversationId),
      ].slice(0, RECENTLY_CLOSED_TAB_LIMIT);
    }
    const wasActiveTab = this.activeTabId === tabId;
    if (wasActiveTab) {
      this.activeTabId = null;
    }
    // Retirement refreshes every view. Remove the detached tab before publishing it.
    // Layout teardown and ongoing turns retain their drafts.
    if (registry && removed && !didSaveFail && !tab.session.conversationId
      && !tab.session.hasWork && !registry.getAttachment(tabId)) {
      try {
        tab.session.lifecycleState = 'closing';
        try { await tab.session.discardComposerDraft(); } finally { await registry.retire(tab.session); }
      } catch (error) {
        didSaveFail = true;
        saveError = error;
      }
    }
    this.callbacks.onTabClosed?.(tabId);

    const closeFollowUp = resolveTabCloseFollowUp({
      activeTabId: wasActiveTab ? tabId : this.activeTabId,
      closedTabId: tabId,
      tabIdsBeforeClose: tabIdsBefore,
      remainingTabIds: new Set(this.tabs.keys()),
    });
    if (closeFollowUp.kind === 'switch') {
      await this.switchToTab(closeFollowUp.tabId);
    } else if (closeFollowUp.kind === 'create') {
      await this.createTab();
    }

    if (didSaveFail) {
      throw saveError;
    }
    return true;
  }

  canReopenClosedTab(): boolean {
    return !this.destroyed && !!this.getReopenableTab();
  }

  async reopenClosedTab(): Promise<void> {
    if (this.destroyed || this.provisionalCleanupCoordinator.isRunning()) return;
    await this.conversationNavigationQueue.enqueue(async () => {
      if (this.destroyed || this.provisionalCleanupCoordinator.isRunning()) return;
      const closed = this.getReopenableTab();
      if (!closed) return;

      const { conversationId } = closed;
      // The normal navigation path reattaches a retained runtime and keeps the current draft.
      await this.openConversationImmediately(conversationId, true, true, false);
      if (this.getAllTabs().some(tab => tab.conversationId === conversationId)
        || this.plugin.findConversationAcrossViews(conversationId)) {
        this.closedTabs = this.closedTabs.filter(candidate => candidate !== closed);
      }
    });
  }

  private getReopenableTab(): ClosedTab | undefined {
    return this.closedTabs.find(({ conversationId }) => {
      const conversation = this.plugin.getConversationSync(conversationId);
      return conversation && !conversation.isArchived;
    });
  }

  private isTabAlive(tab: TabData): boolean {
    return tab.lifecycleState !== 'closing' && this.tabs.get(tab.id) === tab;
  }

  private waitForTabPaint(tab: TabData): Promise<void> {
    const ownerDocument = tab.dom.contentEl.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    // Hidden documents can suspend animation frames until they become visible again.
    if (!ownerWindow || ownerDocument.hidden) return Promise.resolve();

    return new Promise(resolve => {
      ownerDocument.addEventListener('visibilitychange', onVisibilityChange);
      const frame = scheduleAnimationFrame(finish, ownerWindow);

      function finish(): void {
        ownerDocument.removeEventListener('visibilitychange', onVisibilityChange);
        resolve();
      }

      function onVisibilityChange(): void {
        if (!ownerDocument.hidden) return;
        cancelScheduledAnimationFrame(frame);
        finish();
      }
    });
  }

  private renderTabHydrationState(tab: TabData, error?: unknown): void {
    const messagesEl = tab.dom.messagesEl;
    unmountWelcomeContent(messagesEl);
    messagesEl.empty();

    const statusEl = messagesEl.createDiv({ cls: 'claudian-tab-hydration' });
    if (!error) {
      statusEl.createDiv({
        cls: 'claudian-tab-hydration-loading',
        text: t('chat.status.loadingConversation'),
      });
      return;
    }

    statusEl.createDiv({
      cls: 'claudian-tab-hydration-error',
      text: error instanceof Error ? error.message : t('chat.status.loadFailed'),
    });
    const retryButton = statusEl.createEl('button', {
      cls: 'mod-cta claudian-tab-hydration-retry',
      text: t('chat.status.retry'),
    });
    retryButton.addEventListener('click', () => {
      if (!this.isTabAlive(tab)) return;
      void this.switchToTab(tab.id);
    });
  }

  // ============================================
  // Tab Queries
  // ============================================

  /** Gets the currently active tab. */
  getActiveTab(): TabData | null {
    return this.activeTabId ? this.tabs.get(this.activeTabId) ?? null : null;
  }

  /** Gets the active tab ID. */
  getActiveTabId(): TabId | null {
    return this.activeTabId;
  }

  /** Gets a tab by ID. */
  getTab(tabId: TabId): TabData | null {
    return this.tabs.get(tabId) ?? null;
  }

  /** Gets all tabs. */
  getAllTabs(): TabData[] {
    return Array.from(this.tabs.values());
  }

  /** Reconciles blank drafts after provider/model availability changes. */
  reconcileProviderAvailability(): void {
    for (const tab of this.tabs.values()) {
      if (onProviderAvailabilityChanged(tab, this.plugin)) {
        this.callbacks.onTabProviderChanged?.(tab.id, tab.providerId);
      }
    }
  }

  /** Gets the number of tabs. */
  getTabCount(): number {
    return this.tabs.size;
  }

  /** Checks if more tabs can be created. */
  canCreateTab(): boolean {
    return true;
  }

  /** Removes replaceable dual-mode previews while retaining cold and warm work. */
  async discardProvisionalTabs(): Promise<void> {
    if (this.destroyed) return;
    await this.provisionalCleanupCoordinator.run(
      () => this.discardProvisionalTabsProtected(),
    );
  }

  private async discardProvisionalTabsProtected(): Promise<void> {
    await this.invalidateAndDrainConversationNavigation();
    const hasRetainedTab = Array.from(this.tabs.values()).some(
      tab => tab.lifecycleState !== 'provisional' && tab.lifecycleState !== 'closing',
    );
    if (!hasRetainedTab) {
      const activeTab = this.getActiveTab();
      if (activeTab?.lifecycleState === 'provisional') {
        activeTab.lifecycleState = 'cold';
      }
    }

    const provisionalTabIds = Array.from(this.tabs.values())
      .filter(tab => tab.lifecycleState === 'provisional')
      .map(tab => tab.id);
    for (const tabId of provisionalTabIds) {
      await this.closeTab(tabId);
    }
  }

  // ============================================
  // Tab Bar Data
  // ============================================

  /** Gets data for rendering the tab bar. */
  getTabBarItems(): TabBarItem[] {
    const items: TabBarItem[] = [];
    let index = 1;

    for (const tab of this.tabs.values()) {
      items.push({
        id: tab.id,
        index: index++,
        title: getTabTitle(tab, this.plugin),
        providerId: getTabProviderId(tab, this.plugin),
        isActive: tab.id === this.activeTabId,
        isWorking: this.isTabWorking(tab.id),
        needsAttention: tab.state.needsAttention,
        attention: tab.state.attention,
        canClose: !tab.state.isRewinding && (this.tabs.size > 1 || !this.isTabWorking(tab.id)),
      });
    }

    return items;
  }

  /** True while a tab has foreground or queued background work in progress. */
  private isTabWorking(tabId: TabId): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    return tab.state.isStreaming
      || tab.session.activeTurn !== null
      || tab.session.hasBackgroundWork;
  }

  // ============================================
  // Conversation Management
  // ============================================

  /**
   * Opens a conversation in a new tab or existing tab.
   * @param conversationId The conversation to open.
   * @param options Controls tab creation behavior (backward-compatible with boolean).
   */
  async openConversation(
    conversationId: string,
    options: boolean | OpenConversationOptions = false,
  ): Promise<void> {
    const preferNewTab = typeof options === 'boolean'
      ? options
      : options.preferNewTab ?? false;
    const activate = typeof options === 'boolean'
      ? true
      : options.activate ?? true;
    const provisional = typeof options === 'boolean'
      ? false
      : options.provisional ?? false;
    const revealPendingResult = activate && typeof options !== 'boolean' && options.revealPendingResult === true;

    await this.enqueueConversationNavigation(
      conversationId,
      preferNewTab,
      activate,
      provisional,
      revealPendingResult,
    );
  }

  private async enqueueConversationNavigation(
    conversationId: string,
    preferNewTab: boolean,
    activate: boolean,
    provisional: boolean,
    revealPendingResult: boolean,
  ): Promise<void> {
    if (this.destroyed || this.provisionalCleanupCoordinator.isRunning()) return;
    await this.conversationNavigationQueue.enqueue(async () => {
      if (this.destroyed || this.provisionalCleanupCoordinator.isRunning()) return;
      const source = this.getActiveTab();
      const replace = activate && !preferNewTab && !provisional && source?.conversationId
        && source.conversationId !== conversationId && new PromptFamilies(this.plugin.getConversationList())
          .members(source.conversationId).some(item => item.id === conversationId);
      const other = replace && this.plugin.findConversationAcrossViews(conversationId);
      if (other && other.view !== this.view) {
        new Notice(t('chat.branching.otherPane'));
        return;
      }
      if (replace && (source?.ui.promptEdit || source?.state.isRewinding)) {
        new Notice(t(source.ui.promptEdit ? 'chat.branching.finishEdit' : 'chat.branching.busy'));
        return;
      }
      await this.openConversationImmediately(
          conversationId,
          preferNewTab,
          activate,
          provisional,
        );
      if (replace && source && this.isTabAlive(source) && this.getActiveTab()?.conversationId === conversationId
        && this.getActiveTab()?.hydrationState === 'ready' && !source.ui.promptEdit) {
        await this.closeTab(source.id);
      }
      if (!revealPendingResult || this.destroyed) return;
      if (this.getActiveTab()?.conversationId === conversationId) {
        await this.revealPendingResult(conversationId);
      } else {
        const destination = this.plugin.findConversationAcrossViews(conversationId);
        await destination?.view.getTabManager()?.revealPendingResult?.(conversationId);
      }
    });
  }

  async revealPendingResult(conversationId: string): Promise<void> {
    await this.waitForTabSwitchIdle();
    const tab = this.getActiveTab();
    if (this.destroyed || tab?.conversationId !== conversationId || tab.hydrationState !== 'ready') return;
    const review = tab.state.attention;
    const target = review?.kind === 'review' ? review.target : undefined;
    if (!target) return;

    const messageId = tab.state.messages.find(message => message.id === target.messageId)?.id
      ?? (target.nativeMessageId
        ? tab.state.messages.find(message => message.role === 'assistant'
          && message.assistantMessageId === target.nativeMessageId)?.id
        : undefined)
      ?? target.messageId;
    const message = tab.renderer?.revealMessage(messageId);
    const { messagesEl } = tab.dom;
    if (!message || !messagesEl.contains(message)) return;

    tab.state.autoScrollEnabled = false;
    tab.state.navigationScrollIntent = 'away';
    const top = messagesEl.scrollTop + message.getBoundingClientRect().top - messagesEl.getBoundingClientRect().top;
    messagesEl.scrollTo({ top: Math.max(0, top - 10), behavior: 'instant' });
    message.tabIndex = -1;
    message.focus({ preventScroll: true });
    if (tab.state.attention === review) tab.state.acknowledgeReview();
  }

  private async invalidateAndDrainConversationNavigation(): Promise<void> {
    await this.conversationNavigationQueue.invalidateAndDrain();
  }

  private async openConversationImmediately(
    conversationId: string,
    preferNewTab: boolean,
    activate: boolean,
    provisional: boolean,
  ): Promise<void> {

    // Check if conversation is already open in this view's tabs
    for (const tab of this.tabs.values()) {
      if (tab.conversationId === conversationId) {
        await this.switchToTab(tab.id);
        return;
      }
    }

    // Check if conversation is open in another view (split workspace scenario)
    // Compare view references directly (more robust than leaf comparison)
    const crossViewResult = this.plugin.findConversationAcrossViews(conversationId);
    const isSameView = crossViewResult?.view === this.view;
    if (crossViewResult && !isSameView) {
      // Focus the other view and switch to its tab instead of opening duplicate
      await revealWorkspaceLeaf(this.plugin.app.workspace, crossViewResult.view.leaf);
      await crossViewResult.view.getTabManager()?.switchToTab(crossViewResult.tabId);
      return;
    }

    if (this.plugin.conversationRuntimes) {
      await this.createTab(conversationId, undefined, { activate, lifecycleState: provisional ? 'provisional' : 'cold' });
      return;
    }

    // Open in current tab or new tab
    if (preferNewTab) {
      if (provisional) {
        const previewTab = Array.from(this.tabs.values())
          .find(tab => tab.lifecycleState === 'provisional');
        if (previewTab) {
          await previewTab.controllers.conversationController?.switchTo(conversationId);
          if (this.isTabAlive(previewTab)) {
            previewTab.lifecycleState = 'provisional';
            if (activate) {
              await this.switchToTab(previewTab.id);
            }
          }
          return;
        }
      }
      await this.createTab(conversationId, undefined, {
        activate,
        lifecycleState: provisional ? 'provisional' : 'cold',
      });
    } else {
      // Open in current tab
      // Note: Don't set tab.conversationId here - the onConversationIdChanged callback
      // will sync it after successful switch. Setting it before switchTo() would cause
      // incorrect tab metadata if switchTo() returns early (streaming/switching/creating).
      const activeTab = this.getActiveTab();
      if (activeTab) {
        await activeTab.controllers.conversationController?.switchTo(conversationId);
        if (this.isTabAlive(activeTab)) {
          activeTab.lifecycleState = 'cold';
        }
      }
    }
  }

  /**
   * Creates a new conversation in the active tab.
   */
  async createNewConversation(options: { force?: boolean } = {}): Promise<void> {
    await this.conversationNavigationQueue.enqueue(async () => {
      if (this.destroyed || this.provisionalCleanupCoordinator.isRunning()) return;

      const activeTab = this.getActiveTab();
      if (!activeTab) return;
      if (this.plugin.conversationRuntimes) {
        await this.createTab();
        return;
      }

      const conversationController = activeTab.controllers.conversationController;
      if (options.force) {
        await conversationController?.createNew({ force: true });
      } else {
        await conversationController?.createNew();
      }
      if (!this.isTabAlive(activeTab)) return;

      // Sync tab.conversationId with the newly created conversation
      activeTab.conversationId = activeTab.state.currentConversationId;
      this.callbacks.onTabConversationChanged?.(activeTab.id, activeTab.conversationId);
    });
  }

  invalidateProviderCommandCaches(providerIds?: ProviderId | ProviderId[]): void {
    for (const tab of this.filterTabsByProvider(providerIds, (tab) => getTabProviderId(tab, this.plugin))) {
      this.bumpTabCommandContextRevision(tab.id);
    }
  }

  invalidateProviderResources(
    providerIds: ProviderId | ProviderId[],
    generation: number,
  ): void {
    const ids = Array.isArray(providerIds) ? providerIds : [providerIds];
    for (const providerId of ids) {
      this.providerResourceGenerations.set(
        providerId,
        Math.max(this.getProviderResourceGeneration(providerId), generation),
      );
      ProviderWorkspaceRegistry.getCommandCatalog(providerId)?.setCommandSnapshot([]);
    }

    const filter = new Set(ids);
    for (const tab of this.tabs.values()) {
      const providerId = getTabProviderId(tab, this.plugin);
      if (!filter.has(providerId)) continue;
      this.bumpTabCommandContextRevision(tab.id);
    }
  }

  primeProviderExecution(providerIds?: ProviderId | ProviderId[]): void {
    for (const tab of this.filterTabsByProvider(providerIds, tab => tab.providerId)) {
      this.maybePrimeProviderExecution(tab);
    }
  }

  private *filterTabsByProvider(
    providerIds: ProviderId | ProviderId[] | undefined,
    resolve: (tab: TabData) => ProviderId,
  ): Iterable<TabData> {
    const filter = providerIds
      ? new Set(Array.isArray(providerIds) ? providerIds : [providerIds])
      : null;

    for (const tab of this.tabs.values()) {
      if (filter && !filter.has(resolve(tab))) {
        continue;
      }
      yield tab;
    }
  }

  // ============================================
  // Fork
  // ============================================

  private async handleForkRequest(context: ForkContext): Promise<boolean> {
    const sourceTab = context.sourceTabId
      ? this.getTab(context.sourceTabId)
      : this.getActiveTab();
    if (!sourceTab) return false;
    const sourceConversationId = context.sourceConversationId !== undefined
      ? context.sourceConversationId
      : sourceTab.conversationId;
    const isSourceCurrent = (): boolean => this.isTabAlive(sourceTab)
      && sourceTab.conversationId === sourceConversationId
      && this.isForkSourceSnapshotCurrent(context, sourceTab);
    if (!isSourceCurrent()) return false;

    if (context.edit) {
      const editor = sourceTab.ui.promptEdit;
      const child = await this.forkToNewTab(context, sourceTab);
      if (!child) return false;
      const started = child === this.getActiveTab() && child.hydrationState === 'ready'
        && !!child.controllers.inputController;
      const accepted = started && await this.sendForkPrompt(child, context.edit.displayContent ?? context.edit.request.text, context.edit);
      if (accepted) {
        // Detach the old presentation only after delivery. Its runtime retains the original draft.
        if (this.isTabAlive(sourceTab) && this.getActiveTab() !== sourceTab
          && sourceTab.conversationId === sourceConversationId && sourceTab.ui.promptEdit === editor) {
          editor?.dispose();
          await this.closeTab(sourceTab.id).catch(() => new Notice(t('chat.errors.recoverBranch')));
        }
        return true;
      }
      if (this.isTabAlive(sourceTab) && sourceTab.conversationId === sourceConversationId) {
        if (this.getActiveTab() === child) await this.switchToTab(sourceTab.id);
        new Notice(t('chat.branching.editFailed'));
        if (editor && sourceTab.ui.promptEdit === editor && this.getActiveTab() !== child) {
          await this.discardUnsentEdit(child, started ? context.edit : { ...context.edit, displayContent: '' }, sourceConversationId);
        }
      }
      return accepted;
    }

    if (context.sideQuestion !== undefined) {
      const permission = sourceTab.session.permissionSelections.get(sourceTab.providerId);
      const prePlanPermission = sourceTab.state.prePlanPermissionMode;
      const tab = await this.forkToNewTab(context, sourceTab);
      if (!tab) return false;
      if (permission) {
        tab.session.permissionSelections.set(tab.providerId, permission);
        tab.state.prePlanPermissionMode = prePlanPermission;
        tab.ui.permissionToggle?.updateDisplay();
      }
      if (context.sideQuestion) void this.sendForkPrompt(tab, context.sideQuestion);
      return true;
    }

    const shouldForkToNewTab = context.requireNewTab || this.callbacks.shouldForkToNewTab?.() === true;
    const target = shouldForkToNewTab
      ? 'new-tab'
      : await chooseForkTarget(this.plugin.app);
    if (!target || !isSourceCurrent()) return false;

    if (target === 'new-tab') {
      const tab = await this.forkToNewTab(context, sourceTab);
      if (!tab) return false;
      if (!shouldForkToNewTab) {
        new Notice(t('chat.fork.notice'));
      }
    } else {
      const success = await this.forkInCurrentTab(context, sourceTab);
      if (!success) {
        new Notice(t('chat.fork.failed', { error: t('chat.fork.errorNoActiveTab') }));
        return false;
      }
      new Notice(t('chat.fork.noticeCurrentTab'));
    }
    return true;
  }

  /** Only discard the untouched staging conversation while its source editor still owns the retry. */
  private async discardUnsentEdit(child: TabData, edit: NonNullable<ForkContext['edit']>, sourceId: string | null) {
    const id = child.conversationId;
    if (!id || id === sourceId || !this.isTabAlive(child) || !isUnchangedEditDraft(child, edit)) return;
    const row = this.plugin.getConversationList().find(item => item.id === id);
    if (!row?.pendingEdit || row.origin?.sourceConversationId !== sourceId || row.origin?.editTurn !== edit.turn) return;
    await this.plugin.deleteConversation(id);
  }

  private sendForkPrompt(tab: TabData, question: string, edit?: ForkContext['edit']): Promise<boolean> {
    const composer = tab.session.composer;
    const controller = tab.controllers.inputController;
    if (!controller) return Promise.resolve(false);
    composer.value = question;
    dispatchComposerInputEvent(composer);
    // A child tab can exist before the provider accepts its first turn.
    return new Promise(resolve => {
      let settled = false;
      const onDelivery = (accepted: boolean) => {
        if (settled) return;
        settled = true;
        resolve(accepted);
        if (composer.value !== question) return;
        if (!accepted && edit && !tab.ui.quotedMessages?.length && !tab.ui.imageContextManager?.hasImages()) {
          tab.ui.imageContextManager?.setImages(edit.request.images ?? []);
          tab.ui.fileContextManager?.restoreAttachedVaultFiles(edit.request.contextFiles ?? []);
        }
        if (accepted) {
          composer.value = '';
          dispatchComposerInputEvent(composer);
        }
      };
      void controller.sendMessage({
        content: question,
        ...(edit ? { turnRequestOverride: edit.request, images: edit.request.images ?? [] } : {}),
        literalContent: true,
        onDelivery,
      }).catch((error: unknown) => {
        onDelivery(false);
        new Notice(t('chat.fork.failed', { error: error instanceof Error ? error.message : String(error) }));
      });
    });
  }

  async forkToNewTab(
    context: ForkContext,
    sourceTab: TabData | null = this.getActiveTab(),
  ): Promise<TabData | null> {
    const sourceCoordinator = sourceTab?.executionCoordinator ?? null;
    const conversationId = await this.createForkConversation(
      context,
      sourceCoordinator,
      context.sourceConversationId ?? sourceTab?.conversationId ?? null,
    );
    if (sourceTab && !this.isForkSourceCurrent(context, sourceTab)) {
      await this.plugin.deleteConversation(conversationId).catch(() => {});
      return null;
    }
    try {
      const tab = await this.createTab(conversationId);
      if (!tab) await this.plugin.deleteConversation(conversationId).catch(() => {});
      return tab;
    } catch (error) {
      await this.plugin.deleteConversation(conversationId).catch(() => {});
      throw error;
    }
  }

  async forkInCurrentTab(
    context: ForkContext,
    sourceTab: TabData | null = this.getActiveTab(),
  ): Promise<boolean> {
    const controller = sourceTab?.controllers.conversationController;
    if (!sourceTab || !controller || context.requireNewTab || sourceTab.state.isStreaming) return false;
    if (!this.isForkSourceCurrent(context, sourceTab)) return false;

    const conversationId = await this.createForkConversation(
      context,
      sourceTab.executionCoordinator,
      context.sourceConversationId ?? sourceTab.conversationId ?? null,
    );
    try {
      if (sourceTab.state.isStreaming || !this.isForkSourceCurrent(context, sourceTab)) {
        await this.plugin.deleteConversation(conversationId).catch(() => {});
        return false;
      }
      await controller.switchTo(conversationId);
      if (!this.isTabAlive(sourceTab) || sourceTab.conversationId !== conversationId) {
        await this.plugin.deleteConversation(conversationId).catch(() => {});
        return false;
      }
    } catch (error) {
      await this.plugin.deleteConversation(conversationId).catch(() => {});
      throw error;
    }
    return true;
  }

  private isForkSourceCurrent(context: ForkContext, sourceTab: TabData): boolean {
    const conversationId = context.sourceConversationId !== undefined
      ? context.sourceConversationId
      : sourceTab.conversationId;
    return this.isTabAlive(sourceTab)
      && sourceTab.conversationId === conversationId
      && this.isForkSourceSnapshotCurrent(context, sourceTab);
  }

  private isForkSourceSnapshotCurrent(context: ForkContext, sourceTab: TabData): boolean {
    const providerId = context.providerId ?? sourceTab.providerId;
    const capabilities = ProviderRegistry.getCapabilities(providerId, context.sourceProviderState);
    if (context.edit) {
      const point = editPoint(sourceTab.state.messages, context.edit.messageId,
        canEditAtCheckpoint(capabilities));
      return sourceTab === this.getActiveTab() && !sourceTab.session.hasWork && !sourceTab.state.isSwitchingConversation
        && point?.turn === context.edit.turn && point.checkpoint === context.resumeAt;
    }
    if (capabilities.forkMode === 'checkpoint' && capabilities.supportsForkDuringTurn === false) {
      const target = context.messages.at(-1);
      return !sourceTab.state.isStreaming && !sourceTab.state.isRewinding && !sourceTab.session.activeTurn
        && !sourceTab.session.hasBackgroundWork && sourceTab.executionCoordinator?.state !== 'active'
        && !!target && sourceTab.state.messages.some(message => message.id === target.id
          && message.role === 'assistant' && !message.isInterrupt && message.assistantMessageId === context.resumeAt);
    }
    if (capabilities.forkMode !== 'full-session') {
      if (context.requireNewTab) {
        const last = context.messages.at(-1);
        return !sourceTab.state.isRewinding && !!last && sourceTab.state.messages.some(message =>
          message.id === last.id && message.assistantMessageId === context.resumeAt);
      }
      return context.sideQuestion === undefined || (!sourceTab.state.isRewinding
        && sourceTab.state.messages.some(message => message.assistantMessageId === context.resumeAt));
    }
    if (sourceTab.state.isStreaming || sourceTab.state.isRewinding
      || sourceTab.session.activeTurn || sourceTab.session.hasBackgroundWork
      || sourceTab.executionCoordinator?.state === 'active') return false;
    const latestMessage = sourceTab.state.messages.at(-1);
    return latestMessage?.role === 'assistant' && !latestMessage.isInterrupt
      && (latestMessage.assistantMessageId ?? latestMessage.id) === context.resumeAt;
  }

  private async createForkConversation(
    context: ForkContext,
    sourceCoordinator: TabData['executionCoordinator'],
    sourceConversationId: string | null,
  ): Promise<string> {
    const sourceConversation = sourceConversationId
      ? this.plugin.getConversationSync(sourceConversationId)
      : null;
    const sourceTab = context.sourceTabId ? this.getTab(context.sourceTabId) : this.getActiveTab();
    const providerId = context.providerId ?? sourceTab?.providerId;
    const model = context.sourceSelectedModel ?? sourceConversation?.selectedModel;
    const selectedReasoning = (providerId && model
      ? sourceTab?.session.reasoningSelections?.get(`${providerId}:${model}`)
      : undefined) ?? sourceConversation?.selectedReasoning;
    const selectedPermissionMode = (providerId
      ? sourceTab?.session.permissionSelections?.get(providerId)
      : undefined) ?? sourceConversation?.selectedPermissionMode;
    const selectedServiceTier = (providerId
      ? sourceTab?.session.serviceTierSelections?.get(providerId)
      : undefined) ?? sourceConversation?.selectedServiceTier;
    const conversation = await this.plugin.createConversation({
      providerId: context.providerId,
      ...(sourceConversationId
        ? { origin: { kind: 'fork' as const, sourceConversationId, ...(context.edit && { editTurn: context.edit.turn }) } }
        : {}),
      ...(context.sourceSelectedModel ? { selectedModel: context.sourceSelectedModel } : {}),
      ...(selectedReasoning !== undefined ? { selectedReasoning } : {}),
      ...(selectedPermissionMode !== undefined ? { selectedPermissionMode } : {}),
      ...(selectedServiceTier !== undefined ? { selectedServiceTier } : {}),
      ...(context.currentNote ? { currentNote: context.currentNote } : {}),
    });

    const title = context.sourceTitle && !context.edit
      ? this.buildForkTitle(context.sourceTitle, context.forkAtUserMessage)
      : context.sourceTitle;

    try {
      if (context.fresh) {
        if (title) await this.plugin.updateConversation(conversation.id, { title });
        return conversation.id;
      }
      const forkProviderState = await this.buildForkProviderState(context);
      await this.plugin.updateConversation(conversation.id, {
        messages: context.messages,
        providerState: forkProviderState,
        ...(title && { title }),
        ...(context.currentNote && { currentNote: context.currentNote }),
      });
      const providerId = context.providerId ?? this.getActiveTab()?.providerId;
      const isFullSession = providerId && ProviderRegistry.getCapabilities(providerId, context.sourceProviderState).forkMode === 'full-session';
      await sourceCoordinator?.copyInputsForFork(conversation.id, isFullSession ? undefined : context.resumeAt);
    } catch (error) {
      await this.plugin.deleteConversation(conversation.id).catch(() => {});
      throw error;
    }

    return conversation.id;
  }

  private async buildForkProviderState(context: ForkContext & { fresh?: false }): Promise<Record<string, unknown> | undefined> {
    const providerId = context.providerId ?? this.getActiveTab()?.providerId;
    if (!providerId) throw new Error('Cannot fork without an active provider.');
    const vaultPath = getVaultPath(this.plugin.app);
    return ProviderRegistry
      .getConversationHistoryService(providerId)
      .buildForkProviderState(
        context.sourceSessionId,
        context.resumeAt,
        context.sourceProviderState,
        vaultPath,
        {
          environment: {
            ...process.env,
            ...getRuntimeEnvironmentVariables(this.plugin.settings, providerId),
          },
          hostPlatform: process.platform,
          settings: this.plugin.settings,
          vaultPath,
        },
      );
  }

  private buildForkTitle(sourceTitle: string, forkAtUserMessage?: number): string {
    const MAX_TITLE_LENGTH = 50;
    const forkSuffix = forkAtUserMessage ? ` (#${forkAtUserMessage})` : '';
    const forkPrefix = 'Fork: ';
    const maxSourceLength = MAX_TITLE_LENGTH - forkPrefix.length - forkSuffix.length;
    const truncatedSource = sourceTitle.length > maxSourceLength
      ? sourceTitle.slice(0, maxSourceLength - 1) + '…'
      : sourceTitle;
    let title = forkPrefix + truncatedSource + forkSuffix;

    const existingTitles = new Set(this.plugin.getConversationList().map(c => c.title));
    if (existingTitles.has(title)) {
      let n = 2;
      while (existingTitles.has(`${title} ${n}`)) n++;
      title = `${title} ${n}`;
    }

    return title;
  }

  // ============================================
  // SDK Commands (Shared)
  // ============================================

  /**
   * Gets provider-scoped SDK supported commands for a tab.
   * @returns Array of SDK commands, or empty array if no service is ready.
   */
  async getSdkCommands(tabId?: TabId): Promise<SlashCommand[]> {
    const { result } = await this.getSdkCommandDiscovery(tabId);
    return result.status === 'ready' ? [...result.items] : [];
  }

  async getProviderCommandDiscovery(
    tabId?: TabId,
    signal?: AbortSignal,
  ): Promise<ProviderCommandDiscoveryResult<ProviderCommandEntry>> {
    throwIfAborted(signal, 'Provider command discovery aborted');
    const targetTab = (tabId ? this.tabs.get(tabId) : this.getActiveTab()) ?? null;
    if (!targetTab) return { status: 'empty' };

    const providerId = getTabProviderId(targetTab, this.plugin);
    const discovery = await this.getSdkCommandDiscovery(targetTab.id, signal);
    throwIfAborted(signal, 'Provider command discovery aborted');
    const { result } = discovery;
    if (result.status === 'error' || result.status === 'requires-session') {
      return result;
    }

    const catalog = ProviderWorkspaceRegistry.getCommandCatalog(providerId);
    if (!catalog) return { status: 'empty' };
    const entries = await catalog.listDropdownEntries({
      includeBuiltIns: true,
      ...(signal ? { signal } : {}),
      allowCachedCommandSnapshot: discovery.commandSnapshot !== undefined,
      ...(discovery.commandSnapshot !== undefined
        ? { commandSnapshot: discovery.commandSnapshot }
        : {}),
    });
    return normalizeProviderCommandDiscoveryItems(entries);
  }

  private async getSdkCommandDiscovery(
    tabId?: TabId,
    signal?: AbortSignal,
  ): Promise<SdkCommandDiscovery> {
    throwIfAborted(signal, 'Provider command discovery aborted');
    const targetTab = (tabId ? this.tabs.get(tabId) : this.getActiveTab()) ?? null;
    if (!targetTab) {
      return { result: { status: 'empty' } };
    }

    const providerId = getTabProviderId(targetTab, this.plugin);
    if (!ProviderWorkspaceRegistry.getIfInitialized(providerId, this.plugin.providerHost)) {
      await ProviderWorkspaceRegistry.ensureInitialized(this.plugin.providerHost, providerId, 'command-picker');
      throwIfAborted(signal, 'Provider command discovery aborted');
    }

    const staticCapabilities = ProviderRegistry.getCapabilities(providerId);
    if (!staticCapabilities.supportsProviderCommands) {
      return { result: { status: 'empty' } };
    }

    const catalog = ProviderWorkspaceRegistry.getCommandCatalog(providerId);
    const commandLoader = ProviderWorkspaceRegistry.getCommandLoader(providerId);
    const context = await this.buildProviderWarmupContext(targetTab, providerId);
    throwIfAborted(signal, 'Provider command discovery aborted');
    const commandContext = this.buildProviderCommandContext(targetTab, providerId, context);
    if (
      targetTab.conversationId === null
      && commandLoader
      && targetTab.id !== this.activeTabId
    ) {
      return { result: { status: 'empty' }, commandSnapshot: [] };
    }
    let result: ProviderCommandDiscoveryResult<SlashCommand> = { status: 'empty' };
    let hasCommandSnapshot = false;

    if (commandLoader) {
      hasCommandSnapshot = true;
      result = await this.ensureProviderCommandRuntime(targetTab, providerId, context, signal);
    }

    if (
      catalog
      && targetTab.id === this.activeTabId
      && this.isCommandContextCurrent(targetTab, providerId, commandContext)
      && (result.status === 'ready' || result.status === 'empty')
    ) {
      catalog.setCommandSnapshot(result.status === 'ready' ? [...result.items] : []);
    }
    return {
      result,
      ...(hasCommandSnapshot && (result.status === 'ready' || result.status === 'empty')
        ? { commandSnapshot: result.status === 'ready' ? result.items : [] }
        : {}),
    };
  }

  private async ensureProviderCommandRuntime(
    tab: TabData,
    providerId: ProviderId,
    warmupContext?: ProviderWarmupContext,
    signal?: AbortSignal,
  ): Promise<ProviderCommandDiscoveryResult<SlashCommand>> {
    throwIfAborted(signal, 'Provider command discovery aborted');
    if (!this.isProviderCommandLoaderAvailable(providerId)) {
      return { status: 'empty' };
    }

    const resolvedWarmupContext = warmupContext
      ?? await this.buildProviderWarmupContext(tab, providerId);
    const context = this.buildProviderCommandContext(
      tab,
      providerId,
      resolvedWarmupContext,
    );
    const cached = this.providerRuntimeCommandCache.get(tab.id);
    if (cached && cached.key === context.cacheKey) {
      return cached.result.status === 'ready'
        ? { status: 'ready', items: cached.result.items.map(command => ({ ...command })) as [SlashCommand, ...SlashCommand[]] }
        : cached.result;
    }

    const existing = this.providerRuntimeCommandWarmups.get(tab.id);
    if (existing?.key === context.cacheKey) {
      return await this.awaitProviderCommandWarmup(existing, signal);
    }
    this.cancelProviderRuntimeCommandWarmup(tab.id);

    const abortController = new AbortController();
    const warmup = this.warmProviderCommandRuntime(
      tab,
      providerId,
      context,
      abortController.signal,
    ).finally(() => {
      if (this.providerRuntimeCommandWarmups.get(tab.id)?.promise === warmup) {
        this.providerRuntimeCommandWarmups.delete(tab.id);
      }
    });
    const entry: ProviderCommandWarmupEntry = {
      abortController,
      key: context.cacheKey,
      promise: warmup,
    };
    this.providerRuntimeCommandWarmups.set(tab.id, entry);
    return await this.awaitProviderCommandWarmup(entry, signal);
  }

  private maybePrimeProviderExecution(tab: TabData): void {
    if (tab.state.isSwitchingConversation) return;
    void this.prewarmProviderTab(tab).catch(() => {});
  }

  private async ensureTabWorkspaceServices(
    tab: TabData,
    providerId: ProviderId,
    reason: string,
  ): Promise<boolean> {
    if (!ProviderWorkspaceRegistry.getIfInitialized(providerId, this.plugin.providerHost)) {
      await ProviderWorkspaceRegistry.ensureInitialized(
        this.plugin.providerHost,
        providerId,
        reason,
      );
    }
    if (!this.isTabAlive(tab)) {
      return false;
    }
    refreshTabWorkspaceServices(tab, this.plugin);
    return true;
  }

  private isProviderCommandLoaderAvailable(providerId: ProviderId): boolean {
    const loader = ProviderWorkspaceRegistry.getCommandLoader(
      providerId,
    );
    if (!loader) return false;
    return loader.isAvailable(this.plugin.settings);
  }

  private async prewarmProviderTab(tab: TabData): Promise<void> {
    const providerId = tab.providerId;
    if (tab.id !== this.activeTabId) {
      return;
    }
    const context = await this.buildProviderWarmupContext(tab, providerId);

    switch (context.warmupMode) {
      case 'commands':
        await this.getSdkCommands(tab.id);
        return;
      case 'execution':
        return;
      default:
        return;
    }
  }

  private async buildProviderWarmupContext(
    tab: TabData,
    providerId: ProviderId,
  ): Promise<ProviderWarmupContext> {
    const conversation = tab.conversationId
      ? await this.plugin.getConversationById(tab.conversationId)
      : null;
    const hasConversationContext = (conversation?.messages.length ?? 0) > 0;
    const externalContextPaths = tab.ui.externalContextSelector?.getExternalContexts()
      ?? (hasConversationContext
        ? conversation?.externalContextPaths ?? []
        : this.plugin.settings.persistentExternalContextPaths ?? []);
    const baseContext: Omit<ProviderWarmupContext, 'warmupMode'> = {
      coordinatorState: tab.executionCoordinator?.state === 'disposed'
        ? 'absent'
        : tab.executionCoordinator?.state ?? 'absent',
      conversation,
      externalContextPaths,
      hasResumableNativeSeed: Boolean(
        conversation?.sessionId
        || conversation?.resumeAtMessageId
        || conversation?.providerState,
      ),
      plugin: this.plugin.providerHost,
      tab: {
        conversationId: tab.conversationId,
        draftModel: tab.draftModel,
        lifecycleState: tab.lifecycleState,
        providerId,
      },
    };
    const warmupMode = this.resolveProviderTabWarmupMode(baseContext);

    return {
      ...baseContext,
      warmupMode,
    };
  }

  private resolveProviderTabWarmupMode(
    context: Omit<ProviderWarmupContext, 'warmupMode'>,
  ): ProviderWarmupContext['warmupMode'] {
    const policy = ProviderWorkspaceRegistry.getTabWarmupPolicy(
      context.tab.providerId,
    );
    return policy?.resolveMode(context) ?? 'none';
  }

  private getProviderResourceGeneration(providerId: ProviderId): number {
    return this.providerResourceGenerations.get(providerId)
      ?? this.plugin.getAgentSkillResourceGeneration?.()
      ?? 0;
  }

  private bumpTabCommandContextRevision(tabId: TabId): void {
    this.advanceTabCommandContextRevision(tabId);
    this.providerCommandDiscoveryStores.get(tabId)?.invalidate();
  }

  private advanceTabCommandContextRevision(tabId: TabId): void {
    this.tabCommandContextRevisions.set(
      tabId,
      (this.tabCommandContextRevisions.get(tabId) ?? 0) + 1,
    );
    this.cancelProviderRuntimeCommandWarmup(tabId);
    this.providerRuntimeCommandCache.delete(tabId);
  }

  private cancelProviderRuntimeCommandWarmup(tabId: TabId): void {
    const warmup = this.providerRuntimeCommandWarmups.get(tabId);
    if (!warmup) {
      return;
    }
    warmup.abortController.abort();
    this.providerRuntimeCommandWarmups.delete(tabId);
  }

  private async awaitProviderCommandWarmup(
    warmup: ProviderCommandWarmupEntry,
    signal?: AbortSignal,
  ): Promise<ProviderCommandDiscoveryResult<SlashCommand>> {
    if (!signal) {
      return await warmup.promise;
    }
    if (signal.aborted) {
      warmup.abortController.abort();
      throwIfAborted(signal, 'Provider command discovery aborted');
    }

    let onAbort: (() => void) | null = null;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        warmup.abortController.abort();
        reject(toAbortError(signal, 'Provider command discovery aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([warmup.promise, aborted]);
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private isCommandContextCurrent(
    tab: TabData,
    providerId: ProviderId,
    context: ProviderCommandContext,
  ): boolean {
    return this.isTabAlive(tab)
      && getTabProviderId(tab, this.plugin) === providerId
      && (this.tabCommandContextRevisions.get(tab.id) ?? 0) === context.commandContextRevision
      && this.plugin.providerHost.executionLifecycleRegistry.getProviderGeneration(providerId)
        === context.providerGeneration
      && this.getProviderResourceGeneration(providerId) === context.resourceGeneration;
  }

  private buildProviderCommandContext(
    tab: TabData,
    providerId: ProviderId,
    warmupContext: ProviderWarmupContext,
  ): ProviderCommandContext {
    const loader = ProviderWorkspaceRegistry.getCommandLoader(
      providerId,
    );
    const fingerprint = loader?.getCacheFingerprint(this.plugin.settings) ?? 'catalog';
    const commandContextRevision = this.tabCommandContextRevisions.get(tab.id) ?? 0;
    const providerGeneration = this.plugin.providerHost.executionLifecycleRegistry
      .getProviderGeneration(providerId);
    const resourceGeneration = this.getProviderResourceGeneration(providerId);
    const allowIsolatedMetadataCreation = warmupContext.warmupMode === 'commands'
      && tab.id === this.activeTabId;

    return {
      ...warmupContext,
      cacheKey: [
        providerId,
        commandContextRevision,
        providerGeneration,
        resourceGeneration,
        fingerprint,
        allowIsolatedMetadataCreation ? 1 : 0,
      ].join('|'),
      commandContextRevision,
      providerGeneration,
      resourceGeneration,
    };
  }

  private async warmProviderCommandRuntime(
    tab: TabData,
    providerId: ProviderId,
    context: ProviderCommandContext,
    signal: AbortSignal,
  ): Promise<ProviderCommandDiscoveryResult<SlashCommand>> {
    const loader = ProviderWorkspaceRegistry.getCommandLoader(
      providerId,
    );
    if (!loader) {
      return { status: 'empty' };
    }
    const result = await loader.loadCommands({
      allowIsolatedMetadataCreation: context.warmupMode === 'commands'
        && tab.id === this.activeTabId,
      conversation: context.conversation,
      externalContextPaths: context.externalContextPaths,
      plugin: this.plugin.providerHost,
      signal,
    });

    if (
      this.isCommandContextCurrent(tab, providerId, context)
      && (result.status === 'ready' || result.status === 'empty')
    ) {
      this.providerRuntimeCommandCache.set(tab.id, {
        key: context.cacheKey,
        result: result.status === 'ready'
          ? { status: 'ready', items: result.items.map(command => ({ ...command })) as [SlashCommand, ...SlashCommand[]] }
          : result,
      });
    } else if (this.isCommandContextCurrent(tab, providerId, context)) {
      this.providerRuntimeCommandCache.delete(tab.id);
    }
    return result;
  }

  // ============================================
  // Provider Command Catalog
  // ============================================

  private ensureProviderCommandDiscoveryStore(
    tabId: TabId,
  ): ProviderCommandDiscoveryStore<ProviderCommandEntry> {
    const existing = this.providerCommandDiscoveryStores.get(tabId);
    if (existing) {
      return existing;
    }

    const discovery = new ProviderCommandDiscoveryStore(
      signal => this.getProviderCommandDiscovery(tabId, signal),
      {
        onBeforeRetry: () => {
          const tab = this.tabs.get(tabId);
          if (tab) {
            ProviderWorkspaceRegistry.getCommandLoader(getTabProviderId(tab, this.plugin))?.invalidate?.();
          }
          this.advanceTabCommandContextRevision(tabId);
        },
        resolveTimeoutMs: () => {
          const tab = this.tabs.get(tabId);
          if (!tab) return undefined;
          const providerId = getTabProviderId(tab, this.plugin);
          const catalog = ProviderWorkspaceRegistry.getCommandCatalog(providerId);
          return catalog
            ? resolveCommandDiscoveryTimeoutMs(catalog.getDropdownConfig())
            : undefined;
        },
      },
    );
    this.providerCommandDiscoveryStores.set(tabId, discovery);
    return discovery;
  }

  private getProviderCatalogConfig(tab: TabData) {
    const providerId = getTabProviderId(tab, this.plugin);
    const catalog = ProviderWorkspaceRegistry.getCommandCatalog(providerId);
    if (!catalog) return null;

    const config = catalog.getDropdownConfig();
    const discovery = this.ensureProviderCommandDiscoveryStore(tab.id);
    const previous = this.catalogSubscriptions.get(tab.id);
    if (previous?.catalog !== catalog) {
      previous?.unsubscribe();
      this.catalogSubscriptions.delete(tab.id);
      if (config.liveUpdates && catalog.subscribe) {
        const unsubscribe = catalog.subscribe(() => {
          void (async () => {
            const isCurrent = () => !this.destroyed
              && getTabProviderId(tab, this.plugin) === providerId
              && this.catalogSubscriptions.get(tab.id)?.catalog === catalog;
            if (!isCurrent()) return;
            this.providerRuntimeCommandCache.delete(tab.id);
            // A hidden tab reloads the latest catalog when its menu next opens.
            if (this.activeTabId !== tab.id) {
              discovery.invalidate();
              return;
            }
            if (discovery.getSnapshot().status === 'loading') await discovery.load();
            if (!isCurrent()) return;
            const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
            if (!isCurrent() || this.activeTabId !== tab.id) return;
            discovery.publish(normalizeProviderCommandDiscoveryItems(entries));
          })().catch(() => undefined);
        });
        this.catalogSubscriptions.set(tab.id, { catalog, unsubscribe });
      }
    }
    return { config, discovery };
  }

  // ============================================
  // Cleanup
  // ============================================

  /** Destroys all tabs and cleans up resources. */
  async destroy(): Promise<void> {
    this.destroyed = true;
    await this.invalidateAndDrainConversationNavigation();
    let provisionalCleanupError: unknown;
    let didProvisionalCleanupFail = false;
    try {
      await this.provisionalCleanupCoordinator.waitForIdle();
    } catch (error) {
      didProvisionalCleanupFail = true;
      provisionalCleanupError = error;
    }
    for (const discovery of this.providerCommandDiscoveryStores.values()) {
      discovery.invalidate();
    }
    for (const subscription of this.catalogSubscriptions.values()) subscription.unsubscribe();
    this.catalogSubscriptions.clear();
    for (const warmup of this.providerRuntimeCommandWarmups.values()) {
      warmup.abortController.abort();
    }

    // Each tab drains background work and persists its final state during teardown.
    await Promise.all(Array.from(this.tabs.values()).map(async tab => {
      if (this.plugin.conversationRuntimes) await detachTabPresentation(tab);
      else await destroyTab(tab);
    }));

    this.tabs.clear();
    this.closedTabs = [];
    this.providerRuntimeCommandWarmups.clear();
    this.providerRuntimeCommandCache.clear();
    this.providerCommandDiscoveryStores.clear();
    this.tabCommandContextRevisions.clear();
    this.tabActivationRevisions.clear();
    this.activeTabId = null;

    if (didProvisionalCleanupFail) {
      throw provisionalCleanupError;
    }
  }
}
