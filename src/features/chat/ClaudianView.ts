import type { EventRef, TFile, WorkspaceLeaf } from 'obsidian';
import { ItemView, Notice, Scope, setIcon } from 'obsidian';
import { h } from 'preact';

import { PromptFamilies } from '@/core/types/PromptFamilies';
import type { ChatFeatureHost, FeatureTabManagerHost } from '@/features/chat/ChatFeatureHost';
import { PromptVersions } from '@/features/chat/PromptVersions';

import { StartupProfiler } from '../../core/performance/StartupProfiler';
import { getHiddenProviderCommandSet } from '../../core/providers/commands/hiddenCommands';
import {
  findProviderModelOption,
  getProviderSettingsSnapshotWithModel,
  resolveConversationModel,
} from '../../core/providers/conversationModel';
import { getEnabledProviderForModel } from '../../core/providers/modelRouting';
import { encodeProviderModelSelectionId, resolveProviderCustomContextLimit } from '../../core/providers/modelSelection';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../core/providers/ProviderSettingsCoordinator';
import { type AppTabManagerState, DEFAULT_CHAT_PROVIDER_ID, type ProviderId } from '../../core/providers/types';
import {
  type ConversationMeta,
  OH_MY_CLAUDIAN_ROOT_CLASS,
  VIEW_TYPE_CLAUDIAN,
} from '../../core/types';
import { t } from '../../i18n/i18n';
import { createPreactRoot, type PreactRoot } from '../../shared/ui/PreactRoot';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
  scheduleDelayedFrame,
} from '../../utils/animationFrame';
import type { HistoryConversationStatus } from './controllers/ConversationController';
import { buildAgentHandoff } from './controllers/SessionHandoff';
import { refreshWelcomeContent } from './rendering/WelcomeRenderer';
import { MentionCacheCoordinator } from './services/MentionCacheCoordinator';
import { TabStatePersistenceCoordinator } from './services/TabStatePersistenceCoordinator';
import { HistoryOrganizer } from './session-manager/HistoryOrganizer';
import {
  type Activity, activityFor, summarizeBackgroundAttention,
} from './session-manager/SessionOrganization';
import type { TabAttention } from './state/types';
import {
  commitProvisionalTab,
  getBlankTabModelOptions,
  getTabProviderId,
  refreshTabProviderUI,
  sendTabInputMessageFromExplicitEnterShortcut,
  updatePlanModeUI,
} from './tabs/Tab';
import { TabManager } from './tabs/TabManager';
import type { TabData, TabId } from './tabs/types';
import { AgentHandoffModal } from './ui/AgentHandoffModal';
import { BackgroundTasksControl } from './ui/BackgroundTasksControl';
import { dispatchComposerInputEvent } from './ui/ComposerInputEvents';
import { ConversationFind } from './ui/ConversationFind';
import { ConversationRenameModal } from './ui/ConversationRenameModal';
import { HistorySearchView } from './ui/HistorySearchView';
import { NATIVE_IMAGE_LIGHTBOX_SELECTOR } from './ui/ImagePreviewModal';
import { SessionHandoffModal } from './ui/SessionHandoffModal';
import { recalculateUsageForModel } from './utils/usageInfo';
import { getZenActivityPreview } from './zen/activityPreview';

type LoadableView = {
  containerEl?: HTMLElement;
  load: () => Promise<void> | void;
};

const HISTORY_SURFACE_REFRESH_DELAY_MS = 200;

export class ClaudianView extends ItemView {
  private plugin: ChatFeatureHost;

  // Tab management
  private releaseZen: (() => void) | null = null;
  private tabManager: TabManager | null = null;
  private mentionCacheCoordinator: MentionCacheCoordinator | null = null;
  private backgroundAttentionNotices?: Map<TabId, { since: number; notice: Notice }>;
  private chatPanelEl: HTMLElement | null = null;
  private tabContentEl: HTMLElement | null = null;
  private navRowContent: HTMLElement | null = null;
  private inputFooterEl: HTMLElement | null = null;
  private backgroundTasksControl: BackgroundTasksControl | null = null;
  private inputNavRowHostEl: HTMLElement | null = null;
  private activeInputSlotEl: HTMLElement | null = null;
  private activeInputTabId: TabId | null = null;

  // DOM Elements
  private conversationFind?: ConversationFind;
  private viewContainerEl: HTMLElement | null = null;
  private newTabButtonEl: HTMLElement | null = null;

  // History elements
  private historyDropdown: HTMLElement | null = null;
  private historyListHostEl: HTMLElement | null = null;
  private historySearchRoot: PreactRoot | null = null;
  private historySearchQuery = '';
  private historyRenderAbortController: AbortController | null = null;
  private isArchiveSectionExpanded = false;
  private archivedHistoryVisibleCount: number | undefined;

  // Event refs for cleanup
  private eventRefs: EventRef[] = [];

  private organizer?: HistoryOrganizer;
  private tabStatePersistence: TabStatePersistenceCoordinator;

  constructor(leaf: WorkspaceLeaf, plugin: ChatFeatureHost) {
    super(leaf);
    this.plugin = plugin;
    this.organizer = new HistoryOrganizer(plugin, () => this.updateHistoryDropdown());
    this.tabStatePersistence = new TabStatePersistenceCoordinator(
      state => this.plugin.storage.setTabManagerState(state),
    );

    // Hover Editor compatibility: Define load as an instance method that can't be
    // overwritten by prototype patching. Hover Editor patches ClaudianView.prototype.load
    // after our class is defined, but instance methods take precedence over prototype methods.
    const prototype = Object.getPrototypeOf(this) as LoadableView;
    const originalLoad = prototype.load.bind(this);
    Object.defineProperty(this, 'load', {
      value: async () => {
        // Ensure containerEl exists before any patched load code tries to use it
        if (!this.containerEl) {
          (this as LoadableView).containerEl = createDiv({ cls: 'view-content' });
        }
        // Wrap in try-catch to prevent Hover Editor errors from breaking our view
        try {
          return await originalLoad();
        } catch {
          // Hover Editor may throw if its DOM setup fails - continue anyway
        }
      },
      writable: false,
      configurable: false,
    });
  }

  getViewType(): string {
    return VIEW_TYPE_CLAUDIAN;
  }

  getDisplayText(): string {
    return 'Oh My Claudian';
  }

  getIcon(): string {
    return 'bot';
  }

  /** Refreshes composer labels after the interface locale changes. */
  refreshComposerLocale(): void {
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.ui.refreshComposerLocale?.();
    }
  }

  refreshAutoAttachSetting(): void {
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.ui.fileContextManager?.refreshAutoAttachSetting();
    }
  }

  /** Refreshes model-dependent UI across all tabs (used after settings/env changes). */
  refreshModelSelector(changedProviderId?: ProviderId): void {
    this.tabManager?.reconcileProviderAvailability();
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      const providerId = getTabProviderId(tab, this.plugin);
      if (
        changedProviderId
        && tab.conversationId !== null
        && providerId !== changedProviderId
      ) {
        continue;
      }
      const conversation = tab.conversationId
        ? this.plugin.getConversationSync(tab.conversationId)
        : null;
      const modelOverride = conversation
        ? resolveConversationModel(this.plugin.settings, providerId, conversation).model
        : tab.conversationId === null
        ? tab.draftModel
        : null;
      const providerSettings = getProviderSettingsSnapshotWithModel(
        this.plugin.settings,
        providerId,
        modelOverride,
      );
      const model = providerSettings.model;
      const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
      const contextWindow = uiConfig.getContextWindowSize(
        model,
        providerSettings.customContextLimits,
        providerSettings,
      );

      if (tab.state.usage?.model === model) {
        tab.state.usage = recalculateUsageForModel(
          tab.state.usage,
          model,
          contextWindow,
          resolveProviderCustomContextLimit(
            providerId,
            model,
            providerSettings.customContextLimits,
          ),
        );
      }

      // Blank drafts were already refreshed during availability reconciliation.
      if (tab.conversationId !== null) refreshTabProviderUI(tab);
    }

    if (!changedProviderId) {
      this.tabManager?.primeProviderExecution();
    }
  }

  invalidateProviderCommandCaches(providerIds?: ProviderId[]): void {
    this.tabManager?.invalidateProviderCommandCaches(providerIds);
  }

  invalidateProviderResources(providerIds: ProviderId[], generation: number): void {
    this.tabManager?.invalidateProviderResources(providerIds, generation);
  }

  /** Updates provider-scoped hidden commands on all tabs after settings changes. */
  updateHiddenProviderCommands(): void {
    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      tab.ui.slashCommandDropdown?.setHiddenCommands(
        getHiddenProviderCommandSet(this.plugin.settings, getTabProviderId(tab, this.plugin)),
      );
    }
  }

  async onOpen() {
    const span = StartupProfiler.start('view-open');
    try {
      await this.onOpenImpl();
    } finally {
      StartupProfiler.finish(span);
    }
  }

  private async onOpenImpl() {
    // Guard: Hover Editor and similar plugins may call onOpen before DOM is ready.
    // containerEl must exist before we can access contentEl or create elements.
    if (!this.containerEl) {
      return;
    }

    // Use contentEl (standard Obsidian API) as primary target.
    // Hover Editor and other plugins may modify the DOM structure,
    // so we need fallbacks to handle non-standard scenarios.
    let container: HTMLElement | null =
      this.contentEl ?? (this.containerEl.children[1] as HTMLElement | null);

    if (!container) {
      // Last resort: create our own container inside containerEl
      container = this.containerEl.createDiv();
    }

    this.viewContainerEl = container;
    this.viewContainerEl.empty();
    this.viewContainerEl.addClass('claudian-container', OH_MY_CLAUDIAN_ROOT_CLASS, 'omc-root');

    this.navRowContent = this.buildNavRowContent();
    this.buildViewLayout();
    if (!this.tabContentEl) return;

    this.tabManager = new TabManager(
      this.plugin,
      this.tabContentEl,
      this,
      {
        onTabCreated: () => {
          this.updateTabBar();
          this.notifyConversationNavigationChanged();
          this.updateInputLocation();
          this.syncProviderBrandColor();
        },
        onActiveTabChanged: (tabId) => {
          if (tabId) this.dismissBackgroundAttentionNotice(tabId);
          this.dismissFind();
          this.updateTabBar();
          this.notifyConversationNavigationChanged();
          this.updateInputLocation();
          this.syncProviderBrandColor();
          this.persistCurrentTabState();
        },
        onTabSwitched: () => {
          const activeTabId = this.tabManager?.getActiveTab()?.id;
          if (activeTabId) this.dismissBackgroundAttentionNotice(activeTabId);
          this.readActiveConversation();
          this.updateTabBar();
          this.notifyConversationNavigationChanged();
          this.updateInputLocation();
          this.syncProviderBrandColor();
        },
        onTabClosed: (tabId) => {
          this.dismissBackgroundAttentionNotice(tabId);
          this.updateTabBar();
          this.notifyConversationNavigationChanged();
          this.updateInputLocation();
          this.persistCurrentTabState();
        },
        onTabStreamingChanged: () => {
          this.updateTabBar();
          this.notifyConversationRuntimeStateChanged();
        },
        onTabWorkChanged: () => {
          this.updateTabBar();
          this.notifyConversationRuntimeStateChanged();
        },
        onTabRewindingChanged: () => this.updateTabBar(),
        onTabTitleChanged: () => {
          this.updateTabBar();
          this.updateConversationHeaders();
        },
        onTabAttentionChanged: (tabId, attention) => {
          this.syncBackgroundAttentionNotice(tabId, attention);
          this.updateTabBar();
          this.notifyConversationNavigationChanged();
          this.refreshConversationRuntimeState();
        },
        onTabConversationChanged: (tabId) => {
          if (this.getActiveTab()?.id === tabId) this.dismissFind();
          if (this.tabManager?.getActiveTab()?.id === tabId) this.readActiveConversation();
          this.updateTabBar();
          this.notifyConversationNavigationChanged();
          this.syncProviderBrandColor();
          this.updateHomeSurfaceState();
          this.persistCurrentTabState();
        },
        onTabProviderChanged: () => {
          this.updateTabBar();
          this.syncProviderBrandColor();
        },
      }
    );
    this.mentionCacheCoordinator = new MentionCacheCoordinator(
      () => (this.tabManager?.getAllTabs() ?? []).map(tab => ({
        fileContextManager: tab.ui.fileContextManager,
      })),
    );

    this.wireEventHandlers();
    if (this.organizer) {
      try { await this.plugin.storage.loadSessionOrganization(); }
      catch { new Notice(t('chat.organizer.saveError')); }
    }
    await this.restoreCurrentTab();
    this.syncProviderBrandColor();
    this.attachNavRowContentToInputFooter();
    this.updateInputLocation();
    if (this.viewContainerEl && this.historyDropdown) {
      this.releaseZen = this.plugin.zenMode?.register({
        leaf: this.leaf,
        surface: this.viewContainerEl,
        scope: this.scope,
        conversationPicker: {
          element: this.historyDropdown,
          toggle: trigger => this.toggleHistoryDropdown(trigger),
          close: () => this.closeHistoryDropdown(),
        },
        backgroundTasks: {
          getDisclosure: () => this.backgroundTasksControl?.getDisclosure() ?? null,
          toggle: trigger => {
            this.closeHistoryDropdown();
            this.backgroundTasksControl?.toggle(trigger);
          },
        },
        focusInput: () => this.focusActiveInput(),
        startNewConversation: () => {
          void (async () => {
            await this.tabManager?.createNewConversation({ force: true });
            this.updateHistoryDropdown();
            this.focusActiveInput();
          })().catch(() => new Notice(t('chat.errors.createConversation')));
        },
        getComposer: () => {
          const tab = this.getActiveTab();
          const toolbar = tab?.dom.sendButtonEl.closest<HTMLElement>('.claudian-input-toolbar');
          if (!tab || !toolbar) return undefined;
          return {
            editor: tab.dom.inputEl,
            wrapper: tab.dom.inputWrapper,
            toolbar,
            attached: tab.ui.contextTray?.hasExplicitContext() ?? false,
          };
        },
        getPreview: () => {
          const tab = this.getActiveTab();
          return getZenActivityPreview(tab?.state, this.getConversationHeaderTitle(tab));
        },
      }) ?? null;
    }
  }

  async onClose() {
    this.clearBackgroundAttentionNotices();
    this.dismissFind();
    this.releaseZen?.();
    this.releaseZen = null;
    this.backgroundTasksControl?.dispose();
    this.backgroundTasksControl = null;
    this.cancelHistoryRendering();
    this.destroyHistorySurface();
    if (this.pendingHistorySurfaceUpdate) {
      cancelScheduledAnimationFrame(this.pendingHistorySurfaceUpdate);
      this.pendingHistorySurfaceUpdate = null;
    }
    for (const ref of this.eventRefs) {
      this.plugin.app.vault.offref(ref);
    }
    this.eventRefs = [];

    try {
      await Promise.all([
        this.flushCurrentTabState(),
        ...((this.tabManager?.getAllTabs?.() ?? []).map(tab => tab.session?.flushComposerDraft?.())),
        ...((this.tabManager?.getAllTabs?.() ?? []).map(tab => tab.session?.flushFollowUps?.())),
      ]);
    } catch {
      // The storage boundary reports persistence failures. Teardown must still complete.
    } finally {
      this.tabStatePersistence?.dispose();
      try {
        this.restoreActiveInputToTabContent();
        await this.tabManager?.destroy();
      } finally {
        this.tabManager = null;
        this.mentionCacheCoordinator = null;

        this.scope = null;
      }
    }
  }

  // ============================================
  // UI Building
  // ============================================

  private buildViewLayout(): void {
    if (!this.viewContainerEl) return;

    this.chatPanelEl = this.viewContainerEl.createDiv({ cls: 'claudian-chat-panel' });
    this.tabContentEl = this.chatPanelEl.createDiv({ cls: 'claudian-tab-content-container' });
    this.historyDropdown = this.chatPanelEl.createDiv({ cls: 'claudian-history-menu' });
    this.buildInputFooter();
  }

  /** Presentation-only data and actions for the empty chat home surface. */
  getWelcomeHomeOptions() {
    return {
      getConversations: () => new PromptVersions(this.plugin.getConversationList(), this.getActiveTab()?.conversationId).history(),
      getConversationActivity: (item: ConversationMeta) => {
        const runtime = this.plugin.conversationRuntimes?.get(item.id);
        return activityFor(runtime?.isRunning ?? false, runtime?.state.attention ?? null, item.isUnread);
      },
      hasTimedRequest: () => this.plugin.conversationRuntimes?.getAll().some(runtime =>
        runtime.state.requiresAction && runtime.state.interactions.pending.some(request =>
          (request.kind === 'approval' || request.kind === 'question') && request.timeout)),
      getActivityCounts: (items: ConversationMeta[]) => this.organizer?.homeCounts(items),
      getBackgroundAttention: (excludeConversationId?: string | null) => {
        const activity = new Map<string, Activity | undefined>();
        for (const runtime of this.plugin.conversationRuntimes?.getAll() ?? []) {
          if (runtime.conversationId) {
            activity.set(runtime.conversationId, activityFor(runtime.isRunning, runtime.state.attention));
          }
        }
        return summarizeBackgroundAttention(
          this.plugin.getConversationList(),
          activity,
          excludeConversationId,
        );
      },
      onFilterHistory: (activity: Activity) => {
        if (this.organizer) this.organizer.filter = activity;
        this.toggleHistoryDropdown();
      },
      getActiveNotePath: () => this.plugin.app?.workspace?.getActiveFile?.()?.path ?? null,
      getBackgroundTaskCount: (id: string) => this.plugin.conversationRuntimes?.get(id)?.backgroundTaskCount ?? 0,
      isConversationRunning: (conversationId: string) => this.plugin.conversationRuntimes?.isRunning(conversationId)
        ?? this.getHistoryConversationStatus(conversationId).isRunning,
      onStopConversation: (conversationId: string) => {
        void this.plugin.conversationRuntimes.stop(conversationId).catch(() => {
          new Notice(t('chat.errors.stopSession'));
        });
      },
      onBack: () => {
        void this.activateOrCreateDraftTab().catch(() => new Notice(t('chat.errors.returnHome')));
      },
      onOpenConversation: (conversationId: string) => {
        void this.openHistoryConversation(conversationId).catch(() => {
          new Notice(t('chat.errors.openConversation'));
        });
      },
      onRequestRenameConversation: (conversationId: string, title: string) => {
        new ConversationRenameModal(
          this.plugin.app,
          title,
          nextTitle => this.plugin.renameConversation(conversationId, nextTitle),
        ).open();
      },
      onArchiveConversation: (conversationId: string) => {
        void this.setConversationArchived(conversationId, true).catch(() => {
          new Notice(t('chat.errors.archiveSession'));
        });
      },
      onFind: () => this.openFind(),
      onHandoff: () => this.openAgentHandoff(),
      onOpenHistory: () => this.toggleHistoryDropdown(),
      onOpenSettings: () => {
        const app = this.plugin.app as typeof this.plugin.app & {
          setting?: {
            open: () => void;
            openTabById: (id: string) => void;
          };
        };
        const setting = app.setting;
        if (!setting) return;

        setting.open();
        setting.openTabById('oh-my-claudian');
      },
      onNewConversation: () => this.requestNewConversation(),
    };
  }

  /**
   * Builds the active tab nav row content.
   * The wrapper is moved to the active tab's nav row on tab switches.
   */
  private buildNavRowContent(): HTMLElement {
    const wrapper = this.containerEl.createDiv({ cls: 'claudian-input-nav-content' });

    const navActionsEl = wrapper.createDiv({ cls: 'claudian-input-nav-actions' });

    this.newTabButtonEl = navActionsEl.createEl('button', {
      cls: 'claudian-input-nav-btn claudian-new-tab-btn',
      attr: { type: 'button' },
    });
    setIcon(this.newTabButtonEl, 'square-plus');
    this.newTabButtonEl.setAttribute('aria-label', t('chat.history.newTab'));
    this.newTabButtonEl.addEventListener('click', () => this.requestNewTab());

    const newBtn = navActionsEl.createEl('button', {
      cls: 'claudian-input-nav-btn claudian-new-conversation-btn',
      attr: { type: 'button' },
    });
    setIcon(newBtn, 'square-pen');
    newBtn.setAttribute('aria-label', t('chat.home.newConversation'));
    newBtn.addEventListener('click', () => this.requestNewConversation());

    // History dropdown
    const historyContainer = navActionsEl.createDiv({ cls: 'claudian-history-container' });
    const historyBtn = historyContainer.createEl('button', {
      cls: 'claudian-input-nav-btn',
      attr: { type: 'button' },
    });
    setIcon(historyBtn, 'history');
    historyBtn.setAttribute('aria-label', t('chat.home.history'));

    historyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleHistoryDropdown();
    });

    return wrapper;
  }

  private requestNewTab(): void {
    void this.createNewTab().catch(() => new Notice(t('chat.errors.createTab')));
  }

  private requestNewConversation(): void {
    void (async () => {
      await this.tabManager?.createNewConversation({ force: true });
      this.updateHistoryDropdown();
    })().catch(() => new Notice(t('chat.errors.createConversation')));
  }

  private requestDualNew(): void {
    void this.activateOrCreateDraftTab()
      .catch(() => new Notice(t('chat.errors.startConversation')));
  }

  private async activateOrCreateDraftTab(): Promise<void> {
    const activeTab = this.tabManager?.getActiveTab();
    if (activeTab?.conversationId === null) {
      activeTab.dom.inputEl.focus();
      return;
    }

    const draftTab = this.findMostRecentUnboundTab();
    if (draftTab) {
      await this.tabManager?.switchToTab(draftTab.id);
      draftTab.dom.inputEl.focus();
      return;
    }

    await this.createNewTab();
  }

  async handleNewConversationCommand(): Promise<boolean> {
    await this.activateOrCreateDraftTab();
    return true;
  }

  async handleNewSessionPlan(planContent: string): Promise<boolean> {
    await this.createNewTab();
    const inputController = this.tabManager?.getActiveTab()?.controllers.inputController;
    if (!inputController) {
      throw new Error('New conversation input is unavailable');
    }
    void inputController.sendMessage({ content: planContent }).catch(() => {
      new Notice(t('chat.errors.approvedPlan'));
    });
    return true;
  }

  openAgentHandoff(): void {
    const source = this.getActiveTab();
    const manager = this.tabManager;
    if (!source || !manager) return;
    const conversationId = source.conversationId;
    const provider = getTabProviderId(source, this.plugin);
    const messages = source.state.isStreaming ? source.state.messagesBeforeStream : source.state.messages;
    const draft = buildAgentHandoff(messages, conversationId, source.ui.quotedMessages);
    if (!draft) {
      new Notice(t('chat.handoff.empty'));
      return;
    }
    const targets = () => getBlankTabModelOptions(this.plugin.settings, this.plugin.providerHost.cliLifecycle)
      .filter(option => option.providerId && option.providerId !== provider && option.value.trim());
    const options = targets();
    if (!options.length) {
      new Notice(t('chat.handoff.noTargets'));
      return;
    }
    new AgentHandoffModal(this.plugin.app, ProviderRegistry.getProviderDisplayName(provider), options, draft,
      async (target, model, text) => {
        const available = () => targets().some(option => option.providerId === target && option.value === model);
        if (this.getActiveTab() !== source || source.conversationId !== conversationId || !available()) {
          throw new Error('The handoff source or destination changed.');
        }
        const draftModel = getEnabledProviderForModel(model, this.plugin.settings) === target
          ? model : encodeProviderModelSelectionId(target, model);
        if (getEnabledProviderForModel(draftModel, this.plugin.settings) !== target) {
          throw new Error('Ambiguous model selection.');
        }
        const tab = await manager.createTab(null, undefined, { draftModel });
        if (!tab || this.getActiveTab() !== tab || tab.conversationId || tab.providerId !== target
          || tab.draftModel !== draftModel || tab.session.composer.value || !available()) {
          throw new Error('The destination draft is unavailable.');
        }
        tab.ui.fileContextManager?.prepareHandoffDraft();
        tab.controllers.selectionController?.clear();
        tab.controllers.browserSelectionController?.clear();
        tab.controllers.canvasSelectionController?.clear();
        tab.session.composer.value = text;
        dispatchComposerInputEvent(tab.session.composer);
        await tab.session.flushComposerDraft();
        if (this.getActiveTab() === tab) tab.session.composer.focus();
      }).open();
  }

  private syncBackgroundAttentionNotice(tabId: TabId, attention: TabAttention): void {
    const activeTabId = this.tabManager?.getActiveTab?.()?.id;
    if (attention?.kind !== 'action-required' || activeTabId === tabId) {
      this.dismissBackgroundAttentionNotice(tabId);
      return;
    }

    const notices = this.backgroundAttentionNotices ??= new Map<TabId, { since: number; notice: Notice }>();
    const existing = notices.get(tabId);
    if (existing?.since === attention.since) return;
    existing?.notice.hide?.();

    const title = this.tabManager?.getTabBarItems?.().find(item => item.id === tabId)?.title?.trim()
      || this.getDisplayText();
    const fragment = createFragment();
    const button = createEl('button', { text: t('chat.approval.switchToTab') });
    fragment.append(t('chat.approval.backgroundActionRequired', { title }), ' ', button);
    const notice = new Notice(fragment, 15000);
    notices.set(tabId, { since: attention.since, notice });
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this.dismissBackgroundAttentionNotice(tabId);
      void this.tabManager?.switchToTab?.(tabId);
    });
  }

  private dismissBackgroundAttentionNotice(tabId: TabId): void {
    const existing = this.backgroundAttentionNotices?.get(tabId);
    if (!existing) return;
    this.backgroundAttentionNotices?.delete(tabId);
    existing.notice.hide?.();
  }

  private clearBackgroundAttentionNotices(): void {
    if (!this.backgroundAttentionNotices) return;
    for (const entry of this.backgroundAttentionNotices.values()) {
      entry.notice.hide?.();
    }
    this.backgroundAttentionNotices.clear();
  }

  offerSessionHandoff(text: string, draftModel: string | null): void {
    const fragment = createFragment();
    const button = createEl('button', { text: t('chat.handoff.preview') });
    fragment.append(t('chat.handoff.unavailable'), ' ', button);
    const notice = new Notice(fragment, 15000);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      notice.hide();
      new SessionHandoffModal(this.plugin.app, text, async () => {
        const { settings } = this.plugin;
        const owner = draftModel && getEnabledProviderForModel(draftModel, settings);
        const model = draftModel && owner ? findProviderModelOption(owner, draftModel, settings) : draftModel;
        const tab = await this.tabManager?.createTab(null, undefined, { draftModel: model ?? undefined });
        if (!tab) throw new Error('New conversation input is unavailable');
        tab.session.composer.value = text;
        dispatchComposerInputEvent(tab.session.composer);
        tab.session.composer.focus();
        await tab.session.flushComposerDraft();
      }).open();
    }, { once: true });
  }

  private findMostRecentUnboundTab(): TabData | null {
    const tabs = this.tabManager?.getAllTabs() ?? [];
    for (let index = tabs.length - 1; index >= 0; index -= 1) {
      if (tabs[index].conversationId === null) {
        return tabs[index];
      }
    }
    return null;
  }

  private buildInputFooter(): void {
    if (!this.chatPanelEl) return;

    this.inputFooterEl = this.chatPanelEl.createDiv({ cls: 'claudian-input-footer' });
    this.inputNavRowHostEl = this.inputFooterEl.createDiv({
      cls: 'claudian-input-nav-row claudian-view-input-nav-row',
    });
    this.backgroundTasksControl = new BackgroundTasksControl(
      this.inputFooterEl,
      () => this.tabManager?.getActiveTab()?.dom?.inputEl?.focus(),
      (task, source) => {
        const tab = this.tabManager?.getActiveTab();
        if (!tab || tab.executionCoordinator !== source) return;
        const controller = tab.controllers.conversationController;
        const returnToTasks = () => {
          if (this.tabManager?.getActiveTab() !== tab || tab.executionCoordinator !== source) return;
          const control = this.backgroundTasksControl;
          const disclosure = control?.getDisclosure();
          if (disclosure && !disclosure.expanded) control?.toggle();
        };
        if (task.subagentTranscript) {
          this.plugin.zenMode?.expandHistory();
          void controller?.openSubagentTranscript(
            { ...task.subagentTranscript, description: task.description },
            () => source.getBackgroundTasks().some(current => current.id === task.id),
            returnToTasks,
          );
          return;
        }
        const transcript = tab.executionCoordinator.openBackgroundTaskTranscript(task.id);
        if (transcript) {
          this.plugin.zenMode?.expandHistory();
          void controller?.openBackgroundTaskTranscript(task.description, transcript.read, transcript.isRunning, returnToTasks, task.id);
        }
      },
      () => this.plugin.zenMode?.refresh(),
    );
    this.activeInputSlotEl = this.inputFooterEl.createDiv({ cls: 'claudian-active-input-slot' });
  }

  private attachNavRowContentToInputFooter(): void {
    if (!this.inputNavRowHostEl || !this.navRowContent) return;

    this.inputNavRowHostEl.appendChild(this.navRowContent);
  }

  private updateInputLocation(): void {
    const activeTab = this.tabManager?.getActiveTab();
    this.updateHomeSurfaceState(activeTab);
    if (!this.activeInputSlotEl) return;

    if (!activeTab) {
      this.activeInputSlotEl.empty();
      this.activeInputTabId = null;
      return;
    }

    if (this.activeInputTabId && this.activeInputTabId !== activeTab.id) {
      const previousTab = this.tabManager?.getTab(this.activeInputTabId);
      if (previousTab) {
        previousTab.dom.contentEl.appendChild(previousTab.dom.inputComposerEl);
      }
    }

    if (this.activeInputTabId === activeTab.id) {
      if (activeTab.dom.inputComposerEl.parentElement !== this.activeInputSlotEl) {
        this.activeInputSlotEl.appendChild(activeTab.dom.inputComposerEl);
      }
      return;
    }

    this.activeInputSlotEl.empty();
    this.activeInputSlotEl.appendChild(activeTab.dom.inputComposerEl);
    this.activeInputTabId = activeTab.id;
  }

  private updateHomeSurfaceState(activeTab = this.tabManager?.getActiveTab()): void {
    const isHome = !!activeTab
      && activeTab.conversationId === null
      && activeTab.state?.messages?.length === 0;
    this.viewContainerEl?.toggleClass('claudian-home-state', isHome);
    this.viewContainerEl?.toggleClass('claudian-conversation-state', !!activeTab && !isHome);

    // The input footer sits outside individual tab content. Mirror the state
    // there so its navigation row cannot depend on the outer view wrapper.
    this.inputFooterEl?.toggleClass('claudian-home-state', isHome);
    this.inputFooterEl?.toggleClass('claudian-conversation-state', !!activeTab && !isHome);

    for (const tab of this.tabManager?.getAllTabs?.() ?? []) {
      const isActive = tab.id === activeTab?.id;
      tab.dom.contentEl.toggleClass('claudian-home-state', isActive && isHome);
      tab.dom.contentEl.toggleClass(
        'claudian-conversation-state',
        isActive && !!activeTab && !isHome,
      );
    }

    this.updateConversationHeaders();
  }

  private updateConversationHeaders(): void {
    for (const tab of this.tabManager?.getAllTabs?.() ?? []) {
      if (typeof tab.dom?.updateConversationHeader !== 'function') continue;
      const isHome = tab.conversationId === null && tab.state.messages?.length === 0;
      tab.dom.updateConversationHeader(
        this.getConversationHeaderTitle(tab),
        isHome,
        tab.conversationId,
      );
    }
  }

  private getConversationHeaderTitle(tab: TabData | null): string {
    const title = tab?.conversationId
      ? this.plugin.getConversationSync?.(tab.conversationId)?.title
      : null;
    return title?.trim() || t('chat.home.title');
  }

  private restoreActiveInputToTabContent(): void {
    if (!this.activeInputTabId) return;

    const activeInputTab = this.tabManager?.getTab(this.activeInputTabId);
    if (activeInputTab) {
      activeInputTab.dom.contentEl.appendChild(activeInputTab.dom.inputComposerEl);
    }
    this.activeInputSlotEl?.empty();
    this.activeInputTabId = null;
  }

  /** Refreshes tab controls after settings that affect tab availability change. */
  refreshTabControls(): void {
    this.updateNewTabButtonVisibility();
  }

  // ============================================
  // Tab Management
  // ============================================

  async createNewTab(): Promise<void> {
    const tab = await this.tabManager?.createTab();
    if (!tab) return;
    tab.dom.inputEl.focus();
  }

  private updateTabBar(): void {
    const tab = this.tabManager?.getActiveTab();
    this.backgroundTasksControl?.setSource(tab?.executionCoordinator ?? null, tab?.state ? {
      owner: tab.state,
      messages: () => tab.state.getPersistedMessages?.() ?? tab.state.messages ?? [],
      open: entry => {
        if (this.tabManager?.getActiveTab() === tab) {
          this.plugin.zenMode?.expandHistory();
          void tab.controllers.conversationController?.openFinishedSubagent(entry);
        }
      },
    } : undefined);
    this.updateConversationHeaders();
    this.plugin.zenMode?.refresh();
  }

  private updateNewTabButtonVisibility(): void {
    if (!this.tabManager) return;

    const canCreateTab = this.tabManager.canCreateTab();
    this.setNewButtonAvailability(this.newTabButtonEl, canCreateTab);
  }

  private setNewButtonAvailability(button: HTMLElement | null, isAvailable: boolean): void {
    if (!button) return;

    button.toggleClass('claudian-hidden', !isAvailable);
    if (isAvailable) {
      button.removeAttribute('aria-disabled');
      button.removeAttribute('aria-hidden');
      return;
    }

    button.setAttribute('aria-disabled', 'true');
    button.setAttribute('aria-hidden', 'true');
  }

  /** Sets `data-provider` on the root container so CSS brand color follows the active provider. */
  private syncProviderBrandColor(): void {
    if (!this.viewContainerEl) return;
    const activeTab = this.tabManager?.getActiveTab();
    const providerId = activeTab ? getTabProviderId(activeTab, this.plugin) : DEFAULT_CHAT_PROVIDER_ID;
    this.viewContainerEl.dataset.provider = providerId;
  }

  // ============================================
  // History Dropdown
  // ============================================

  private toggleHistoryDropdown(trigger?: HTMLButtonElement): void {
    if (!this.historyDropdown) return;

    if (this.historyDropdown.hasClass('visible')) {
      this.closeHistoryDropdown();
      return;
    }
    trigger?.focus({ preventScroll: true });
    this.historyDropdown.addClass('visible');
    this.renderHistoryDropdown();
    this.historyDropdown.querySelector<HTMLInputElement>('.claudian-home-history-search-input')?.focus();
  }

  private closeHistoryDropdown(): void {
    if (!this.historyDropdown?.hasClass('visible')) return;
    this.historyDropdown.removeClass('visible');
    this.cancelHistoryRendering();
    this.destroyHistorySurface();
    this.historySearchQuery = '';
    if (this.organizer) this.organizer.filter = undefined;
  }

  private historyDropdownDirty = true;
  private historySurfaceRendered = false;
  private pendingHistorySurfaceUpdate: ScheduledAnimationFrame | null = null;

  private updateHistoryDropdown(): void {
    this.historyDropdownDirty = true;
    if (this.historyDropdown?.hasClass('visible')) {
      this.renderHistoryDropdown();
    }
  }

  private scheduleHistorySurfaceUpdate(): void {
    if (this.pendingHistorySurfaceUpdate) return;

    this.pendingHistorySurfaceUpdate = scheduleDelayedFrame(() => {
      this.pendingHistorySurfaceUpdate = null;
      this.updateHistoryDropdown();
    }, HISTORY_SURFACE_REFRESH_DELAY_MS, this.containerEl?.ownerDocument.defaultView ?? null);
  }

  private hasActiveStreamingOrBackgroundWork(): boolean {
    return this.tabManager?.getAllTabs().some(tab => (
      tab.state.isStreaming || tab.session.hasBackgroundWork
    )) ?? false;
  }

  private renderHistoryDropdown(): void {
    if (!this.historyDropdown || !this.historyDropdownDirty) return;

    this.cancelHistoryRendering();
    const abortController = new AbortController();
    this.historyRenderAbortController = abortController;

    const span = this.historySurfaceRendered ? null : StartupProfiler.start('history-list-render');
    this.historySurfaceRendered = true;

    try {
      if (this.viewContainerEl?.hasClass('claudian-home-state')) {
        this.renderHomeHistorySurface(abortController.signal);
      } else {
        this.renderHistorySurfaceWithSearch(abortController.signal);
      }
      this.historyDropdownDirty = false;
    } finally {
      if (span) {
        StartupProfiler.finish(span);
      }
    }
  }

  private renderHomeHistorySurface(signal: AbortSignal): void {
    if (!this.historyDropdown) return;

    if (
      !this.historyListHostEl
      || this.historyListHostEl.parentElement !== this.historyDropdown
      || !this.historyListHostEl.classList.contains('claudian-home-history-list-host')
    ) {
      this.createHistorySearchSurface('claudian-home-history-list-host');
    }

    const historyListHostEl = this.historyListHostEl;
    if (!historyListHostEl) return;

    this.renderHistorySurface(
      historyListHostEl,
      signal,
      {
        showOpenStateActions: false,
        showOpenStateIndicators: false,
        showOpenStateLabels: false,
        searchQuery: this.historySearchQuery,
      },
    );
  }

  private renderHistorySurfaceWithSearch(signal: AbortSignal): void {
    if (!this.historyDropdown) return;

    if (
      !this.historyListHostEl
      || this.historyListHostEl.parentElement !== this.historyDropdown
      || !this.historyListHostEl.classList.contains('claudian-history-list-host')
    ) {
      this.createHistorySearchSurface('claudian-history-list-host');
    }

    const historyListHostEl = this.historyListHostEl;
    if (!historyListHostEl) return;

    this.renderHistorySurface(
      historyListHostEl,
      signal,
      { searchQuery: this.historySearchQuery },
    );
  }

  private createHistorySearchSurface(listHostClass: string): void {
    if (!this.historyDropdown) return;

    this.historySearchRoot?.unmount();
    this.historyDropdown.empty();
    const searchHost = this.historyDropdown.createDiv({
      cls: 'claudian-home-history-search-host',
    });
    this.historySearchRoot = createPreactRoot(searchHost);
    this.historySearchRoot.render(h(HistorySearchView, {
      initialQuery: this.historySearchQuery,
      focusReturnEl: this.historyDropdown.ownerDocument.activeElement as HTMLElement | null,
      onQueryChange: (query) => {
        this.historySearchQuery = query;
        this.historyDropdownDirty = true;
        this.renderHistoryDropdown();
      },
    }));
    this.historyListHostEl = this.historyDropdown.createDiv({ cls: listHostClass });
  }

  private destroyHistorySurface(): void {
    this.historySearchRoot?.unmount();
    this.historySearchRoot = null;
    this.historyListHostEl = null;
  }


  private renderHistorySurface(
    container: HTMLElement,
    signal: AbortSignal,
    overrides: {
      searchQuery?: string;
      showOpenStateActions?: boolean;
      showOpenStateIndicators?: boolean;
      showOpenStateLabels?: boolean;
    } = {},
  ): void {
    const activeTab = this.tabManager?.getActiveTab();
    const conversationController = activeTab?.controllers.conversationController;
    if (!conversationController) {
      container.empty();
      return;
    }

    const searchQuery = overrides.searchQuery;
    const isSearching = Boolean(searchQuery?.trim());

    if (isSearching) {
      conversationController.renderHistoryDropdown(container, {
        organizer: this.organizer,
        onSelectConversation: (id, options) => this.openHistoryConversation(id, options),
        getConversationStatus: (id) => this.getHistoryConversationStatus(id),
        onStopConversation: (id) => this.plugin.conversationRuntimes.stop(id),
        onRerender: () => this.updateHistoryDropdown(),
        getFocusFallback: () => this.historyDropdown?.querySelector<HTMLElement>('.claudian-home-history-search-input') ?? null,
        showOpenStateLabels: overrides.showOpenStateLabels ?? false,
        showOpenStateIndicators: overrides.showOpenStateIndicators ?? false,
        showHistoryHeader: false,
        showOpenStateActions: overrides.showOpenStateActions ?? true,
        preserveListState: true,
        onRequestInlineRename: ({ beginRename, conversationId }) => {
          const restoreAndRename = () => {
            if (signal.aborted || this.historyListHostEl !== container
              || container.parentElement !== this.historyDropdown) return;
            const targetItem = Array.from(
              container.querySelectorAll<HTMLElement>('.claudian-history-item'),
            ).find(item => item.getAttribute('data-conversation-id') === conversationId);
            if (!targetItem) return;

            this.historyDropdown?.addClass('visible');
            beginRename(targetItem);
          };
          scheduleAnimationFrame(
            restoreAndRename,
            container.ownerDocument.defaultView,
          );
        },
        sessionActionMode: 'mixed',
        searchQuery,
        allowConversationSelection: true,
        onSetConversationUnread: (id, unread) => this.plugin.setConversationUnread(id, unread),
        onSetConversationPinned: (id: string, isPinned: boolean) => (
          this.setConversationPinned(id, isPinned)
        ),
        onSetConversationArchived: (id: string, isArchived: boolean) => (
          this.setConversationArchived(id, isArchived)
        ),
        signal,
      });
      return;
    }

    conversationController.renderHistoryDropdown(container, {
      organizer: this.organizer,
      onSelectConversation: (id, options) => this.openHistoryConversation(id, options),
      getConversationStatus: (id) => this.getHistoryConversationStatus(id),
      onStopConversation: (id) => this.plugin.conversationRuntimes.stop(id),
      onRerender: () => this.updateHistoryDropdown(),
      getFocusFallback: () => this.historyDropdown?.querySelector<HTMLElement>('.claudian-home-history-search-input') ?? null,
      showOpenStateLabels: overrides.showOpenStateLabels ?? false,
      showOpenStateIndicators: overrides.showOpenStateIndicators ?? false,
      showHistoryHeader: false,
      showOpenStateActions: overrides.showOpenStateActions ?? true,
      preserveListState: true,
      onRequestInlineRename: ({ beginRename, conversationId }) => {
        const restoreAndRename = () => {
          if (signal.aborted || this.historyListHostEl !== container
            || container.parentElement !== this.historyDropdown) return;
          const targetItem = Array.from(
            container.querySelectorAll<HTMLElement>('.claudian-history-item'),
          ).find(item => item.getAttribute('data-conversation-id') === conversationId);
          if (!targetItem) return;

          this.historyDropdown?.addClass('visible');
          beginRename(targetItem);
        };
        scheduleAnimationFrame(
          restoreAndRename,
          container.ownerDocument.defaultView,
        );
      },
      sessionScope: 'active',
      sessionActionMode: 'active',
      allowConversationSelection: true,
      onSetConversationUnread: (id, unread) => this.plugin.setConversationUnread(id, unread),
      onSetConversationPinned: (id: string, isPinned: boolean) => (
        this.setConversationPinned(id, isPinned)
      ),
      onSetConversationArchived: (id: string, isArchived: boolean) => (
        this.setConversationArchived(id, isArchived)
      ),
      onBeforeRestoreListState: (target: HTMLElement) => this.buildHistoryArchiveSection(
        target,
        (archiveSection) => conversationController.renderHistoryDropdown(archiveSection, {
          onSelectConversation: (id, options) => this.openHistoryConversation(id, options),
          getConversationStatus: (id) => this.getHistoryConversationStatus(id),
          onStopConversation: (id) => this.plugin.conversationRuntimes.stop(id),
          onRerender: () => {
            const visibleCount = Number(
              archiveSection.querySelector<HTMLElement>('.claudian-history-list')?.dataset.visibleCount,
            );
            if (Number.isFinite(visibleCount) && visibleCount > 0) {
              this.archivedHistoryVisibleCount = visibleCount;
            }
            this.updateHistoryDropdown();
          },
          showOpenStateLabels: false,
          showOpenStateIndicators: false,
          showOpenStateActions: false,
          showHistoryHeader: false,
          preserveListState: true,
          sessionScope: 'archived',
          sessionActionMode: 'archived',
          searchQuery,
          visibleCount: this.archivedHistoryVisibleCount,
          allowConversationSelection: false,
          onSetConversationArchived: (id, isArchived) => (
            this.setConversationArchived(id, isArchived)
          ),
          signal,
        }),
      ),
      signal,
    });
  }

  private handleWorkspaceFileOpen(file: TFile): void {
    this.tabManager?.getActiveTab()?.ui.fileContextManager?.handleFileOpen(file);
  }

  private handleLinkedNoteMetadataChanged(file: TFile | null): void {
    this.tabManager?.getActiveTab()?.ui.fileContextManager
      ?.handleActiveFileMetadataChanged(file);
  }

  private buildHistoryArchiveSection(
    container: HTMLElement,
    renderArchivedSessions: (archiveSection: HTMLElement) => void,
  ): void {
    const list = container.querySelector<HTMLElement>('.claudian-history-list');
    if (!list) return;

    const archivedSessionCount = new PromptVersions(this.plugin.getConversationList()).history()
      .filter(conversation => conversation.isArchived).length;
    const archiveLabel = t('chat.history.archivedSessions');
    const control = list.createDiv({ cls: 'claudian-history-archive-control' });
    control.setAttribute('role', 'button');
    control.setAttribute('tabindex', '0');
    control.setAttribute('aria-label', `${archiveLabel} (${archivedSessionCount})`);
    control.setAttribute('aria-expanded', String(this.isArchiveSectionExpanded));
    const icon = control.createSpan({ cls: 'claudian-session-nav-icon' });
    setIcon(icon, this.isArchiveSectionExpanded ? 'chevron-down' : 'chevron-right');
    control.createSpan({ cls: 'claudian-session-nav-label', text: archiveLabel });
    control.createSpan({
      cls: 'claudian-history-archive-count',
      text: String(archivedSessionCount),
      attr: { 'aria-hidden': 'true' },
    });
    const toggleArchiveView = (): void => {
      this.isArchiveSectionExpanded = !this.isArchiveSectionExpanded;
      this.updateHistoryDropdown();
    };
    control.addEventListener('click', (event) => {
      event.stopPropagation();
      toggleArchiveView();
    });
    control.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      toggleArchiveView();
    });
    list.appendChild(control);

    if (this.isArchiveSectionExpanded) {
      const archiveSection = list.createDiv({ cls: 'claudian-history-archive-section' });
      list.appendChild(archiveSection);
      renderArchivedSessions(archiveSection);
    }
  }

  private async setConversationPinned(
    conversationId: string,
    isPinned: boolean,
  ): Promise<void> {
    await this.plugin.setConversationPinned(conversationId, isPinned);
    if (!isPinned) return;

    for (const tab of this.tabManager?.getAllTabs() ?? []) {
      if (tab.conversationId === conversationId) {
        commitProvisionalTab(tab);
      }
    }
  }

  private async setConversationArchived(
    conversationId: string,
    isArchived: boolean,
  ): Promise<void> {
    if (!isArchived) {
      await this.plugin.setConversationArchived(conversationId, false);
      return;
    }

    const family = new PromptFamilies(this.plugin.getConversationList()).members(conversationId);
    const ids = new Set([conversationId, ...family.map(item => item.id)]);
    const openTabs = this.getOpenConversationTabs(ids);
    if ([...ids].some(id => this.plugin.conversationRuntimes?.hasWork(id))
      || openTabs.some(({ tab }) => tab.state.isStreaming || tab.ui?.promptEdit)) {
      new Notice(t('chat.errors.runningArchive'));
      return;
    }

    for (const { manager, tab } of openTabs) {
      const didClose = await manager.closeTab(tab.id);
      if (!didClose) {
        throw new Error('Failed to close the session before archiving');
      }
    }
    const undo = await this.plugin.setConversationArchived(conversationId, true);
    if (undo) this.showArchiveUndo(undo);
  }

  private showArchiveUndo(undo: () => Promise<boolean>): void {
    const fragment = createFragment();
    const button = createEl('button', { text: t('chat.history.undoArchive') });
    fragment.append(t('chat.history.archiveSuccess'), ' ', button);
    const notice = new Notice(fragment, 10000);
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      button.disabled = true;
      void undo().then(
        () => notice.hide(),
        () => {
          button.disabled = false;
          new Notice(t('chat.errors.undoArchive'));
        },
      );
    });
  }

  private getOpenConversationTabs(ids: ReadonlySet<string>): Array<{
    manager: FeatureTabManagerHost;
    tab: TabData;
  }> {
    const managers = new Set(
      this.plugin.getAllViews()
        .map(view => view.getTabManager())
        .filter((manager): manager is NonNullable<typeof manager> => manager !== null),
    );
    if (this.tabManager) {
      managers.add(this.tabManager);
    }

    const openTabs: Array<{ manager: FeatureTabManagerHost; tab: TabData }> = [];
    for (const manager of managers) {
      for (const tab of manager.getAllTabs()) {
        if (tab.conversationId && ids.has(tab.conversationId)) {
          openTabs.push({ manager, tab });
        }
      }
    }
    return openTabs;
  }

  private readActiveConversation(): void {
    const id = this.tabManager?.getActiveTab()?.conversationId;
    if (!id) return;
    this.organizer?.visit(id);
    if (!this.plugin.getConversationSync?.(id)?.isUnread) return;
    void this.plugin.setConversationUnread(id, false).catch(() => new Notice(t('chat.history.readStateFailed')));
  }

  private async openHistoryConversation(
    conversationId: string,
    options?: { source: 'keyboard' },
  ): Promise<void> {
    const activeTab = this.tabManager?.getActiveTab();
    const openOptions = { revealPendingResult: true, ...(activeTab?.state.isStreaming ? { preferNewTab: true } : {}) };
    const restoreFocus = options?.source === 'keyboard' || this.historyDropdown?.closest('.claudian-zen');
    const doc = restoreFocus ? this.historyDropdown?.ownerDocument : undefined;
    const previousFocus = doc?.activeElement;
    await this.tabManager?.openConversation(conversationId, openOptions);
    const canRestoreFocus = !!doc && !!previousFocus && doc.hasFocus()
      && (doc.activeElement === previousFocus
        || (!previousFocus.isConnected && doc.activeElement === doc.body));
    this.closeHistoryDropdown();
    const selectedTab = this.tabManager?.getActiveTab();
    if (selectedTab?.conversationId === conversationId) this.readActiveConversation();
    if (canRestoreFocus && selectedTab?.conversationId === conversationId) selectedTab.dom.inputEl.focus();
  }

  private cancelHistoryRendering(): void {
    this.historyRenderAbortController?.abort();
    this.historyRenderAbortController = null;
    this.historyDropdownDirty = true;
  }

  private getHistoryConversationStatus(conversationId: string): HistoryConversationStatus {
    const runtime = this.plugin.conversationRuntimes?.get(conversationId);
    const backgroundTaskCount = runtime?.backgroundTaskCount;
    const activeTab = this.tabManager?.getActiveTab();
    if (activeTab?.conversationId === conversationId) {
      return {
        attention: activeTab.state.attention,
        openState: 'current',
        backgroundTaskCount,
        isRunning: runtime?.isRunning ?? activeTab.state.isStreaming,
        location: 'current-view',
        tabIndex: this.getHistoryTabIndex(activeTab),
      };
    }

    const localTab = this.findTabWithConversation(conversationId);
    if (localTab) {
      return {
        attention: localTab.state.attention,
        openState: 'open',
        backgroundTaskCount,
        isRunning: runtime?.isRunning ?? localTab.state.isStreaming,
        location: 'current-view',
        tabIndex: this.getHistoryTabIndex(localTab),
      };
    }

    const crossViewResult = this.plugin.findConversationAcrossViews(conversationId);
    if (crossViewResult && crossViewResult.view !== this) {
      const crossViewTab = crossViewResult.view.getTabManager()?.getTab(crossViewResult.tabId);
      return {
        attention: crossViewTab?.state.attention,
        openState: 'open',
        backgroundTaskCount,
        isRunning: runtime?.isRunning ?? crossViewTab?.state.isStreaming ?? false,
        location: 'other-view',
      };
    }

    return {
      openState: 'closed',
      backgroundTaskCount,
      isRunning: runtime?.isRunning ?? false,
      attention: runtime?.state.attention,
      location: 'current-view',
    };
  }

  private findTabWithConversation(conversationId: string): TabData | null {
    const tabs = this.tabManager?.getAllTabs() ?? [];
    return tabs.find(tab => tab.conversationId === conversationId) ?? null;
  }

  private getHistoryTabIndex(tab: TabData): number | undefined {
    const index = this.tabManager?.getAllTabs().findIndex(candidate => candidate.id === tab.id) ?? -1;
    return index >= 0 ? index + 1 : undefined;
  }

  // ============================================
  // Event Wiring
  // ============================================

  private dismissFind(): void {
    this.conversationFind?.close(false);
    this.conversationFind = undefined;
  }

  openFind(): boolean {
    const tab = this.getActiveTab();
    if (!tab?.dom.messagesEl || !tab.state.messages.length || !tab.dom.messagesEl.isConnected) return false;
    this.conversationFind ??= new ConversationFind(
      tab.dom.messagesEl,
      () => tab.renderer?.revealAllMessages(),
      () => {
        tab.state.navigationScrollIntent = 'away';
        tab.state.autoScrollEnabled = false;
      },
    );
    this.conversationFind.open();
    return true;
  }

  private wireEventHandlers(): void {
    const activeDocument = this.containerEl.ownerDocument;

    // Document-level click to close dropdowns
    this.registerDomEvent(activeDocument, 'click', (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && !this.backgroundTasksControl?.contains(target)) this.backgroundTasksControl?.close();
      if (target && this.historyDropdown?.contains(target)) {
        return;
      }
      this.closeHistoryDropdown();
    });

    const findShortcut = (e: KeyboardEvent) => {
      if (!e.isComposing && !e.shiftKey && !e.altKey && (e.metaKey || e.ctrlKey)
        && e.key.toLowerCase() === 'f' && this.viewContainerEl?.contains(e.target as Node)
        && !this.historyDropdown?.contains(e.target as Node) && this.openFind()) {
        e.preventDefault();
        e.stopPropagation();
        return false;
      }
    };

    // View-level Shift+Tab cycles the active provider's permission modes.
    this.registerDomEvent(this.viewContainerEl ?? this.containerEl, 'keydown', (e: KeyboardEvent) => {
      if (findShortcut(e) === false) return;
      const targetEl = e.target as Element | null;
      const inNavigableRegion = Boolean(targetEl?.closest?.(
        '[role="menu"], [role="dialog"], [role="listbox"], .claudian-conversation-header, .claudian-input-toolbar, .claudian-follow-up-queue, .claudian-changed-files, .claudian-subagent-transcript, .claudian-model-dropdown, .claudian-permission-menu, .claudian-context-actions-menu, .claudian-context-usage-popover',
      ));
      if (e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing
        && !(e.target && this.backgroundTasksControl?.contains(e.target as Node))
        && !(e.target && this.historyDropdown?.contains(e.target as Node))
        && !inNavigableRegion) {
        const activeTab = this.tabManager?.getActiveTab();
        if (!activeTab) return;
        const permissionToggle = activeTab.ui.permissionToggle;
        if (!permissionToggle?.canCycle?.()) return;
        commitProvisionalTab(activeTab);
        if (permissionToggle.cycleMode?.((mode) => {
          const providerId = getTabProviderId(activeTab, this.plugin);
          const currentMode = ProviderSettingsCoordinator.getProviderSettingsSnapshot(
            this.plugin.settings,
            providerId,
          ).permissionMode as string;
          if (mode === 'plan' && currentMode !== 'plan') {
            activeTab.state.prePlanPermissionMode = currentMode;
          }
          void updatePlanModeUI(activeTab, this.plugin, mode, { syncExecution: true })
            .then(() => {
              if (mode !== 'plan') activeTab.state.prePlanPermissionMode = null;
            })
            .catch((error: unknown) => {
              const activeMode = ProviderSettingsCoordinator.getProviderSettingsSnapshot(
                this.plugin.settings,
                providerId,
              ).permissionMode;
              if (activeMode !== 'plan') activeTab.state.prePlanPermissionMode = null;
              new Notice(error instanceof Error ? error.message : 'Failed to change permission mode.');
            });
        })) e.preventDefault();
      }
    });

    // View scopes are the Obsidian-owned boundary for main-area tab hotkeys.
    // Returning false consumes Escape before Obsidian uses it for pane navigation.
    this.scope = new Scope(this.app.scope);
    this.scope.register(['Mod'], 'f', findShortcut);
    this.scope.register([], 'Escape', (e: KeyboardEvent) => {
      // Obsidian's keymap runs before the native lightbox's DOM listener.
      if ((e.target as Element | null)?.closest?.(NATIVE_IMAGE_LIGHTBOX_SELECTOR)) return;
      const activeTab = this.tabManager?.getActiveTab();
      // Composition owns Escape; consuming it keeps Obsidian from refocusing the note.
      if (e.isComposing || activeTab?.dom?.inputEl?.isComposing?.()) return false;
      if (this.conversationFind?.close()) return false;
      if (activeTab?.controllers.conversationController?.cancelInlineRename()) return false;
      if (activeTab?.controllers.conversationController?.hasBranchPreview) {
        activeTab.controllers.conversationController.cancelBranchPreview();
        return false;
      }
      // Obsidian handles scoped hotkeys before the textarea's keydown listener.
      if (
        !e.defaultPrevented
        && activeTab?.dom?.inputEl
        && !!e.target && activeTab.dom.inputEl.contains(e.target as Node)
        && (activeTab.controllers.inputController?.handleResumeKeydown?.(e)
          || activeTab.ui.slashCommandDropdown?.handleKeydown(e)
          || activeTab.ui.fileContextManager?.handleMentionKeydown(e))
      ) return false;
      if (this.historyDropdown?.hasClass('visible')) {
        this.toggleHistoryDropdown();
        return false;
      }
      if (this.backgroundTasksControl?.close(true)) return false;
      if (!e.defaultPrevented && activeTab?.ui?.promptEdit) {
        activeTab.ui.promptEdit.cancel();
        return false;
      }
      if (!e.defaultPrevented && activeTab?.controllers.conversationController?.backFromSubagentTranscript?.()) {
        e.preventDefault();
        return false;
      }
      if (!e.defaultPrevented) {
        if (activeTab?.state.isStreaming) {
          activeTab.controllers.inputController?.cancelStreaming({ withdrawUnansweredPrompt: true });
        }
      }
      return false;
    });
    this.scope.register(['Mod'], 'Enter', (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const activeTab = this.tabManager?.getActiveTab();
      if (!activeTab) return;
      // Obsidian binds Mod+Enter by default; Mod+Shift+Enter has no default hotkey and reaches the composer.
      if (sendTabInputMessageFromExplicitEnterShortcut(activeTab, this.plugin.settings, e, { requireInputFocus: true })) {
        return false;
      }
    });

    this.eventRefs.push(
      this.plugin.app.vault.on('create', () => this.mentionCacheCoordinator?.markStructureDirty()),
      this.plugin.app.vault.on('delete', () => this.mentionCacheCoordinator?.markStructureDirty()),
      this.plugin.app.vault.on('rename', () => this.mentionCacheCoordinator?.markStructureDirty()),
      this.plugin.app.vault.on('modify', () => this.mentionCacheCoordinator?.markFilesDirty())
    );

    // File open event
    this.registerEvent(
      this.plugin.app.workspace.on('file-open', (file) => {
        if (file) {
          this.handleWorkspaceFileOpen(file);
        }
        this.refreshWelcomeHomeSurface();
      })
    );

    // Metadata changes re-evaluate the auto-linked current note (excluded tags)
    this.registerEvent(
      this.plugin.app.metadataCache.on('changed', (file) => {
        this.handleLinkedNoteMetadataChanged(file);
      })
    );
    this.registerEvent(
      this.plugin.app.metadataCache.on('resolve', (file) => {
        this.handleLinkedNoteMetadataChanged(file);
      })
    );
    this.registerEvent(
      this.plugin.app.metadataCache.on('resolved', () => {
        this.handleLinkedNoteMetadataChanged(null);
      })
    );

    // Click outside to close mention dropdown
    this.registerDomEvent(activeDocument, 'click', (e) => {
      const activeTab = this.tabManager?.getActiveTab();
      if (activeTab) {
        const fcm = activeTab.ui.fileContextManager;
        const target = e.target as Node | null;
        // The add-context action opens the picker during this same click; closing it here
        // would cancel the picker's pending open before the click finishes.
        const opensMentionPicker = Boolean(
          (target as HTMLElement | null)?.closest?.('.claudian-context-action-add-context'),
        );
        if (fcm && target && !opensMentionPicker
          && !fcm.containsElement(target) && target !== activeTab.dom.inputEl) {
          fcm.hideMentionDropdown();
        }
      }
    });
  }

  // ============================================
  // Current tab persistence
  // ============================================

  private async restoreCurrentTab(): Promise<void> {
    if (!this.tabManager) return;

    const persistedState = await this.plugin.storage.getTabManagerState();
    const currentTab = persistedState?.openTabs.find(
      tab => tab.tabId === persistedState.activeTabId,
    );
    if (currentTab) {
      await this.tabManager.createTab(currentTab.conversationId, currentTab.tabId);
    } else {
      await this.tabManager.createTab();
    }
    if (!this.plugin.storage.composerDrafts) return;
    try {
      const draftTabs = await this.plugin.storage.composerDrafts.listTabDrafts();
      for (const id of draftTabs) {
        if (id === currentTab?.tabId) continue;
        const registry = this.plugin.conversationRuntimes;
        const runtime = registry?.getByRuntimeId(id);
        // A layout change can leave an unsent draft alive without a pane.
        if (runtime && (runtime.conversationId || runtime.lifecycleState === 'closing'
          || registry.getAttachment(id))) continue;
        await this.tabManager.createTab(null, id, { activate: false });
      }
    } catch {
      new Notice(t('chat.errors.draftPersistence'));
    }
  }

  private persistCurrentTabState(): void {
    const state = this.getPersistedCurrentTabState();
    if (state) this.tabStatePersistence?.update(state);
  }

  getPersistedCurrentTabState(): AppTabManagerState | null {
    const activeTab = this.tabManager?.getActiveTab();
    if (!activeTab) return null;

    return {
      openTabs: [{
        tabId: activeTab.id,
        conversationId: activeTab.conversationId,
      }],
      activeTabId: activeTab.id,
    };
  }

  /** Flushes the current tab identity before view or plugin shutdown. */
  async flushCurrentTabState(): Promise<void> {
    const state = this.getPersistedCurrentTabState();
    if (!state || !this.tabStatePersistence) return;
    this.tabStatePersistence.update(state);
    await this.tabStatePersistence.flush();
  }

  // ============================================
  // Public API
  // ============================================

  /** Gets the currently active tab. */
  getActiveTab(): TabData | null {
    return this.tabManager?.getActiveTab() ?? null;
  }

  /** Focuses the active tab's composer. */
  focusActiveInput(): void {
    this.tabManager?.getActiveTab()?.dom.inputEl.focus();
  }

  /** Appends text to the active composer without sending it. */
  appendToActiveInput(text: string): boolean {
    const activeTab = this.tabManager?.getActiveTab();
    const inputEl = activeTab?.dom.inputEl;
    if (!inputEl || !text) return false;

    commitProvisionalTab(activeTab);

    const currentValue = inputEl.value;
    const separator = currentValue && !/\s$/.test(currentValue) ? ' ' : '';
    inputEl.value = `${currentValue}${separator}${text}`;

    const cursorPosition = inputEl.value.length;
    inputEl.selectionStart = cursorPosition;
    inputEl.selectionEnd = cursorPosition;

    const EventConstructor = inputEl.ownerDocument.defaultView?.Event ?? Event;
    inputEl.dispatchEvent(new EventConstructor('input', { bubbles: true }));
    inputEl.focus();
    return true;
  }

  notifyConversationListChanged(): void {
    // Title generation can finish while the first response is still streaming.
    // Keep the detail header in sync even when history rendering is deferred.
    this.updateConversationHeaders();
    this.refreshWelcomeHomeSurface();
    this.historyDropdownDirty = true;
    if (this.hasActiveStreamingOrBackgroundWork()) {
      if (this.pendingHistorySurfaceUpdate) {
        cancelScheduledAnimationFrame(this.pendingHistorySurfaceUpdate);
        this.pendingHistorySurfaceUpdate = null;
      }
      return;
    }
    this.scheduleHistorySurfaceUpdate();
  }

  /** Refreshes the active home list, whose conversations are supplied lazily. */
  private refreshWelcomeHomeSurface(): void {
    const activeTab = this.tabManager?.getActiveTab?.();
    if (!activeTab || activeTab.state.messages?.length !== 0) return;
    refreshWelcomeContent(activeTab.dom.welcomeEl);
  }

  private notifyConversationNavigationChanged(): void {
    this.updateHistoryDropdown();
    for (const view of this.plugin.getAllViews()) {
      if (view !== this) {
        view.notifyConversationListChanged();
      }
    }
  }

  private notifyConversationRuntimeStateChanged(): void {
    this.refreshConversationRuntimeState();
    for (const view of this.plugin.getAllViews()) {
      if (view !== this) {
        view.refreshConversationRuntimeState();
      }
    }
  }

  /** Refreshes runtime status surfaces immediately without waiting for list debounce. */
  refreshConversationRuntimeState(): void {
    this.updateConversationHeaders();
    this.refreshWelcomeHomeSurface();
    if (this.pendingHistorySurfaceUpdate) {
      cancelScheduledAnimationFrame(this.pendingHistorySurfaceUpdate);
      this.pendingHistorySurfaceUpdate = null;
    }
    this.updateHistoryDropdown();
  }

  /** Gets the tab manager. */
  getTabManager(): TabManager | null {
    return this.tabManager;
  }

  /** Gets shared view controls that should preserve active tab selection context. */
  getSharedSelectionFocusScopeEls(): HTMLElement[] {
    return [
      this.inputNavRowHostEl,
    ].filter((el): el is HTMLElement => el !== null);
  }
}
