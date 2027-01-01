import { Menu, Notice, setIcon } from 'obsidian';

import type { ConversationUpdate } from '@/core/types/chat';
import { PromptFamilies } from '@/core/types/PromptFamilies';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { PromptVersions } from '@/features/chat/PromptVersions';

import type {
  ChatRewindConflict,
  ChatRewindMode,
  ChatRewindResult,
} from '../../../core/execution';
import { resolveProviderCustomContextLimit } from '../../../core/providers/modelSelection';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import type { TitleGenerationService } from '../../../core/providers/types';
import type {
  ChatMessage,
  Conversation,
  ConversationMeta,
  ConversationSelections,
  ProviderId,
  UsageInfo,
} from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { createProviderIconSvg } from '../../../shared/icons';
import { confirm } from '../../../shared/modals/ConfirmModal';
import { extractUserDisplayContent } from '../../../utils/context';
import type { ChatExecutionCoordinator } from '../execution/ChatExecutionCoordinator';
import {
  isTerminalSubagentTranscriptStatus,
  OPEN_SUBAGENT_TRANSCRIPT_EVENT,
  type OpenSubagentTranscriptDetail,
  type SubagentTranscriptStatus,
} from '../OpenSubagentTranscriptEvent';
import { cleanupThinkingBlock } from '../rendering/ThinkingBlockRenderer';
import {
  createWelcomeElement,
  renderWelcomeContent,
  unmountWelcomeContent,
  type WelcomeHomeOptions,
  type WelcomeProviderSummary,
} from '../rendering/WelcomeRenderer';
import { findRewindContext } from '../rewind';
import type { SubagentManager } from '../services/SubagentManager';
import type { HistoryOrganizer } from '../session-manager/HistoryOrganizer';
import { projectBranchTree, projectHistory } from '../session-manager/HistoryProjection';
import {
  buildHistoryRenderKey,
  HistoryViewport,
} from '../session-manager/HistoryViewport';
import type { ConversationMetadataContext } from '../sessions/RuntimeContext';
import type { MessagePresentation } from '../sessions/RuntimeMessagePresentation';
import type { ChatState } from '../state/ChatState';
import type { TabAttention } from '../state/types';
import { ConversationBranchesModal } from '../ui/ConversationBranchesModal';
import type { FileContextManager } from '../ui/FileContext';
import { type FinishedSubagent, recordedAgentMessages } from '../ui/FinishedSubagents';
import type { ImageContextManager } from '../ui/ImageContext';
import type { ExternalContextSelector, McpServerSelector } from '../ui/InputToolbar';
import type { ScopePreview } from '../ui/ScopePreview';
import type { StatusPanel } from '../ui/StatusPanel';
import { SubagentTranscriptPanel } from '../ui/SubagentTranscriptPanel';
import { formatActivity } from '../utils/formatActivity';
import { recalculateUsageForModel } from '../utils/usageInfo';
import { generateConversationTitle } from './generateConversationTitle';

function runConversationAction(action: () => Promise<void>, failureMessage: string): void {
  void action().catch(() => {
    new Notice(failureMessage);
  });
}

const MAX_REWIND_CONFLICT_PATHS = 5;
/** Maximum delay for coalescing progress-only persistence. */
const PROGRESS_SAVE_DELAY_MS = 1_000;

/** Poll interval for refreshing a running subagent's transcript overlay. */
const SUBAGENT_TRANSCRIPT_REFRESH_MS = 1500;

export type RestoredComposerMessage = Pick<ChatMessage, 'content' | 'images'> & {
  contextFiles?: readonly string[];
};

function buildRewindConflictConfirmation(conflicts: readonly ChatRewindConflict[]): string {
  const visiblePaths = conflicts
    .slice(0, MAX_REWIND_CONFLICT_PATHS)
    .map(conflict => `- ${conflict.path}`);
  const omitted = conflicts.length - visiblePaths.length;
  if (omitted > 0) visiblePaths.push(`- +${omitted} more`);
  return t('chat.rewind.confirmMessageConflicts', {
    count: conflicts.length,
    files: visiblePaths.join('\n'),
  });
}

export interface ConversationCallbacks {
  onNewConversation?: () => void;
  onConversationLoaded?: () => void;
  onConversationSwitched?: () => void;
}

export interface ConversationControllerDeps {
  plugin: ChatFeatureHost;
  state: ChatState;
  renderer: MessagePresentation;
  subagentManager: SubagentManager;
  getHistoryDropdown: () => HTMLElement | null;
  getWelcomeEl: () => HTMLElement | null;
  setWelcomeEl: (el: HTMLElement | null) => void;
  getMessagesEl: () => HTMLElement | null;
  getInputEl: () => Pick<HTMLTextAreaElement, 'value' | 'focus'>;
  isEditingPrompt?: () => boolean;
  restoreMessageToComposer?: (message: RestoredComposerMessage) => void;
  getMetadataContext?: () => ConversationMetadataContext;
  getFileContextManager: () => FileContextManager | null;
  getImageContextManager: () => ImageContextManager | null;
  getMcpServerSelector: () => McpServerSelector | null;
  getExternalContextSelector: () => ExternalContextSelector | null;
  getScopePreview?: () => ScopePreview | null;
  clearQueuedMessage: () => void;
  hasFollowUpPersistence?: () => boolean;
  getTitleGenerationService: () => TitleGenerationService | null;
  getStatusPanel: () => StatusPanel | null;
  getExecutionCoordinator: () => ChatExecutionCoordinator | null;
  ensureExecutionInitialized?: () => Promise<boolean>;
  getProviderId?: () => ProviderId;
  getWelcomeProviderSummary?: () => WelcomeProviderSummary;
  getWelcomeHomeOptions?: () => WelcomeHomeOptions | undefined;
  getSelectedModel?: () => string | null;
  getConversationSelections?: () => ConversationSelections;
  getInitialUsage?: (providerId: ProviderId, model: string) => UsageInfo | null;
  ensureExecutionForConversation?: (conversation: Conversation | null) => Promise<void>;
  dismissPendingInlinePrompts?: () => void;
  awaitBackgroundWork?: () => Promise<void>;
  /** Notifies the runtime after Claudian persists its own turn so native history checks do not treat it as an external edit. */
  onConversationSaved?: () => void;
  /** True once the owning tab has begun teardown. */
  isDisposed?: () => boolean;
  /**
   * Resolves the provider session that owns async subagent sidecars for the
   * current conversation. Invoked when a transcript opens so the panel pins
   * that session instead of re-resolving against later (resumed/forked)
   * sessions on every poll.
   */
  resolveTranscriptProviderSessionId?: () => string | null;
  /** Loads the read-only transcript of one async subagent; optional. */
  loadSubagentConversation?: (request: {
    subagentId: string;
    /** Provider session to read the sidecar from; otherwise resolved live. */
    providerSessionId?: string;
  }) => Promise<ChatMessage[] | null>;
}

interface TranscriptPage {
  positionKey?: string;
  description?: string;
  status: SubagentTranscriptStatus;
  read: () => Promise<ChatMessage[] | null>;
  readStatus: () => SubagentTranscriptStatus | undefined;
  hideUnknownStatus: boolean;
  agentId?: string;
  providerSessionId?: string | null;
  messages?: ChatMessage[];
  scrollTop?: number;
  onReturn?: () => void;
}

type SaveOptions = {
  resumeAtMessageId?: string;
  resetProviderSession?: boolean;
};

export type HistoryConversationOpenState = 'closed' | 'open' | 'current';

export type HistoryConversationStatus = {
  openState: HistoryConversationOpenState;
  isRunning: boolean;
  backgroundTaskCount?: number;
  attention?: TabAttention;
  location?: 'current-view' | 'other-view';
  tabIndex?: number;
};

type HistoryAttentionDotState = 'needs-you' | 'done' | 'error' | 'background';

/** The dot a history row shows for unfinished attention. */
function readHistoryAttentionDot(
  status: HistoryConversationStatus,
): { state: HistoryAttentionDotState; label: string } | null {
  const attention = status.attention;
  if (attention?.kind === 'action-required') {
    return { state: 'needs-you', label: t('chat.history.awaitingInput') };
  }
  if (!status.isRunning && attention?.outcome !== 'error' && status.backgroundTaskCount) {
    return { state: 'background', label: t('chat.backgroundTasks.count', { count: status.backgroundTaskCount }) };
  }
  if (attention?.kind === 'review') {
    return attention.outcome === 'error'
      ? { state: 'error', label: t('chat.history.failedResult') }
      : { state: 'done', label: t('chat.history.unreviewedResult') };
  }
  return null;
}

type HistoryRenderOptions = {
  organizer?: HistoryOrganizer;
  onSelectConversation: (id: string, options?: { source: 'keyboard' }) => Promise<void>;
  getConversationOpenState?: (id: string) => HistoryConversationOpenState;
  getConversationStatus?: (id: string) => HistoryConversationStatus;
  onRerender: () => void;
  signal?: AbortSignal;
  pageSize?: number;
  visibleCount?: number;
  showOpenStateActions?: boolean;
  showOpenStateLabels?: boolean;
  preserveListState?: boolean;
  sessionScope?: 'active' | 'archived';
  sessionActionMode?: 'active' | 'archived' | 'mixed';
  historyHeaderLabel?: string;
  showHistoryHeader?: boolean;
  /** Hides current/open tab styling while retaining the underlying status. */
  showOpenStateIndicators?: boolean;
  allowConversationSelection?: boolean;
  searchQuery?: string;
  onStopConversation?: (id: string) => Promise<void>;
  onSetConversationUnread?: (id: string, unread: boolean) => Promise<void>;
  onSetConversationPinned?: (id: string, isPinned: boolean) => Promise<void>;
  onSetConversationArchived?: (id: string, isArchived: boolean) => Promise<void>;
  onBeforeRestoreListState?: (container: HTMLElement) => void;
  getFocusFallback?: () => HTMLElement | null;
  onRequestInlineRename?: (request: {
    beginRename: (item: HTMLElement) => void;
    conversationId: string;
  }) => void;
};

type HistorySurfaceRenderOptions = Omit<HistoryRenderOptions, 'onRerender'> & {
  onRerender?: () => void;
};

function appendHighlightedHistoryTitle(
  titleEl: HTMLElement,
  title: string,
  searchTerms: string[],
): void {
  const terms = [...new Set(searchTerms)].sort((left, right) => right.length - left.length);
  if (terms.length === 0) {
    titleEl.textContent = title;
    return;
  }

  const expression = new RegExp(
    terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'),
    'gi',
  );
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = expression.exec(title)) !== null) {
    if (match.index > cursor) {
      titleEl.createSpan({ text: title.slice(cursor, match.index) });
    }
    titleEl.createSpan({ cls: 'claudian-history-search-match', text: match[0] });
    cursor = match.index + match[0].length;
  }

  if (cursor < title.length) {
    titleEl.createSpan({ text: title.slice(cursor) });
  }
}

export class ConversationController {
  private activeInlineRename: {
    cancel: () => void;
    conversationId: string;
    input: HTMLInputElement;
  } | null = null;
  private movingInlineRename = false;
  private deps: ConversationControllerDeps;
  private callbacks: ConversationCallbacks;
  private branchPreview: { conversationId: string; message: ChatMessage; draft: { content: string; images?: ChatMessage['images'] }; scrollTop: number } | null = null;
  private branchRecoveryRequired = false;
  private readonly historyViewport = new HistoryViewport();
  private subagentTranscriptPanel: SubagentTranscriptPanel | null = null;
  private subagentTranscriptRefreshTimer: number | null = null;
  private transcriptPage: TranscriptPage | null = null;
  private readonly transcriptPositions = new Map<string, number>();
  private readonly transcriptParents: TranscriptPage[] = [];
  private subagentTranscriptHasMessages = false;
  private subagentTranscriptOpenSeq = 0;
  private subagentTranscriptBinding: { messagesEl: HTMLElement } | null = null;
  private pendingProgressSave: { supersede: () => void } | null = null;

  constructor(deps: ConversationControllerDeps, callbacks: ConversationCallbacks = {}) {
    this.deps = deps;
    this.callbacks = callbacks;
    this.attachPresentation();
  }

  /** Binds transcript UI to the current surface; old cleanup cannot detach its replacement. */
  attachPresentation(): () => void {
    this.detachPresentation();
    const messagesEl = this.deps.getMessagesEl();
    if (!messagesEl) return () => undefined;
    messagesEl.toggleClass('claudian-no-subagent-transcript', !this.deps.loadSubagentConversation);
    messagesEl.addEventListener?.(OPEN_SUBAGENT_TRANSCRIPT_EVENT, this.handleSubagentTranscriptOpenEvent);
    const binding = { messagesEl };
    this.subagentTranscriptBinding = binding;
    return () => { if (this.subagentTranscriptBinding === binding) this.detachPresentation(); };
  }

  detachPresentation(): void {
    this.subagentTranscriptBinding?.messagesEl.removeEventListener?.(
      OPEN_SUBAGENT_TRANSCRIPT_EVENT, this.handleSubagentTranscriptOpenEvent,
    );
    this.subagentTranscriptBinding = null;
    this.closeSubagentTranscript();
    this.subagentTranscriptPanel?.destroy();
    this.subagentTranscriptPanel = null;
  }

  private readonly handleSubagentTranscriptOpenEvent = (event: Event): void => {
    if (this.deps.isDisposed?.()) return;
    const detail = (event as CustomEvent<OpenSubagentTranscriptDetail>).detail;
    if (!detail?.taskToolId) return;
    void this.openSubagentTranscript(detail);
  };

  async openFinishedSubagent(entry: FinishedSubagent): Promise<void> {
    const { agentId, status, description } = entry;
    const load = this.deps.loadSubagentConversation;
    const providerSessionId = this.deps.resolveTranscriptProviderSessionId?.();
    await this.openTranscript(description, status, async () => {
      if (agentId && load) {
        const history = await load({ subagentId: agentId, ...(providerSessionId ? { providerSessionId } : {}) })
          .catch(() => null);
        if (history?.length) return history;
      }
      const recorded = recordedAgentMessages(entry);
      return recorded.length ? recorded : null;
    }, () => status, false, { agentId, providerSessionId, taskId: entry.key });
  }

  private getExecutionCoordinator(): ChatExecutionCoordinator | null {
    return this.deps.getExecutionCoordinator();
  }

  // ============================================
  // Subagent Transcript View
  // ============================================

  /**
   * Opens a read-only drawer alongside the live conversation.
   */
  async openSubagentTranscript(
    detail: OpenSubagentTranscriptDetail,
    isBackgroundTaskRunning?: () => boolean,
    onReturn?: () => void,
  ): Promise<void> {
    await this.openAgentPage(detail, null, isBackgroundTaskRunning, onReturn);
  }

  private async openAgentPage(
    detail: OpenSubagentTranscriptDetail,
    parent: TranscriptPage | null,
    isBackgroundTaskRunning?: () => boolean,
    onReturn?: () => void,
  ): Promise<void> {
    const { agentId, taskToolId, description, status = 'running' } = detail;
    const load = this.deps.loadSubagentConversation;
    if (!agentId || !load) return;
    if (parent && (parent.agentId === agentId || this.transcriptParents.some(page => page.agentId === agentId))) return;
    const providerSessionId = parent ? parent.providerSessionId : this.deps.resolveTranscriptProviderSessionId?.();
    await this.openTranscript(
      description,
      status,
      () => load({ subagentId: agentId, ...(providerSessionId ? { providerSessionId } : {}) }),
      () => {
        if (status !== 'running') return status;
        // A nested task id is not an id in the main conversation's live task registry.
        if (parent) return undefined;
        const runtimeStatus = this.deps.subagentManager.getByTaskId?.(taskToolId)?.asyncStatus;
        if (isTerminalSubagentTranscriptStatus(runtimeStatus)) return runtimeStatus;
        if (runtimeStatus === 'pending' || runtimeStatus === 'running' || isBackgroundTaskRunning?.()) return 'running';
        return undefined;
      },
      Boolean(isBackgroundTaskRunning || parent),
      { agentId, providerSessionId, parent, onReturn },
    );
  }

  async openBackgroundTaskTranscript(
    description: string,
    read: () => Promise<ChatMessage[] | null>,
    isRunning: () => boolean,
    onReturn?: () => void,
    taskId?: string,
  ): Promise<void> {
    await this.openTranscript(description, 'running', read, () => isRunning() ? 'running' : undefined, true, { onReturn, taskId });
  }

  private async openTranscript(
    description: string | undefined,
    status: SubagentTranscriptStatus,
    read: () => Promise<ChatMessage[] | null>,
    readStatus: () => SubagentTranscriptStatus | undefined,
    hideUnknownStatus: boolean,
    link?: { taskId?: string; agentId?: string; providerSessionId?: string | null; parent?: TranscriptPage | null; onReturn?: () => void },
  ): Promise<void> {
    if (this.deps.isDisposed?.()) return;
    this.rememberTranscriptPosition();
    if (link?.parent) {
      this.transcriptParents.push(link.parent);
    } else {
      this.transcriptParents.length = 0;
    }
    const identity = link?.agentId ?? link?.taskId;
    const positionKey = identity && JSON.stringify([
      this.deps.state.currentConversationId, link?.providerSessionId, link?.agentId ? 'agent' : 'task', identity,
    ]);
    await this.showTranscriptPage({
      description, status, read, readStatus, hideUnknownStatus, positionKey,
      scrollTop: positionKey ? this.transcriptPositions.get(positionKey) : undefined,
      agentId: link?.agentId, providerSessionId: link?.providerSessionId, onReturn: link?.onReturn,
    });
  }

  private rememberTranscriptPosition(): void {
    const page = this.transcriptPage;
    if (!page?.messages?.length || !this.subagentTranscriptPanel) return;
    page.scrollTop = this.subagentTranscriptPanel.getScrollTop();
    if (!page.positionKey) return;
    this.transcriptPositions.delete(page.positionKey);
    this.transcriptPositions.set(page.positionKey, page.scrollTop);
    if (this.transcriptPositions.size > 40) {
      const oldest = this.transcriptPositions.keys().next().value;
      if (oldest) this.transcriptPositions.delete(oldest);
    }
  }

  private async showTranscriptPage(page: TranscriptPage): Promise<void> {
    const panel = this.ensureSubagentTranscriptPanel();
    if (!panel) return;
    const openSeq = ++this.subagentTranscriptOpenSeq;
    this.clearSubagentTranscriptRefresh();
    this.transcriptPage = page;
    this.subagentTranscriptHasMessages = Boolean(page.messages?.length);
    panel.setBackHandler(() => this.backFromSubagentTranscript());
    panel.setDismissHandler(() => this.closeSubagentTranscript());
    panel.open({ description: page.description || t('chat.subagentTranscript.title'), status: page.status });
    panel.renderMessages(page.messages ?? []);
    panel.restorePosition(page.messages?.length ? page.scrollTop ?? 0 : 0);
    if (page.messages?.length && page.status !== 'running') return;
    await this.refreshSubagentTranscript(openSeq, page.hideUnknownStatus);
  }

  backFromSubagentTranscript(): boolean {
    if (!this.transcriptPage) return false;
    if (this.subagentTranscriptPanel?.cancelResize()) return true;
    const parent = this.transcriptParents.pop();
    if (parent) {
      this.rememberTranscriptPosition();
      void this.showTranscriptPage(parent);
    } else {
      const onReturn = this.transcriptPage.onReturn;
      this.closeSubagentTranscript();
      onReturn?.();
    }
    return true;
  }

  /** Closes the subagent transcript overlay and stops any live refresh. */
  closeSubagentTranscript(): void {
    this.rememberTranscriptPosition();
    this.subagentTranscriptOpenSeq++;
    this.clearSubagentTranscriptRefresh();
    this.subagentTranscriptPanel?.close();
    this.transcriptPage = null;
    this.transcriptParents.length = 0;
  }

  /** True while the subagent transcript overlay is visible. */
  isSubagentTranscriptOpen(): boolean {
    return this.subagentTranscriptPanel?.isOpen() ?? false;
  }

  private ensureSubagentTranscriptPanel(): SubagentTranscriptPanel | null {
    if (!this.subagentTranscriptPanel) {
      const messagesEl = this.deps.getMessagesEl();
      const hostEl = messagesEl?.parentElement ?? messagesEl;
      if (!hostEl || typeof hostEl.createDiv !== 'function') return null;
      this.subagentTranscriptPanel = new SubagentTranscriptPanel(hostEl, this.deps.loadSubagentConversation
        ? detail => {
          const parent = this.transcriptPage;
          if (parent) void this.openAgentPage(detail, parent);
        }
        : undefined);
      this.configureSubagentTranscriptRenderer();
    }
    return this.subagentTranscriptPanel;
  }

  /**
   * Delegates transcript entry rendering to the shared stored-message pipeline
   * using the same stored-message pipeline as the main conversation. The panel
   * keeps its plain-text fallback when that renderer is not available.
   */
  private configureSubagentTranscriptRenderer(): void {
    const panel = this.subagentTranscriptPanel;
    if (!panel) return;
    const renderer = this.deps.renderer;
    if (typeof renderer.renderMessagesInto !== 'function') return;

    panel.setMessageRenderer((containerEl, messages) => {
      renderer.renderMessagesInto(containerEl, messages, {
        // A subagent transcript often contains many short tool-only turns.
        // Collapsing each one produces a wall of indistinguishable
        // "Completed" disclosures instead of the actual running history.
        collapseCompletedWork: false,
      });
    });
  }

  private async refreshSubagentTranscript(openSeq: number, hideUnknownStatus: boolean, finalRead = false): Promise<void> {
    const panel = this.subagentTranscriptPanel;
    const page = this.transcriptPage;
    if (!panel?.isOpen() || !page || this.deps.isDisposed?.()) return;

    const wasRunning = hideUnknownStatus && !finalRead && page.readStatus() === 'running';
    const messages = await Promise.resolve().then(page.read).catch(() => null);
    if (this.deps.isDisposed?.() || !panel.isOpen() || openSeq !== this.subagentTranscriptOpenSeq) return;
    if (messages && (messages.length > 0 || !this.subagentTranscriptHasMessages)) {
      page.messages = messages;
      panel.renderMessages(messages);
      if (!this.subagentTranscriptHasMessages && messages.length && page.scrollTop !== undefined) {
        panel.restorePosition(page.scrollTop, false);
      }
      this.subagentTranscriptHasMessages = messages.length > 0;
    } else if (!this.subagentTranscriptHasMessages) {
      panel.showUnavailable();
    }

    const status = page.readStatus();
    if (wasRunning && status !== 'running') {
      await this.refreshSubagentTranscript(openSeq, hideUnknownStatus, true);
      return;
    }
    if (status) panel.setStatus(status);
    else if (hideUnknownStatus) panel.hideStatus();
    if (status !== 'running') return;
    this.subagentTranscriptRefreshTimer = window.setTimeout(() => {
      this.subagentTranscriptRefreshTimer = null;
      void this.refreshSubagentTranscript(openSeq, hideUnknownStatus);
    }, SUBAGENT_TRANSCRIPT_REFRESH_MS);
  }

  private clearSubagentTranscriptRefresh(): void {
    if (this.subagentTranscriptRefreshTimer !== null) {
      window.clearTimeout(this.subagentTranscriptRefreshTimer);
      this.subagentTranscriptRefreshTimer = null;
    }
  }

  // ============================================
  // Conversation Lifecycle
  // ============================================

  /**
   * Resets to entry point state (New Chat).
   *
   * Entry point is a blank UI state - no conversation is created until the
   * first message is sent. This prevents empty conversations cluttering history.
   */
  async createNew(options: { force?: boolean } = {}): Promise<void> {
    if (this.deps.isDisposed?.()) return;
    const { plugin, state, subagentManager } = this.deps;
    const force = !!options.force;
    const isCancellingForegroundTurn = force && state.isStreaming;
    if (state.isStreaming && !force) return;
    if (state.isRewinding) return;
    if (state.isCreatingConversation) return;
    if (state.isSwitchingConversation) return;

    this.cancelBranchPreview();

    // Set flag to block message sending during reset
    state.isCreatingConversation = true;

    try {
      this.deps.dismissPendingInlinePrompts?.();
      this.closeSubagentTranscript();

      if (isCancellingForegroundTurn) {
        state.cancelRequested = true;
        state.bumpStreamGeneration();
        this.getExecutionCoordinator()?.cancel();
      }

      if (this.deps.awaitBackgroundWork) {
        await this.deps.awaitBackgroundWork();
      }

      subagentManager.orphanAllActive();

      // Persist terminalized background tasks before clearing their runtime state.
      if (state.currentConversationId && state.messages.length > 0) {
        await this.save(isCancellingForegroundTurn);
      }

      subagentManager.clear();

      // Clear streaming state and related DOM references
      cleanupThinkingBlock(state.currentThinkingState);
      state.currentContentEl = null;
      state.currentTextEl = null;
      state.response.reset();
      state.currentThinkingState = null;
      state.toolCallElements.clear();
      state.writeEditStates.clear();
      state.isStreaming = false;

      // Reset to entry point state - no conversation created yet
      this.branchPreview = null;
      this.branchRecoveryRequired = false;
      state.currentConversationId = null;
      state.clearMessages();
      state.usage = null;
      state.currentTodos = null;
      state.pendingNewSessionPlan = null;
      state.planFilePath = null;
      state.prePlanPermissionMode = null;
      state.autoScrollEnabled = plugin.settings.enableAutoScroll ?? true;
      state.hasPendingConversationSave = false;

      await this.getExecutionCoordinator()?.bindConversation(null);

      const messagesEl = this.deps.getMessagesEl();
      if (messagesEl) {
        unmountWelcomeContent(messagesEl);
        messagesEl.empty();
        this.deps.setWelcomeEl(createWelcomeElement(messagesEl, this.getGreeting(),
          this.deps.getWelcomeProviderSummary?.(), this.deps.getWelcomeHomeOptions?.()));
      }

      // Remount StatusPanel to restore state for new conversation
      this.deps.getStatusPanel()?.remount();

      this.deps.getInputEl().value = '';

      const fileCtx = this.deps.getFileContextManager();
      fileCtx?.resetForNewConversation();
      fileCtx?.autoAttachActiveFile();

      this.deps.getImageContextManager()?.clearImages();
      this.deps.getMcpServerSelector()?.clearEnabled();
      // Pass current settings to ensure we have the most up-to-date persistent paths
      this.deps.getExternalContextSelector()?.clearExternalContexts(
        plugin.settings.persistentExternalContextPaths || []
      );
      this.syncScopePreview();
      this.deps.clearQueuedMessage();

      this.callbacks.onNewConversation?.();
    } finally {
      state.isCreatingConversation = false;
    }
  }

  /**
   * Loads the current tab conversation, or starts at entry point if none.
   *
   * Entry point (no conversation) shows welcome screen without
   * creating a conversation. Conversation is created lazily on first message.
   */
  async loadActive(): Promise<void> {
    const { plugin, state, renderer } = this.deps;
    this.closeSubagentTranscript();

    const conversationId = state.currentConversationId;
    const conversation = conversationId ? await plugin.getConversationById(conversationId) : null;

    // No active conversation - start at entry point
    if (!conversation) {
      this.branchPreview = null;
      this.branchRecoveryRequired = false;
      state.currentConversationId = null;
      state.clearMessages();
      state.usage = null;
      state.currentTodos = null;
      state.pendingNewSessionPlan = null;
      state.planFilePath = null;
      state.prePlanPermissionMode = null;
      state.autoScrollEnabled = plugin.settings.enableAutoScroll ?? true;
      state.hasPendingConversationSave = false;

      await this.getExecutionCoordinator()?.bindConversation(null);

      const fileCtx = this.deps.getFileContextManager();
      fileCtx?.resetForNewConversation();
      fileCtx?.autoAttachActiveFile();

      // Initialize external contexts with persistent paths from settings
      this.deps.getExternalContextSelector()?.clearExternalContexts(
        plugin.settings.persistentExternalContextPaths || []
      );
      this.syncScopePreview();

      this.deps.getMcpServerSelector()?.clearEnabled();

      const welcomeEl = renderer.renderMessages(
        [],
        () => this.getGreeting()
      );
      this.deps.setWelcomeEl(welcomeEl);
      this.updateWelcomeVisibility();

      this.callbacks.onConversationLoaded?.();
      return;
    }

    await this.deps.ensureExecutionForConversation?.(conversation);
    this.restoreConversation(conversation, { autoAttachFile: true });
    this.updateWelcomeVisibility();

    this.callbacks.onConversationLoaded?.();
  }

  /** Switches to a different conversation. */
  async switchTo(id: string, options?: { preserveComposer?: boolean }): Promise<void> {
    const { plugin, state, subagentManager } = this.deps;

    if (this.deps.isDisposed?.()) return;
    if (id === state.currentConversationId) return;
    if (state.isStreaming) return;
    if (state.isRewinding) return;
    if (state.isSwitchingConversation) return;
    if (state.isCreatingConversation) return;

    this.cancelBranchPreview();

    state.isSwitchingConversation = true;

    try {
      this.deps.dismissPendingInlinePrompts?.();
      if (this.deps.awaitBackgroundWork) {
        await this.deps.awaitBackgroundWork();
      }
      if (this.deps.isDisposed?.()) return;
      subagentManager.orphanAllActive();
      await this.save();
      if (this.deps.isDisposed?.()) return;

      subagentManager.clear();

      const conversation = await plugin.switchConversation(id);
      if (!conversation || this.deps.isDisposed?.()) {
        return;
      }

      const executionBindingChange = this.deps.ensureExecutionForConversation?.(conversation);

      if (!options?.preserveComposer) this.deps.getInputEl().value = '';
      if (!this.deps.hasFollowUpPersistence?.()) this.deps.clearQueuedMessage();

      this.restoreConversation(conversation);
      this.deps.getHistoryDropdown()?.removeClass('visible');
      this.updateWelcomeVisibility();

      await executionBindingChange;
      if (this.deps.isDisposed?.()) return;
    } finally {
      state.isSwitchingConversation = false;
    }
    this.callbacks.onConversationSwitched?.();
  }

  private wouldDetachVersion(index: number): boolean {
    const { state, plugin } = this.deps;
    return !!state.currentConversationId && new PromptVersions(plugin.getConversationList(), state.currentConversationId)
      .protectsPrefix(state.messages, index);
  }

  async rewind(
    userMessageId: string,
    mode: ChatRewindMode = 'code-and-conversation',
  ): Promise<boolean> {
    if (this.deps.isEditingPrompt?.()) {
      new Notice(t('chat.branching.finishEdit'));
      return false;
    }
    const { plugin, state } = this.deps;

    if (state.isRewinding) {
      new Notice(t('chat.rewind.inProgress'));
      return false;
    }
    if (state.isStreaming) {
      new Notice(t('chat.rewind.unavailableStreaming'));
      return false;
    }

    const msgs = state.messages;
    const userIdx = msgs.findIndex(m => m.id === userMessageId);
    if (userIdx === -1) {
      new Notice(t('chat.rewind.failed', { error: 'Message not found' }));
      return false;
    }
    if (this.wouldDetachVersion(userIdx)) {
      new Notice(t('chat.branching.protectedTurn'));
      return false;
    }
    const userMsg = msgs[userIdx];
    if (!userMsg.userMessageId) {
      new Notice(t('chat.rewind.unavailableNoUuid'));
      return false;
    }

    const rewindCtx = findRewindContext(msgs, userIdx);
    if (!rewindCtx.hasResponse) {
      new Notice(t('chat.rewind.unavailableNoUuid'));
      return false;
    }
    const prevAssistantUuid = rewindCtx.prevAssistantUuid;

    const conversationId = state.currentConversationId;
    const isTargetCurrent = (): boolean => {
      if (state.currentConversationId !== conversationId) return false;
      const currentMessages = state.messages;
      const currentUserIdx = currentMessages.findIndex(message => message.id === userMessageId);
      if (currentUserIdx < 0 || this.wouldDetachVersion(currentUserIdx)) return false;
      const currentUser = currentMessages[currentUserIdx];
      if (currentUser.userMessageId !== userMsg.userMessageId) return false;
      const currentContext = findRewindContext(currentMessages, currentUserIdx);
      return currentContext.hasResponse
        && currentContext.prevAssistantUuid === prevAssistantUuid;
    };

    state.isRewinding = true;
    try {
      if (this.deps.ensureExecutionInitialized) {
        let initialized = false;
        try {
          initialized = await this.deps.ensureExecutionInitialized();
        } catch (e) {
          new Notice(t('chat.rewind.failed', {
            error: e instanceof Error ? e.message : 'Failed to initialize agent service',
          }));
          return false;
        }
        if (this.deps.isDisposed?.()) return false;
        if (!initialized) {
          new Notice(t('chat.rewind.failed', { error: 'Agent service not available' }));
          return false;
        }
      }

      const coordinator = this.getExecutionCoordinator();
      if (!coordinator) {
        new Notice(t('chat.rewind.failed', { error: 'Agent execution not available' }));
        return false;
      }
      if (!isTargetCurrent()) {
        new Notice(t('chat.rewind.failed', { error: 'Conversation changed while rewinding.' }));
        return false;
      }

      let confirmationMessage = mode === 'conversation'
        ? t('chat.rewind.confirmMessageConversationOnly')
        : t('chat.rewind.confirmMessage');
      if (mode === 'code-and-conversation') {
        let preview;
        try {
          preview = await coordinator.previewRewind(
            userMsg.userMessageId,
            prevAssistantUuid,
            mode,
          );
        } catch (e) {
          new Notice(t('chat.rewind.failed', {
            error: e instanceof Error ? e.message : 'Unknown error',
          }));
          return false;
        }
        if (!preview.canRewind) {
          new Notice(t('chat.rewind.cannot', { error: preview.error ?? 'Unknown error' }));
          return false;
        }
        if (preview.conflicts && preview.conflicts.length > 0) {
          confirmationMessage = buildRewindConflictConfirmation(preview.conflicts);
        }
        if (state.isStreaming) {
          new Notice(t('chat.rewind.unavailableStreaming'));
          return false;
        }
        if (!isTargetCurrent() || this.getExecutionCoordinator() !== coordinator) {
          new Notice(t('chat.rewind.failed', { error: 'Conversation changed while rewinding.' }));
          return false;
        }
      }

      const confirmed = await confirm(
        plugin.app,
        confirmationMessage,
        t('chat.rewind.confirmButton'),
        'destructive',
      );
      if (!confirmed) return false;

      if (state.isStreaming) {
        new Notice(t('chat.rewind.unavailableStreaming'));
        return false;
      }
      if (!isTargetCurrent() || this.getExecutionCoordinator() !== coordinator) {
        new Notice(t('chat.rewind.failed', { error: 'Conversation changed while rewinding.' }));
        return false;
      }

      let result;
      try {
        result = await coordinator.rewind(
          userMsg.userMessageId,
          prevAssistantUuid,
          mode,
        );
      } catch (e) {
        new Notice(t('chat.rewind.failed', { error: e instanceof Error ? e.message : 'Unknown error' }));
        return false;
      }
      if (!result.canRewind) {
        new Notice(t('chat.rewind.cannot', { error: result.error ?? 'Unknown error' }));
        return false;
      }
      if (!isTargetCurrent() || this.getExecutionCoordinator() !== coordinator) {
        new Notice(t('chat.rewind.failed', { error: 'Conversation changed while rewinding.' }));
        return false;
      }

      const filesChanged = result.filesChanged?.length ?? 0;
      const saveError = await this.applyRewind(userMsg.id, result, prevAssistantUuid, () => {
        const restoredContent = userMsg.displayContent
          ?? extractUserDisplayContent(userMsg.content)
          ?? userMsg.content;
        if (this.deps.restoreMessageToComposer) {
          const context = userMsg.executionInput?.context;
          const contextFiles = context?.contextFiles?.filter(file => file !== (context.currentNote?.path ?? userMsg.currentNote));
          this.deps.restoreMessageToComposer({
            content: restoredContent,
            images: userMsg.images,
            ...(contextFiles?.length ? { contextFiles } : {}),
          });
        } else {
          const inputEl = this.deps.getInputEl();
          inputEl.value = restoredContent;
          inputEl.focus();
        }
      });

      if (saveError) {
        new Notice(
          mode === 'conversation'
            ? t('chat.rewind.noticeConversationOnlySaveFailed', { error: saveError })
            : t('chat.rewind.noticeSaveFailed', { count: String(filesChanged), error: saveError })
        );
        return true;
      }

      new Notice(
        mode === 'conversation'
          ? t('chat.rewind.noticeConversationOnly')
          : t('chat.rewind.notice', { count: String(filesChanged) })
      );
      return true;
    } finally {
      state.isRewinding = false;
    }
  }

  /** Withdraw an unanswered turn while the input controller still owns its settlement. */
  async withdrawStoppedPrompt(userMessage: ChatMessage, restoreDraft: () => void): Promise<boolean> {
    const { state } = this.deps;
    const conversationId = state.currentConversationId;
    const generation = state.streamGeneration;
    const nativeUserId = userMessage.userMessageId;
    const coordinator = this.getExecutionCoordinator();
    if (this.deps.isEditingPrompt?.() || state.isStreaming || state.isRewinding || !conversationId || !nativeUserId
      || !coordinator || coordinator.hasSessionWork || coordinator.getBackgroundTasks().length) return false;

    const isCurrent = (): boolean => {
      if (this.deps.isDisposed?.() || state.isSwitchingConversation || state.isCreatingConversation
        || state.currentConversationId !== conversationId || state.streamGeneration !== generation
        || userMessage.userMessageId !== nativeUserId || this.getExecutionCoordinator() !== coordinator) return false;
      const index = state.messages.indexOf(userMessage);
      const replies = state.messages.slice(index + 1);
      return index >= 0 && !this.wouldDetachVersion(index) && replies.length > 0 && replies.every(reply => (
        reply.role === 'assistant' && !reply.isAutomaticResponse && !reply.content
        && !reply.contentBlocks?.length && !reply.toolCalls?.length && !reply.images?.length
      ));
    };
    if (!isCurrent()) return false;

    state.isRewinding = true;
    let nativeRewindSucceeded = false;
    try {
      const result = await coordinator.rewind(nativeUserId, undefined, 'conversation', { automaticWithdrawal: true });
      if (!result.canRewind) return false;
      nativeRewindSucceeded = true;
      if (!isCurrent()) throw new Error('Conversation changed while withdrawing the prompt.');
      const saveError = await this.applyRewind(userMessage.id, result, undefined, restoreDraft);
      if (saveError) new Notice(t('chat.rewind.noticeConversationOnlySaveFailed', { error: saveError }));
      return true;
    } catch (error) {
      new Notice(t('chat.rewind.failed', { error: error instanceof Error ? error.message : 'Unknown error' }));
      return nativeRewindSucceeded;
    } finally {
      state.isRewinding = false;
    }
  }

  private async applyRewind(
    userMessageId: string,
    result: ChatRewindResult,
    previousAssistantId: string | undefined,
    restoreDraft: () => void,
  ): Promise<string | null> {
    const { plugin, state, renderer } = this.deps;
    state.truncateAt(userMessageId);
    state.usage = null;
    state.autoScrollEnabled = plugin.settings.enableAutoScroll ?? true;
    restoreDraft();
    state.writeEditStates.clear();
    const welcomeEl = renderer.renderMessages(state.messages, () => this.getGreeting());
    this.deps.setWelcomeEl(welcomeEl);
    this.updateWelcomeVisibility();

    const resumeAt = result.sessionStrategy === 'checkpoint-resume' && result.resumeAtMessageId !== undefined
      ? result.resumeAtMessageId
      : previousAssistantId;
    try {
      await this.save(
        true,
        result.sessionStrategy === 'preserve-provider-session'
          ? { resumeAtMessageId: undefined }
          : { resumeAtMessageId: resumeAt ?? undefined, resetProviderSession: resumeAt == null },
      );
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : 'Failed to save';
    }
  }

  /**
   * Saves the current conversation.
   *
   * If we're at an entry point (no conversation yet) and have messages,
   * creates a new conversation first (lazy creation).
   *
   * For native sessions (new conversations with sessionId from SDK),
   * only metadata is saved - the SDK handles message persistence.
   */
  async save(updateLastActivity = false, options?: SaveOptions): Promise<void> {
    this.pendingProgressSave?.supersede();
    this.pendingProgressSave = null;
    const { plugin, state } = this.deps;

    // Entry point with no messages - nothing to save
    if (!state.currentConversationId && state.messages.length === 0) {
      return;
    }

    const capturedContext = this.deps.getMetadataContext?.();
    const fileCtx = this.deps.getFileContextManager();
    const currentNote = capturedContext ? capturedContext.currentNote : fileCtx?.getCurrentNotePath() || undefined;

    // Entry point with messages - create conversation lazily
    // New conversations always use SDK-native storage.
    if (!state.currentConversationId && state.messages.length > 0) {
      const selectedModel = this.deps.getSelectedModel?.() ?? undefined;
      const selections = this.deps.getConversationSelections?.();
      const conversation = await plugin.createConversation({
        providerId: this.deps.getProviderId?.(),
        ...(selectedModel ? { selectedModel } : {}),
        ...(selections ?? {}),
        ...(currentNote ? { currentNote } : {}),
      });
      state.currentConversationId = conversation.id;
    }

    const externalContextSelector = this.deps.getExternalContextSelector();
    const externalContextPaths = capturedContext
      ? [...capturedContext.externalContextPaths] : externalContextSelector?.getExternalContexts() ?? [];
    const mcpServerSelector = this.deps.getMcpServerSelector();
    const enabledMcpServers = capturedContext
      ? [...capturedContext.enabledMcpServers] : mcpServerSelector ? Array.from(mcpServerSelector.getEnabledServers()) : [];
    const conversationId = state.currentConversationId;
    const coordinator = this.getExecutionCoordinator();
    if (coordinator?.supportsConversationBranches && !state.isStreaming) {
      const branchState = await coordinator.getConversationBranches(state.messages).catch(() => null);
      if (branchState && state.currentConversationId === conversationId
        && coordinator === this.getExecutionCoordinator()) {
        for (const message of state.messages) {
          if (!message.userMessageId && branchState.userMessageIds[message.id]) {
            message.userMessageId = branchState.userMessageIds[message.id];
          }
          if (message.userMessageId && branchState.branches[message.userMessageId]) {
            message.treeBranches = [...branchState.branches[message.userMessageId]];
          }
        }
        this.deps.renderer.refreshBranchButtons(state.messages);
      }
    }

    const updates: ConversationUpdate = {
      messages: state.messages,
      currentNote: currentNote,
      externalContextPaths: externalContextPaths.length > 0 ? externalContextPaths : undefined,
      usage: state.usage ?? undefined,
      enabledMcpServers: enabledMcpServers.length > 0 ? enabledMcpServers : undefined,
    };

    if (updateLastActivity) {
      updates.lastActivityAt = Date.now();
    }

    if (options && 'resumeAtMessageId' in options) {
      updates.resumeAtMessageId = options.resumeAtMessageId;
    }
    if (options?.resetProviderSession) {
      updates.sessionId = null;
      updates.providerState = undefined;
    }

    await plugin.updateConversation(state.currentConversationId!, updates);
    state.hasPendingConversationSave = false;
    this.deps.onConversationSaved?.();
  }

  /** Coalesces display-only progress saves; direct saves supersede this timer. */
  scheduleProgressSave(
    persist: () => Promise<void> | null | undefined,
  ): Promise<void> | undefined {
    if (this.pendingProgressSave) return undefined;
    let pending!: { supersede: () => void };
    const due = new Promise<boolean>(resolve => {
      const timer = window.setTimeout(() => resolve(true), PROGRESS_SAVE_DELAY_MS);
      pending = {
        supersede: () => {
          window.clearTimeout(timer);
          resolve(false);
        },
      };
    });
    this.pendingProgressSave = pending;
    return due.then(async shouldPersist => {
      if (!shouldPersist) return;
      if (this.pendingProgressSave === pending) this.pendingProgressSave = null;
      await persist();
    });
  }

  async navigateBranch(messageId: string, branchMessageId?: string): Promise<void> {
    if (this.deps.isEditingPrompt?.()) {
      new Notice(t('chat.branching.finishEdit'));
      return;
    }
    const { state, renderer } = this.deps;
    if (!this.getExecutionCoordinator()?.supportsConversationBranches) return;
    if (this.branchRecoveryRequired) {
      await this.changeBranch(undefined, undefined);
      return;
    }
    const message = state.messages.find(item => item.id === messageId);
    const conversationId = state.currentConversationId;
    if (!conversationId || !message || message.role !== 'user' || message.isInterrupt || message.isRebuiltContext) return;
    const firstUser = state.messages.find(item => item.role === 'user' && !item.isInterrupt && !item.isRebuiltContext);
    if (firstUser === message) return;
    if (!message.userMessageId) {
      new Notice(t('chat.errors.branchAfterSave'));
      return;
    }
    if (branchMessageId) {
      await this.changeBranch(message, branchMessageId);
      return;
    }
    const inputEl = this.deps.getInputEl();
    const images = this.deps.getImageContextManager()?.getAttachedImages() ?? [];
    if (inputEl.value.trim() || images.length > 0) {
      new Notice(t('chat.errors.branchDraft'));
      return;
    }
    this.branchPreview = {
      conversationId, message, draft: { content: inputEl.value, images: [...images] },
      scrollTop: this.deps.getMessagesEl()?.scrollTop ?? 0,
    };
    const content = message.displayContent ?? extractUserDisplayContent(message.content) ?? message.content;
    state.writeEditStates.clear();
    this.deps.setWelcomeEl(renderer.renderMessages(
      state.messages.slice(0, state.messages.indexOf(message)),
      () => this.getGreeting(),
      { windowed: false },
    ));
    this.deps.restoreMessageToComposer?.({ content, images: message.images });
    this.deps.getInputEl().focus();
  }

  cancelBranchPreview(): void {
    const preview = this.branchPreview;
    if (!preview) return;
    this.branchPreview = null;
    const { state, renderer } = this.deps;
    if (this.deps.isDisposed?.() || state.currentConversationId !== preview.conversationId) return;
    this.deps.restoreMessageToComposer?.(preview.draft);
    state.writeEditStates.clear();
    this.deps.setWelcomeEl(renderer.renderMessages(
      state.messages,
      () => this.getGreeting(),
      { windowed: false },
    ));
    this.updateWelcomeVisibility();
    const messagesEl = this.deps.getMessagesEl();
    if (messagesEl) messagesEl.scrollTop = preview.scrollTop;
  }

  get hasBranchPreview(): boolean { return this.branchPreview !== null || this.branchRecoveryRequired; }

  async commitBranchPreview(signal?: AbortSignal): Promise<boolean> {
    if (!this.branchPreview && !this.branchRecoveryRequired) return true;
    if (!this.branchPreview) return false;
    return (await this.changeBranch(
      this.branchRecoveryRequired ? undefined : this.branchPreview.message,
      undefined,
      signal,
    )) === 'committed';
  }

  private async changeBranch(
    message?: ChatMessage,
    branchMessageId?: string,
    signal?: AbortSignal,
  ): Promise<'committed' | 'cancelled' | 'failed'> {
    const { state, renderer } = this.deps;
    const conversationId = state.currentConversationId;
    const coordinator = this.getExecutionCoordinator();
    if (!conversationId || !coordinator) return 'failed';
    state.isRewinding = true;
    renderer.refreshBranchButtonState();
    try {
      if (this.deps.ensureExecutionInitialized && !await this.deps.ensureExecutionInitialized()) return 'failed';
      const configuration = {
        model: this.deps.getSelectedModel?.() ?? undefined,
        systemInstructions: { kind: 'provider-default' as const },
      };
      let result = message
        ? await coordinator.navigateConversationBranch({ userMessageId: message.userMessageId!, branchMessageId, configuration, signal })
        : await coordinator.reconcileConversationBranch({ configuration, signal });
      if (result.status === 'recovery-required') {
        result = await coordinator.reconcileConversationBranch({ configuration, signal });
      }
      if (state.currentConversationId !== conversationId) return 'failed';
      if (result.status === 'committed' || result.status === 'cancelled') {
        if (result.messages) {
          state.messages = result.messages;
          state.usage = result.usage ?? null;
          const preview = this.branchPreview;
          const previewIndex = preview
            ? state.messages.findIndex(item => item.userMessageId === preview.message.userMessageId)
            : -1;
          const visible = result.status === 'cancelled' && preview && previewIndex >= 0
            ? state.messages.slice(0, previewIndex) : state.messages;
          state.writeEditStates.clear();
          this.deps.setWelcomeEl(renderer.renderMessages(
            visible,
            () => this.getGreeting(),
            { windowed: false },
          ));
          this.updateWelcomeVisibility();
          try { await this.save(); } catch (error) {
            this.branchRecoveryRequired = true;
            new Notice(t('common.errorDetails', { message: t('chat.errors.saveBranch'), error: String(error) }));
            return 'failed';
          }
        }
        if (result.status === 'committed') {
          this.branchPreview = null;
          this.branchRecoveryRequired = false;
          return 'committed';
        }
        return 'cancelled';
      }
      this.branchRecoveryRequired = result.status === 'recovery-required';
      new Notice(result.error);
      return 'failed';
    } catch (error) {
      this.branchRecoveryRequired = true;
      new Notice(t('common.errorDetails', { message: t('chat.errors.recoverBranch'), error: String(error) }));
      return 'failed';
    } finally {
      state.isRewinding = false;
      renderer.refreshBranchButtonState();
    }
  }

  /**
   * Shared logic for restoring a conversation into the current tab.
   * Used by both loadActive() and switchTo() to avoid duplication.
   */
  private restoreConversation(
    conversation: Conversation,
    options?: { autoAttachFile?: boolean }
  ): void {
    const { plugin, state, renderer } = this.deps;
    this.closeSubagentTranscript();
    this.branchPreview = null;
    this.branchRecoveryRequired = false;

    state.currentConversationId = conversation.id;
    state.messages = [...conversation.messages];
    const persistedUsage = conversation.usage ?? null;
    const usageModel = persistedUsage?.model ?? conversation.selectedModel;
    const customContextLimit = usageModel
      ? resolveProviderCustomContextLimit(
          conversation.providerId,
          usageModel,
          plugin.settings.customContextLimits,
        )
      : undefined;
    state.usage = persistedUsage && usageModel && customContextLimit
      ? recalculateUsageForModel(
          persistedUsage,
          usageModel,
          customContextLimit,
          customContextLimit,
        )
      : persistedUsage;
    state.autoScrollEnabled = plugin.settings.enableAutoScroll ?? true;
    state.hasPendingConversationSave = false;

    // Clear status panels (auto-hide: panels reappear when agent creates new todos)
    state.currentTodos = null;

    const hasMessages = state.messages.length > 0;

    // Determine external context paths for this session
    // Empty session: use persistent paths; session with messages: use saved paths
    const fileCtx = this.deps.getFileContextManager();
    fileCtx?.resetForLoadedConversation(hasMessages);

    if (conversation.currentNote) {
      fileCtx?.setCurrentNote(conversation.currentNote);
    } else if (!hasMessages && options?.autoAttachFile) {
      fileCtx?.autoAttachActiveFile();
    }

    this.restoreExternalContextPaths(conversation.externalContextPaths, !hasMessages);

    const mcpServerSelector = this.deps.getMcpServerSelector();
    if (conversation.enabledMcpServers && conversation.enabledMcpServers.length > 0) {
      mcpServerSelector?.setEnabledServers(conversation.enabledMcpServers);
    } else {
      mcpServerSelector?.clearEnabled();
    }

    state.writeEditStates.clear();
    const welcomeEl = renderer.renderMessages(
      state.messages,
      () => this.getGreeting()
    );
    this.deps.setWelcomeEl(welcomeEl);
  }

  /**
   * Restores external context paths based on session state.
   * New or empty sessions get current persistent paths from settings.
   * Sessions with messages restore exactly what was saved.
   */
  private restoreExternalContextPaths(
    savedPaths: string[] | undefined,
    isEmptySession: boolean
  ): void {
    const { plugin } = this.deps;
    const externalContextSelector = this.deps.getExternalContextSelector();
    if (!externalContextSelector) {
      return;
    }

    if (isEmptySession) {
      // Empty session: use current persistent paths from settings
      externalContextSelector.clearExternalContexts(
        plugin.settings.persistentExternalContextPaths || []
      );
    } else {
      // Session with messages: restore exactly what was saved
      externalContextSelector.setExternalContexts(savedPaths || []);
    }
    this.syncScopePreview();
  }

  private syncScopePreview(): void {
    const preview = this.deps.getScopePreview?.();
    if (!preview) return;
    preview.setCurrentNote(this.deps.getFileContextManager()?.getCurrentNotePath() ?? null);
    preview.setExternalContextPaths(this.deps.getExternalContextSelector()?.getExternalContexts() ?? []);
  }

  // ============================================
  // History Dropdown
  // ============================================

  toggleHistoryDropdown(): void {
    const dropdown = this.deps.getHistoryDropdown();
    if (!dropdown) return;

    const isVisible = dropdown.hasClass('visible');
    if (isVisible) {
      dropdown.removeClass('visible');
    } else {
      this.updateHistoryDropdown();
      dropdown.addClass('visible');
    }
  }

  cancelInlineRename(): boolean {
    const activeInlineRename = this.activeInlineRename;
    if (!activeInlineRename) return false;
    if (activeInlineRename.input.isConnected === false) {
      this.activeInlineRename = null;
      return false;
    }

    this.activeInlineRename = null;
    activeInlineRename.cancel();
    return true;
  }

  updateHistoryDropdown(): void {
    const dropdown = this.deps.getHistoryDropdown();
    if (!dropdown) return;

    this.renderHistoryItems(dropdown, {
      onSelectConversation: (id) => this.switchTo(id),
      onRerender: () => this.updateHistoryDropdown(),
    });
  }

  /**
   * Renders history dropdown items to a container.
   * Shared implementation for updateHistoryDropdown() and renderHistoryDropdown().
   */
  private renderHistoryItems(
    container: HTMLElement,
    options: HistoryRenderOptions
  ): void {
    const { plugin } = this.deps;
    if (options.signal?.aborted) return;
    const activeElement = container.ownerDocument?.activeElement;
    const focusedConversationId = activeElement?.matches?.('.claudian-history-item-title[role="button"]')
      && container.contains(activeElement)
      ? activeElement.closest('.claudian-history-item')?.getAttribute('data-conversation-id')
      : null;
    const restoreResultFocus = (): void => {
      if (!focusedConversationId || options.signal?.aborted
        || container.ownerDocument.activeElement !== container.ownerDocument.body) return;
      const item = Array.from(container.querySelectorAll<HTMLElement>('.claudian-history-item'))
        .find(candidate => candidate.getAttribute('data-conversation-id') === focusedConversationId);
      const target = item?.querySelector<HTMLElement>('.claudian-history-item-title[role="button"]')
        ?? item?.querySelector<HTMLElement>('button:not(:disabled)')
        ?? options.getFocusFallback?.();
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
    const rename = this.activeInlineRename && container.contains(this.activeInlineRename.input)
      ? this.activeInlineRename : null;
    const focused = rename?.input.ownerDocument.activeElement === rename?.input;
    const selection = rename ? [rename.input.selectionStart, rename.input.selectionEnd, rename.input.selectionDirection] as const : null;
    if (rename) this.movingInlineRename = true;

    const viewportSnapshot = this.historyViewport.capture(
      container,
      options.preserveListState === true,
    );
    const renderRoot = this.historyViewport.beginRender(
      container,
      options.preserveListState === true,
    );
    const projection = projectHistory({
      conversations: new PromptVersions(plugin.getConversationList(), this.deps.state.currentConversationId).history(),
      groupNames: options.searchQuery ? options.organizer?.groupNames() : undefined,
      sessionScope: options.sessionScope,
      searchQuery: options.searchQuery,
      previousVisibleCount: viewportSnapshot.previousVisibleCount,
      visibleCount: options.visibleCount,
      pageSize: options.pageSize,
    });
    const { visibleCount, pageSize, searchTerms } = projection;
    const organized = options.organizer?.project(projection.filteredConversations, searchTerms.length > 0);
    const filteredConversations = organized?.items ?? projection.filteredConversations;
    const visibleConversationTotal = filteredConversations.length;
    const list = this.historyViewport.createLayout(renderRoot, {
      historyHeaderLabel: options.historyHeaderLabel,
      showHistoryHeader: options.showHistoryHeader,
    });

    this.historyViewport.setVisibleCount(list, visibleCount);

    // Clone only inert provider artwork. Every row retains its own focus and action handlers.
    const logos = new Map<ProviderId, HTMLElement | null>();
    const artwork = new Map<string, Element>();
    const renderIcon = (element: HTMLElement, name: string) => {
      const template = artwork.get(name);
      if (template) element.appendChild(template.cloneNode(true));
      else {
        setIcon(element, name);
        const svg = element.firstElementChild;
        if (svg?.tagName.toLowerCase() === 'svg') artwork.set(name, svg);
      }
    };
    const renderRow = (conversation: ConversationMeta) =>
      this.renderHistoryConversationItem(list, conversation, options, searchTerms, logos, renderIcon);
    if (organized) options.organizer?.render(list, organized, visibleCount, renderRow);
    if (filteredConversations.length === 0 && !organized?.sections?.length) {
      list.createDiv({
        cls: 'claudian-history-empty',
        text: searchTerms.length > 0
          ? t('chat.history.noMatches')
          : t('chat.history.noConversations'),
      });
      this.historyViewport.commit(container, renderRoot);
      if (rename) { this.activeInlineRename = null; this.movingInlineRename = false; }
      if (!options.organizer?.filter) options.onBeforeRestoreListState?.(container);
      this.historyViewport.restore(list, viewportSnapshot);
      restoreResultFocus();
      return;
    }

    const visibleConversations = filteredConversations.slice(0, visibleCount);
    if (!organized) visibleConversations.forEach(renderRow);
    const renderedConversationCount = visibleConversations.length;

    if (renderedConversationCount < visibleConversationTotal && !options.signal?.aborted) {
      const loadMoreButton = list.createEl('button', {
        cls: 'claudian-history-load-more',
        text: t('chat.history.loadMore', {
          count: visibleConversationTotal - renderedConversationCount,
        }),
      });
      loadMoreButton.addEventListener('click', (event) => {
        event.stopPropagation();
        if (options.signal?.aborted) return;
        const restoreFocus = container.ownerDocument.activeElement === loadMoreButton;
        const nextVisibleCount = visibleCount + pageSize;
        if (options.preserveListState) {
          this.historyViewport.setVisibleCount(list, nextVisibleCount);
          options.onRerender();
        } else {
          this.renderHistoryItems(container, {
            ...options,
            visibleCount: nextVisibleCount,
          });
        }
        if (restoreFocus && container.ownerDocument.activeElement === container.ownerDocument.body) {
          const newItems = Array.from(container.querySelectorAll<HTMLElement>('.claudian-history-item'))
            .slice(visibleConversations.length);
          const firstSelectable = newItems
            .map(item => item.querySelector<HTMLElement>('.claudian-history-item-title[role="button"]'))
            .find(Boolean);
          const firstAction = newItems
            .map(item => item.querySelector<HTMLElement>('button:not(:disabled)'))
            .find(Boolean);
          (firstSelectable ?? container.querySelector<HTMLElement>('.claudian-history-load-more')
            ?? firstAction)?.focus();
        }
      });
    }

    this.historyViewport.commit(container, renderRoot);
    if (rename) {
      const item = Array.from(container.querySelectorAll<HTMLElement>('.claudian-history-item'))
        .find(candidate => candidate.getAttribute('data-conversation-id') === rename.conversationId);
      const title = item?.querySelector('.claudian-history-item-title');
      if (title) title.replaceWith(rename.input);
      if (!item || !item.contains(rename.input)) this.activeInlineRename = null;
      this.movingInlineRename = false;
      if (focused && rename.input.isConnected && selection) {
        rename.input.focus();
        if (selection[0] !== null && selection[1] !== null) {
          rename.input.setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
        }
      }
    }
    if (!options.organizer?.filter) options.onBeforeRestoreListState?.(container);
    this.historyViewport.restore(list, viewportSnapshot);
    restoreResultFocus();
  }

  private renderHistoryConversationItem(
    list: HTMLElement,
    conversation: ConversationMeta,
    options: HistoryRenderOptions,
    searchTerms: string[],
    logos: Map<ProviderId, HTMLElement | null>,
    renderIcon: (element: HTMLElement, name: string) => void,
  ): void {
    if (options.signal?.aborted) return;

    const sessionActionMode = options.sessionActionMode === 'mixed'
      ? conversation.isArchived === true ? 'archived' : 'active'
      : options.sessionActionMode;
    const conversationOptions = sessionActionMode === options.sessionActionMode
      ? options
      : { ...options, sessionActionMode };

    const conversationStatus = this.getHistoryConversationStatusForConversation(
      conversation,
      options,
    );
    const { openState, isRunning } = conversationStatus;
    const awaitingInput = conversationStatus.attention?.kind === 'action-required';
    const showRunning = isRunning && !awaitingInput;
    const canRetryTitle = conversation.titleGenerationStatus === 'failed'
      && this.deps.plugin.settings.enableAutoTitleGeneration;
    const showOpenStateIndicators = options.showOpenStateIndicators !== false;
    const isCurrent = openState === 'current';
    const isOpen = openState === 'open';
    const isSelectable = !isCurrent && options.allowConversationSelection !== false;
    const item = list.createDiv({
      cls: [
        'claudian-history-item',
        showOpenStateIndicators && isCurrent ? 'active' : '',
        showOpenStateIndicators && isOpen ? 'open' : '',
        showRunning ? 'running' : '',
        options.allowConversationSelection === false
          ? 'claudian-history-item--noninteractive'
          : '',
      ].filter(Boolean).join(' '),
    });
    item.setAttribute('data-open-state', openState);
    item.setAttribute('data-conversation-id', conversation.id);
    item.setAttribute('data-history-render-key', buildHistoryRenderKey({
      id: conversation.id,
      providerId: conversation.providerId,
      title: conversation.title,
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
      messageCount: conversation.messageCount,
      currentNote: conversation.currentNote ?? null,
      isArchived: conversation.isArchived === true,
      isPinned: conversation.isPinned === true,
      isUnread: conversation.isUnread === true,
      titleGenerationStatus: conversation.titleGenerationStatus ?? null,
      canRetryTitle,
      openState,
      isRunning,
      backgroundTaskCount: conversationStatus.backgroundTaskCount,
      attention: conversationStatus.attention ?? null,
      location: conversationStatus.location ?? null,
      tabIndex: conversationStatus.tabIndex ?? null,
      sessionActionMode: sessionActionMode ?? null,
      showOpenStateLabels: options.showOpenStateLabels !== false,
      allowConversationSelection: options.allowConversationSelection !== false,
    }));
    item.setAttribute('data-running', isRunning ? 'true' : 'false');
    item.setAttribute('data-tab-location', conversationStatus.location ?? 'current-view');
    if (typeof conversationStatus.tabIndex === 'number') {
      item.setAttribute('data-tab-index', String(conversationStatus.tabIndex));
    }

    const iconEl = item.createDiv({ cls: 'claudian-history-item-icon' });
    renderIcon(
      iconEl,
      this.getHistoryItemIcon(showOpenStateIndicators ? openState : 'closed', showRunning),
    );

    const content = item.createDiv({ cls: 'claudian-history-item-content' });
    const titleRow = content.createDiv({ cls: 'claudian-history-item-title-row' });
    const provider = conversation.providerId;
    const logo = logos.get(provider);
    if (logo) titleRow.appendChild(logo.cloneNode(true));
    else if (logo === undefined) {
      const icon = ProviderRegistry.getRegisteredProviderIds().includes(provider)
        ? ProviderRegistry.getChatUIConfig(provider).getProviderIcon?.() : null;
      const element = icon ? titleRow.createSpan({
        cls: 'claudian-history-item-provider',
        attr: { role: 'img', 'aria-label': ProviderRegistry.getProviderDisplayName(provider), 'data-tooltip-position': 'top' },
      }) : null;
      if (icon && element) createProviderIconSvg(icon, { parent: element, dataProvider: provider, width: 16, height: 16 });
      logos.set(provider, element);
    }
    if (conversation.origin?.kind === 'fork' && !conversation.origin.editTurn) {
      const forkEl = titleRow.createSpan({
        cls: 'claudian-history-item-origin',
        attr: {
          role: 'img',
          'aria-label': t('chat.fork.badge'),
          'data-tooltip-position': 'top',
        },
      });
      renderIcon(forkEl, 'git-fork');
    }
    const titleEl = titleRow.createDiv({
      cls: 'claudian-history-item-title',
    });
    appendHighlightedHistoryTitle(titleEl, conversation.title, searchTerms);
    titleEl.setAttribute('title', conversation.title);
    const attentionDot = readHistoryAttentionDot(conversationStatus)
      ?? (conversation.isUnread ? { state: 'unread', label: t('chat.history.unread') } : null);
    if (attentionDot) {
      const mark = titleRow.createSpan({
        cls: 'claudian-history-item-attention',
        attr: {
          'aria-label': attentionDot.label,
          'data-attention': attentionDot.state,
          'data-tooltip-position': 'top',
          role: 'img',
        },
      });
      renderIcon(mark, { 'needs-you': 'clock', background: 'list-checks', error: 'circle-alert', done: 'check', unread: 'mail' }[attentionDot.state]);
    }
    content.createDiv({
      cls: awaitingInput ? 'claudian-history-item-date claudian-history-item-awaiting-input' : 'claudian-history-item-date',
      text: this.getHistoryItemStatusText(
        conversationStatus,
        conversation.lastActivityAt,
        options.showOpenStateLabels ?? true,
      ),
    });

    if (isSelectable) {
      titleEl.setAttribute('role', 'button');
      titleEl.setAttribute('tabindex', '0');
      const selectConversation = (source?: 'keyboard'): void => {
        runConversationAction(
          () => this.runHistoryAction(
            () => source ? options.onSelectConversation(conversation.id, { source }) : options.onSelectConversation(conversation.id),
            t('chat.status.loadFailed'),
          ),
          t('chat.status.loadFailed'),
        );
      };
      content.addEventListener('click', (event) => {
        event.stopPropagation();
        selectConversation();
      });
      titleEl.addEventListener('keydown', (event) => {
        if (event.target !== titleEl || event.isComposing || (event.key !== 'Enter' && event.key !== ' ')) return;
        event.preventDefault();
        event.stopPropagation();
        selectConversation('keyboard');
      });
    }

    item.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.showHistoryContextMenu(
        item,
        conversation,
        isCurrent,
        conversationOptions,
        event,
      );
    });

    const actions = item.createDiv({ cls: 'claudian-history-item-actions' });
    if (options.onStopConversation && (isRunning || conversationStatus.attention?.kind === 'action-required')) {
      const stopButton = actions.createEl('button', {
        cls: 'claudian-action-btn claudian-stop-session-btn',
        attr: { type: 'button', 'aria-label': t('chat.history.stop') },
      });
      renderIcon(stopButton, 'square');
      stopButton.addEventListener('click', event => {
        event.stopPropagation();
        runConversationAction(
          async () => {
            await options.onStopConversation!(conversation.id);
            options.onRerender?.();
          },
          t('chat.errors.stopSession'),
        );
      });
    }

    if (conversation.titleGenerationStatus === 'pending') {
      const loadingEl = actions.createSpan({
        cls: 'claudian-action-btn claudian-action-loading',
      });
      renderIcon(loadingEl, 'loader-2');
      loadingEl.setAttribute('aria-label', t('chat.history.generatingTitle'));
    } else if (canRetryTitle) {
      const regenerateBtn = actions.createEl('button', { cls: 'claudian-action-btn' });
      renderIcon(regenerateBtn, 'refresh-cw');
      regenerateBtn.setAttribute('aria-label', t('chat.history.regenerateTitle'));
      regenerateBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        runConversationAction(
          () => this.regenerateTitle(conversation.id),
          t('chat.errors.regenerateTitle'),
        );
      });
    }

    const createDeleteButton = (): void => {
      const deleteBtn = actions.createEl('button', {
        cls: 'claudian-action-btn claudian-delete-btn',
      });
      renderIcon(deleteBtn, 'trash-2');
      deleteBtn.setAttribute('aria-label', t('chat.history.delete'));
      deleteBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        runConversationAction(
          () => this.runHistoryAction(
            () => this.deleteHistoryConversation(conversation.id, conversationOptions),
            t('chat.errors.deleteConversation'),
          ),
          t('chat.errors.deleteConversation'),
        );
      });
    };

    if (sessionActionMode === 'active') {
      if (options.organizer) {
        const more = actions.createEl('button', {
          cls: 'claudian-action-btn claudian-session-options',
          attr: { type: 'button', 'aria-label': t('chat.history.options') },
        });
        renderIcon(more, 'ellipsis');
        more.addEventListener('click', event => {
          event.stopPropagation();
          this.showHistoryContextMenu(item, conversation, isCurrent, conversationOptions, event);
        });
      }
      const archiveBtn = actions.createEl('button', {
        cls: 'claudian-action-btn claudian-archive-btn',
      });
      renderIcon(archiveBtn, 'archive');
      archiveBtn.setAttribute(
        'aria-label',
        isRunning ? t('chat.history.cannotArchiveRunning') : t('chat.history.archive'),
      );
      if (isRunning) {
        archiveBtn.setAttribute('disabled', '');
      } else {
        archiveBtn.addEventListener('click', (event) => {
          event.stopPropagation();
          runConversationAction(
            () => this.runHistoryAction(
              () => conversationOptions.onSetConversationArchived?.(conversation.id, true),
              t('chat.errors.archiveSession'),
            ),
            t('chat.errors.archiveSession'),
          );
        });
      }
    } else if (sessionActionMode === 'archived') {
      const restoreBtn = actions.createEl('button', {
        cls: 'claudian-action-btn claudian-restore-btn',
      });
      renderIcon(restoreBtn, 'undo-2');
      restoreBtn.setAttribute('aria-label', t('chat.history.restore'));
      restoreBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        runConversationAction(
          () => this.runHistoryAction(
            () => conversationOptions.onSetConversationArchived?.(conversation.id, false),
            t('chat.errors.restoreSession'),
          ),
          t('chat.errors.restoreSession'),
        );
      });
      createDeleteButton();
    } else {
      const renameBtn = actions.createEl('button', { cls: 'claudian-action-btn' });
      renderIcon(renameBtn, 'pencil');
      renameBtn.setAttribute('aria-label', t('chat.history.rename'));
      renameBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        this.showRenameEditor(item, conversation.id, conversation.title, conversationOptions);
      });
      createDeleteButton();
    }

    if (showRunning && options.showOpenStateLabels === false) {
      const runningIndicator = item.createSpan({
        cls: 'claudian-session-running-indicator',
      });
      renderIcon(runningIndicator, 'loader-2');
      runningIndicator.setAttribute('aria-label', t('chat.history.running'));
    }
  }

  private getHistoryConversationStatusForConversation(
    conversation: ConversationMeta,
    options: HistoryRenderOptions,
  ): HistoryConversationStatus {
    const fallbackOpenState: HistoryConversationOpenState =
      conversation.id === this.deps.state.currentConversationId ? 'current' : 'closed';
    return this.getHistoryConversationStatus(
      conversation.id,
      fallbackOpenState,
      options,
    );
  }

  private getHistoryConversationStatus(
    conversationId: string,
    fallbackOpenState: HistoryConversationOpenState,
    options: HistoryRenderOptions,
  ): HistoryConversationStatus {
    const status = options.getConversationStatus?.(conversationId);
    if (status) return status;

    return {
      openState: options.getConversationOpenState?.(conversationId) ?? fallbackOpenState,
      isRunning: false,
    };
  }

  private getHistoryItemStatusText(
    status: HistoryConversationStatus,
    timestamp: number,
    showOpenStateLabels: boolean,
  ): string {
    const { openState, isRunning } = status;
    const location = status.location ?? 'current-view';
    if (status.attention?.kind === 'action-required') return t('chat.history.awaitingInput');

    if (!showOpenStateLabels) {
      return this.formatDate(timestamp);
    }

    if (openState !== 'closed' && location === 'other-view') {
      return isRunning ? 'Running in another pane' : 'Open in another pane';
    }

    if (isRunning) {
      // The spinner already communicates this state. Keep the normal activity
      // slot so hover swaps it with actions without a text-size or style jump.
      return this.formatDate(timestamp);
    }

    switch (openState) {
      case 'current':
        return typeof status.tabIndex === 'number'
          ? `Current tab ${status.tabIndex}`
          : 'Current session';
      case 'open':
        return `Open in ${this.getHistoryTabLabel(status)}`;
      case 'closed':
        return this.formatDate(timestamp);
    }
  }

  private getHistoryTabLabel(status: HistoryConversationStatus): string {
    if (typeof status.tabIndex === 'number') {
      return `tab ${status.tabIndex}`;
    }

    if (status.openState === 'current') {
      return 'current tab';
    }

    return 'tab';
  }

  private getHistoryItemIcon(
    openState: HistoryConversationOpenState,
    isRunning: boolean,
  ): string {
    if (isRunning) return 'loader-2';
    if (openState === 'current') return 'message-square-dot';
    return 'message-square';
  }

  private async runHistoryAction(
    action: () => Promise<void> | void,
    errorMessage: string,
  ): Promise<void> {
    try {
      await action();
    } catch {
      new Notice(errorMessage);
    }
  }

  private showHistoryContextMenu(
    item: HTMLElement,
    conversation: ConversationMeta,
    isCurrent: boolean,
    options: HistoryRenderOptions,
    event: MouseEvent,
  ): void {
    const { id: conversationId, title } = conversation;
    const menu = new Menu().setUseNativeMenu(false);
    const fallbackOpenState: HistoryConversationOpenState = isCurrent ? 'current' : 'closed';
    const { openState, isRunning } = this.getHistoryConversationStatus(
      conversationId,
      fallbackOpenState,
      options,
    );

    if (options.showOpenStateActions !== false && openState === 'open') {
      menu.addItem((menuItem) => menuItem
        .setTitle(t('chat.history.switchOpen'))
        .setIcon('arrow-up-right')
        .onClick(() => {
          void this.runHistoryAction(
            () => options.onSelectConversation(conversationId),
            t('chat.status.loadFailed'),
          );
        }));
    }

    if (options.sessionActionMode === 'archived') {
      menu.addItem((menuItem) => menuItem
        .setTitle(t('chat.history.restore'))
        .setIcon('undo-2')
        .onClick(() => {
          void this.runHistoryAction(
            () => options.onSetConversationArchived?.(conversationId, false),
            t('chat.errors.restoreSession'),
          );
        }));
      menu.addItem((menuItem) => menuItem
        .setTitle(t('chat.history.delete'))
        .setIcon('trash-2')
        .onClick(() => {
          void this.runHistoryAction(
            () => this.deleteHistoryConversation(conversationId, options),
            t('chat.errors.deleteConversation'),
          );
        }));
      menu.showAtMouseEvent(event);
      return;
    }

    if (options.allowConversationSelection !== false) {
      const plugin = this.deps.plugin;
      const branches = projectBranchTree(plugin.getConversationList(), conversationId);
      if (branches.length) {
        menu.addItem(entry => entry.setTitle(t('chat.history.branchTree')).setIcon('git-fork').onClick(() => {
          new ConversationBranchesModal(plugin.app, branches, conversationId, id => {
            if (plugin.getConversationList().some(row => row.id === id && !row.isArchived)) {
              void this.runHistoryAction(() => options.onSelectConversation(id), t('chat.status.loadFailed'));
            }
          }).open();
        }));
      }
    }

    options.organizer?.addActions(menu, conversationId);
    if (options.onSetConversationUnread) {
      const unread = conversation.isUnread === true;
      menu.addItem(entry => entry.setTitle(t(unread ? 'chat.history.markRead' : 'chat.history.markUnread'))
        .setIcon(unread ? 'mail-open' : 'mail')
        .onClick(() => {
          void this.runHistoryAction(
            () => options.onSetConversationUnread?.(conversationId, !unread),
            t('chat.history.readStateFailed'),
          );
        }));
    }

    if (options.onSetConversationPinned) {
      const isPinned = conversation.isPinned === true;
      menu.addItem((menuItem) => menuItem
        .setTitle(t(isPinned ? 'chat.history.unpin' : 'chat.history.pin'))
        .setIcon(isPinned ? 'pin-off' : 'pin')
        .onClick(() => {
          void this.runHistoryAction(
            () => options.onSetConversationPinned?.(conversationId, !isPinned),
            t(isPinned ? 'chat.errors.unpinSession' : 'chat.errors.pinSession'),
          );
        }));
    }

    if (options.sessionActionMode === 'active') {
      menu.addItem((menuItem) => menuItem
        .setTitle(t('chat.history.rename'))
        .setIcon('pencil')
        .onClick(() => {
          this.showRenameEditor(item, conversationId, title, options);
        }));
      menu.addItem((menuItem) => {
        menuItem
          .setTitle(t('chat.history.archive'))
          .setIcon('archive')
          .setDisabled(isRunning);
        if (!isRunning) {
          menuItem.onClick(() => {
            void this.runHistoryAction(
              () => options.onSetConversationArchived?.(conversationId, true),
              t('chat.errors.archiveSession'),
            );
          });
        }
      });
      menu.showAtMouseEvent(event);
      return;
    }

    menu.addItem((menuItem) => menuItem
      .setTitle(t('chat.history.rename'))
      .setIcon('pencil')
      .onClick(() => {
        this.showRenameEditor(item, conversationId, title, options);
      }));
    menu.addItem((menuItem) => menuItem
      .setTitle(t('chat.history.delete'))
      .setIcon('trash-2')
      .onClick(() => {
        void this.runHistoryAction(
          () => this.deleteHistoryConversation(conversationId, options),
            t('chat.errors.deleteConversation'),
        );
      }));

    menu.showAtMouseEvent(event);
  }

  private async deleteHistoryConversation(
    conversationId: string,
    options: HistoryRenderOptions,
  ): Promise<void> {
    const { plugin, state } = this.deps;
    if (state.isStreaming && options.sessionActionMode !== 'archived') return;

    const families = new PromptFamilies(plugin.getConversationList());
    const root = families.root(conversationId);
    const members = families.members(root);
    if (!members.length) return;
    if (members.length === 1) {
      await plugin.deleteConversation(conversationId);
    } else {
      const confirmed = await confirm(plugin.app,
        t('chat.branching.deleteVersions', { count: String(members.length) }), t('common.delete'), 'destructive');
      if (!confirmed || this.deps.isDisposed?.()) return;

      // Keep the remaining tree connected even if a later deletion fails.
      const remaining = new Set(members.map(row => row.id));
      while (remaining.size) {
        const live = new PromptFamilies(plugin.getConversationList()).members(root);
        if (live.length !== remaining.size || live.some(row => !remaining.has(row.id)
          || row.isArchived !== members.find(member => member.id === row.id)?.isArchived
          || plugin.conversationRuntimes?.hasWork(row.id)
          || plugin.conversationRuntimes?.get(row.id)?.presentation?.ui.promptEdit)) {
          throw new Error(t('chat.errors.deleteConversation'));
        }
        const parents = new Set(live.map(row => row.origin?.sourceConversationId));
        const leaf = live.find(row => !parents.has(row.id));
        if (!leaf) throw new Error(t('chat.errors.deleteConversation'));
        await plugin.deleteConversation(leaf.id);
        remaining.delete(leaf.id);
      }
    }
    if (this.deps.isDisposed?.()) return;
    options.onRerender();

    if (members.some(row => row.id === state.currentConversationId)) {
      await this.loadActive();
    }
  }

  private showRenameEditor(
    item: HTMLElement,
    convId: string,
    currentTitle: string,
    options: HistoryRenderOptions,
  ): void {
    const beginRename = (targetItem: HTMLElement) => {
      this.showRenameInput(targetItem, convId, currentTitle, options);
    };
    if (options.onRequestInlineRename) {
      options.onRequestInlineRename({
        beginRename,
        conversationId: convId,
      });
      return;
    }

    beginRename(item);
  }

  /** Shows inline rename input for a conversation. */
  private showRenameInput(
    item: HTMLElement,
    convId: string,
    currentTitle: string,
    options: HistoryRenderOptions,
  ): void {
    const titleEl = item.querySelector('.claudian-history-item-title') as HTMLElement;
    if (!titleEl) return;

    const input = item.createEl('input', {
      cls: 'claudian-rename-input',
      attr: { type: 'text', value: currentTitle, 'aria-label': t('chat.history.conversationTitle') },
    });

    titleEl.replaceWith(input);
    input.focus();
    input.select();

    let isFinishing = false;
    const ownsInput = () => this.activeInlineRename?.input === input && input.isConnected;
    const clearOwnership = () => {
      if (this.activeInlineRename?.input === input) this.activeInlineRename = null;
    };
    const cancelRename = () => {
      input.value = currentTitle;
      clearOwnership();
      if (input.isConnected) options.onRerender();
    };
    this.activeInlineRename = { cancel: cancelRename, conversationId: convId, input };
    const finishRename = async () => {
      if (isFinishing || !ownsInput()) return;
      isFinishing = true;
      const newTitle = input.value.trim();
      if (!newTitle || newTitle === currentTitle) {
        clearOwnership();
        options.onRerender();
        return;
      }

      try {
        await this.deps.plugin.renameConversation(convId, newTitle);
        if (ownsInput()) {
          clearOwnership();
          options.onRerender();
        }
      } catch {
        if (ownsInput()) {
          new Notice(t('chat.errors.renameConversation'));
          input.focus();
        }
      } finally {
        isFinishing = false;
      }
    };

    input.addEventListener('blur', () => {
      if (this.movingInlineRename) return;
      runConversationAction(finishRename, 'Failed to rename conversation');
    });
    input.addEventListener('click', (event) => event.stopPropagation());
    input.addEventListener('keydown', (e) => {
      // Check !e.isComposing for IME support (Chinese, Japanese, Korean, etc.)
      if (e.key === 'Enter' && !e.isComposing) {
        input.blur();
      } else if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        cancelRename();
      }
    });
  }

  // ============================================
  // Welcome & Greeting
  // ============================================

  /** Generates a dynamic greeting based on time/day. */
  getGreeting(): string {
    const now = new Date();
    const hour = now.getHours();
    const day = now.getDay(); // 0 = Sunday, 6 = Saturday
    const name = this.deps.plugin.settings.userName?.trim();

    // Helper to optionally personalize a greeting (with fallback for no-name case)
    const personalize = (base: string, noNameFallback?: string): string =>
      name ? `${base}, ${name}` : (noNameFallback ?? base);

    // Day-specific greetings (some personalized, some universal)
    const dayGreetings: Record<number, string[]> = {
      0: [personalize('Happy Sunday'), 'Sunday session?', 'Welcome to the weekend'],
      1: [personalize('Happy Monday'), personalize('Back at it', 'Back at it!')],
      2: [personalize('Happy Tuesday')],
      3: [personalize('Happy Wednesday')],
      4: [personalize('Happy Thursday')],
      5: [personalize('Happy Friday'), personalize('That Friday feeling')],
      6: [personalize('Happy Saturday', 'Happy Saturday!'), personalize('Welcome to the weekend')],
    };

    // Time-specific greetings
    const getTimeGreetings = (): string[] => {
      if (hour >= 5 && hour < 12) {
        return [personalize('Good morning'), 'Coffee and Oh My Claudian time?'];
      } else if (hour >= 12 && hour < 18) {
        return [personalize('Good afternoon'), personalize('Hey there'), personalize("How's it going") + '?'];
      } else if (hour >= 18 && hour < 22) {
        return [personalize('Good evening'), personalize('Evening'), personalize('How was your day') + '?'];
      } else {
        return ['Hello, night owl', personalize('Evening')];
      }
    };

    // General greetings
    const generalGreetings = [
      personalize('Hey there'),
      name ? `Hi ${name}, how are you?` : 'Hi, how are you?',
      personalize("How's it going") + '?',
      personalize('Welcome back') + '!',
      personalize("What's new") + '?',
      ...(name ? [`${name} returns!`] : []),
      'You are absolutely right!',
    ];

    // Combine day + time + general greetings, pick randomly
    const allGreetings = [
      ...(dayGreetings[day] || []),
      ...getTimeGreetings(),
      ...generalGreetings,
    ];

    return allGreetings[Math.floor(Math.random() * allGreetings.length)];
  }

  /** Updates welcome element visibility based on message count. */
  updateWelcomeVisibility(): void {
    const welcomeEl = this.deps.getWelcomeEl();
    if (!welcomeEl) return;

    if (this.deps.state.messages.length === 0) {
      welcomeEl.removeClass('claudian-hidden');
    } else {
      welcomeEl.addClass('claudian-hidden');
    }
  }

  /**
   * Initializes the welcome greeting for a new tab without a conversation.
   * Called when a new tab is activated and has no conversation loaded.
   */
  initializeWelcome(): void {
    const welcomeEl = this.deps.getWelcomeEl();
    if (!welcomeEl) return;

    // Initialize file context to auto-attach the currently focused note
    const fileCtx = this.deps.getFileContextManager();
    fileCtx?.resetForNewConversation();
    fileCtx?.autoAttachActiveFile();

    const providerSummary = this.deps.getWelcomeProviderSummary?.();
    // A blank tab can change providers without replacing its DOM. In that case
    // the existing summary is stale and must be replaced, not merely detected.
    if (!welcomeEl.querySelector('.claudian-welcome-greeting') || providerSummary) {
      renderWelcomeContent(
        welcomeEl,
        this.getGreeting(),
        providerSummary,
        this.deps.getWelcomeHomeOptions?.(),
      );
    }

    this.updateWelcomeVisibility();
  }

  /** Re-renders the welcome/home surface after the interface locale changes. */
  refreshWelcomeLocale(): void {
    const welcomeEl = this.deps.getWelcomeEl();
    if (!welcomeEl) return;

    const existingGreeting =
      welcomeEl.querySelector('.claudian-home-greeting')?.textContent
      ?? welcomeEl.querySelector('.claudian-welcome-greeting')?.textContent
      ?? undefined;
    const providerSummary = this.deps.getWelcomeProviderSummary?.();
    renderWelcomeContent(
      welcomeEl,
      existingGreeting || this.getGreeting(),
      providerSummary,
      this.deps.getWelcomeHomeOptions?.(),
    );
    this.updateWelcomeVisibility();
  }

  // ============================================
  // Utilities
  // ============================================

  /** Generates a fallback title from the first message (used when AI fails). */
  generateFallbackTitle(firstMessage: string): string {
    const firstLine = firstMessage.trimStart().split(/[\r\n]/, 1)[0].trimEnd();
    const firstSentence = firstLine.split(/[.!?]/, 1)[0].trimEnd() || firstLine;
    let autoTitle = firstSentence.substring(0, 50);
    if (/[\uD800-\uDBFF]$/.test(autoTitle) && /^[\uDC00-\uDFFF]/.test(firstSentence.slice(50))) {
      autoTitle = autoTitle.slice(0, -1);
    }
    const suffix = firstSentence.length > 50 ? '...' : '';
    return `${autoTitle}${suffix}`;
  }

  /** Regenerates AI title for a conversation. */
  async regenerateTitle(conversationId: string): Promise<void> {
    const { plugin } = this.deps;
    if (!plugin.settings.enableAutoTitleGeneration) return;

    // Title generation is delegated to the active provider service
    const fullConv = await plugin.getConversationById(conversationId);
    if (!fullConv || fullConv.messages.length < 1) return;

    const titleService = this.deps.getTitleGenerationService();
    if (!titleService || titleService.canGenerate?.() === false) return;

    // Find first user message by role (not by index)
    const firstUserMsg = fullConv.messages.find(m => m.role === 'user');
    if (!firstUserMsg) return;

    const userContent = firstUserMsg.displayContent
      ?? extractUserDisplayContent(firstUserMsg.content)
      ?? firstUserMsg.content;

    const token = await plugin.beginTitleGeneration(conversationId, fullConv.title);
    if (!token) return;
    this.updateHistoryDropdown();
    await generateConversationTitle(plugin, titleService, conversationId, token, userContent,
      () => this.updateHistoryDropdown());
  }

  /** Formats a timestamp for display. */
  formatDate(timestamp: number): string {
    return formatActivity(timestamp);
  }

  formatMetadataDate(timestamp: number): string {
    return new Date(timestamp).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  formatMetadataDateTime(timestamp: number): string {
    return new Date(timestamp).toLocaleString(undefined, {
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      month: 'short',
      year: 'numeric',
    });
  }

  // ============================================
  // History Dropdown Rendering (for ClaudianView)
  // ============================================

  /**
   * Renders the history dropdown content to a provided container.
   * Used by ClaudianView to render the dropdown with custom selection callback.
   */
  renderHistoryDropdown(
    container: HTMLElement,
    options: HistorySurfaceRenderOptions,
  ): void {
    this.renderHistoryItems(container, {
      ...options,
      onRerender: options.onRerender
        ?? (() => this.renderHistoryDropdown(container, options)),
    });
  }
}
