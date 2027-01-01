import { Cleanup } from '@/core/Cleanup';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import type { ComposerDraftStorage } from '../../../core/bootstrap/ComposerDraftStorage';
import { agentAttentionIsBusy } from '../../../core/execution/AgentAttention';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import type { ProviderId } from '../../../core/providers/types';
import type { Conversation, ImageAttachment } from '../../../core/types';
import type { ChatExecutionCoordinator } from '../execution/ChatExecutionCoordinator';
import { SubagentManager } from '../services/SubagentManager';
import { ChatState } from '../state/ChatState';
import type { ChatStateCallbacks, QuotedMessage } from '../state/types';
import type { TabControllers, TabHydrationState, TabLifecycleState, TabServices } from '../tabs/types';
import { FileEditUndo } from './FileEditUndo';
import { NativeHistoryGuard } from './NativeHistoryGuard';
import { RuntimeComposer } from './RuntimeComposer';
import { RuntimeContext } from './RuntimeContext';
import { RuntimeDraftPersistence } from './RuntimeDraftPersistence';
import { RuntimeFollowUpPersistence } from './RuntimeFollowUpPersistence';
import { RuntimeMessagePresentation } from './RuntimeMessagePresentation';
import type { RuntimePresentation } from './RuntimePresentation';
import { createEmptyPresentationUI } from './RuntimePresentation';

export interface ConversationRuntimeBinding {
  conversationId: string | null;
  draftModel: string | null;
  id: string;
  lifecycleState: TabLifecycleState;
  providerId: ProviderId;
}

export interface RuntimePresentationCallbacks extends ChatStateCallbacks {
  onWorkChanged?: () => void;
}

export class ConversationRuntime {
  readonly fileEditUndo = new FileEditUndo();
  private readonly listeners = new Set<() => void>();
  private readonly presentationCallbacks = new Map<string, { callbacks: RuntimePresentationCallbacks }>();
  presentation: RuntimePresentation | null = null;
  releaseRegistration: (() => void) | null = null;
  retainedImages: ImageAttachment[] = [];
  retainedQuotes: QuotedMessage[] = [];
  retainedFileContext: { files: string[]; manualFiles?: string[]; currentNoteSent: boolean; sessionStarted: boolean } | null = null;
  hydrationWork: Promise<void> | null = null;
  private historyRetryWork: Promise<void> | null = null;
  readonly emptyUI = createEmptyPresentationUI();
  hydrationState: TabHydrationState;
  readonly controllers: Pick<TabControllers, 'inputController' | 'streamController' | 'conversationController'> = {
    inputController: null, streamController: null, conversationController: null,
  };
  private subagents: SubagentManager | null = null;
  readonly services: TabServices = (() => {
    const resolveSubagents = () => this.subagents ??= new SubagentManager(() => undefined,
      ProviderRegistry.getTaskResultInterpreter(this.providerId));
    return {
      get subagentManager() { return resolveSubagents(); },
      instructionRefineService: null, titleGenerationService: null,
    };
  })();
  readonly context = new RuntimeContext();
  readonly composer = new RuntimeComposer();
  readonly messagePresentation = new RuntimeMessagePresentation();
  /** Per-runtime provider/model reasoning choices; committed settings seed future tabs. */
  readonly reasoningReturnPoints = new Map<string, string>();
  readonly reasoningSelections = new Map<string, string>();
  readonly permissionSelections = new Map<ProviderId, string>();
  readonly serviceTierSelections = new Map<ProviderId, string>();
  private stopping: Promise<void> | null = null;
  private activeTurnValue: Promise<void> | null = null;
  private backgroundWork: Promise<void> = Promise.resolve();
  private backgroundWorkCount = 0;
  private backgroundWorkPauseDepth = 0;
  private taskCount = 0;
  private unsubscribeTasks?: () => void;
  private coordinator: ChatExecutionCoordinator | null = null;
  private nativeHistoryGuard: { conversationId: string; sessionId: string | null; guard: NativeHistoryGuard } | null = null;
  private nativeHistoryPreflightCount = 0;
  private draftPersistence: RuntimeDraftPersistence | null = null;
  private draftInitialization: Promise<void> | null = null;
  private followUpPersistence: RuntimeFollowUpPersistence | null = null;

  constructor(
    private readonly binding: ConversationRuntimeBinding,
    onWorkChanged?: () => void,
    readonly state: ChatState = new ChatState(),
  ) {
    this.hydrationState = binding.conversationId ? 'idle' : 'ready';
    this.presentationCallbacks.set('host', { callbacks: { ...state.callbacks, onWorkChanged } });
    state.callbacks = {
      onMessagesChanged: () => this.emit('onMessagesChanged'),
      onStreamingStateChanged: value => this.emit('onStreamingStateChanged', value),
      onRewindingStateChanged: value => this.emit('onRewindingStateChanged', value),
      onConversationChanged: value => {
        this.conversationId = value;
        this.emit('onConversationChanged', value);
      },
      onUsageChanged: value => this.emit('onUsageChanged', value),
      onTodosChanged: value => this.emit('onTodosChanged', value),
      onAttentionChanged: value => this.emit('onAttentionChanged', value),
      onAutoScrollChanged: value => this.emit('onAutoScrollChanged', value),
      onDiffNotesChanged: value => this.emit('onDiffNotesChanged', value),
    };
  }

  /** Keeps detached context aligned when the host reports a vault rename. */
  rewriteLinkedVaultPaths(rewrite: (path: string) => string): void {
    const context = this.context.snapshot;
    this.context.capture({
      ...context,
      currentNote: context.currentNote ? rewrite(context.currentNote) : undefined,
    });
    if (this.retainedFileContext) {
      this.retainedFileContext = {
        ...this.retainedFileContext,
        files: this.retainedFileContext.files.map(rewrite),
        manualFiles: this.retainedFileContext.manualFiles?.map(rewrite),
      };
    }
  }

  /** Retries only an explicitly incomplete idle projection; ordinary reattachment stays in memory. */
  retryIncompleteHistory(
    conversation: Conversation,
    load: () => Promise<Conversation | null>,
  ): Promise<void> {
    if (this.historyRetryWork) return this.historyRetryWork;
    if (this.hydrationState !== 'ready' || this.hasWork || this.conversationId !== conversation.id) {
      return Promise.resolve();
    }
    const history = ProviderRegistry.getConversationHistoryService(this.providerId);
    if (!history.needsConversationHistoryHydration?.(
      { ...conversation, messages: this.state.messages }, { projectionOnly: true },
    )) return Promise.resolve();
    const initialMessages = JSON.stringify(this.state.messages);
    const lifecycle = this.lifecycleState;
    const work = (async () => {
      let refreshed: Conversation | null;
      try { refreshed = await load(); } catch { return; }
      if (!refreshed || refreshed.id !== this.conversationId || refreshed.providerId !== this.providerId
        || this.hasWork || this.lifecycleState !== lifecycle || JSON.stringify(this.state.messages) !== initialMessages) return;
      this.state.messages = structuredClone(refreshed.messages);
    })();
    const pending = work.finally(() => { if (this.historyRetryWork === pending) this.historyRetryWork = null; });
    this.historyRetryWork = pending;
    this.hydrationWork = pending;
    return pending;
  }

  private getOrCreateNativeHistoryGuard(
    host: Pick<ChatFeatureHost, 'readNativeHistoryRevision' | 'reloadNativeHistory' | 'getConversationSync'>,
  ): { id: string; sessionId: string | null; guard: NativeHistoryGuard } | null {
    const id = this.conversationId;
    const closing = () => this.lifecycleState === 'closing';
    if (closing() || !id) return null;
    const history = ProviderRegistry.getConversationHistoryService(this.providerId);
    if (!history.readNativeHistoryRevision) return null;
    // Rewind can rebind the same conversation to a fork with no transcript until its first send.
    const currentSession = () => host.getConversationSync?.(id)?.sessionId ?? null;
    const sessionId = currentSession();
    if (this.nativeHistoryGuard?.conversationId !== id || this.nativeHistoryGuard.sessionId !== sessionId) {
      const guard = new NativeHistoryGuard(
        () => host.readNativeHistoryRevision(id),
        async () => {
          if (closing() || this.conversationId !== id || currentSession() !== sessionId || agentAttentionIsBusy(this.state.phase) || this.state.isRewinding
            || this.state.hasPendingConversationSave || this.hasBackgroundWork) return false;
          const before = JSON.stringify(this.state.messages);
          const coordinator = this.coordinator;
          const turn = this.nativeHistoryPreflightCount > 0 ? this.activeTurn : null;
          if (coordinator && coordinator.state !== 'absent') {
            if (turn && this.activeTurn === turn) {
              await coordinator.coolForHistoryRefresh(turn);
            } else {
              if (!coordinator.canCool()) return false;
              await coordinator.cool();
            }
          }
          if (closing() || this.conversationId !== id || currentSession() !== sessionId || this.state.isStreaming || (turn && this.activeTurn !== turn)
            || JSON.stringify(this.state.messages) !== before) return false;
          const conversation = await host.reloadNativeHistory(id);
          if (closing() || !conversation || this.conversationId !== id || currentSession() !== sessionId || this.state.isStreaming
            || (turn && this.activeTurn !== turn)
            || JSON.stringify(this.state.messages) !== before) return false;
          this.state.messages = structuredClone(conversation.messages);
          this.state.toolCallElements.clear();
          this.state.writeEditStates.clear();
          const messagesEl = this.presentation?.dom.messagesEl;
          const scrollAnchor = messagesEl ? captureScrollAnchor(messagesEl) : null;
          const isScrolledUp = scrollAnchor !== null;
          const welcome = this.messagePresentation.renderMessages(
            this.state.messages,
            () => this.controllers.conversationController?.getGreeting() ?? '',
            { windowed: !isScrolledUp, scrollToBottom: !isScrolledUp },
          );
          if (messagesEl && scrollAnchor) {
            restoreScrollAnchor(messagesEl, scrollAnchor);
          }
          if (this.presentation && welcome) this.presentation.dom.welcomeEl = welcome;
          this.controllers.conversationController?.updateWelcomeVisibility();
          return true;
        },
        // Hydration may have finished before this runtime observed its first revision.
        true,
      );
      this.nativeHistoryGuard = { conversationId: id, sessionId, guard };
    }
    return { id, sessionId, guard: this.nativeHistoryGuard.guard };
  }

  /**
   * Adopts the current native history revision after Claudian's own turn saves,
   * preventing the next send from cooling the warm process and wiping/re-rendering the transcript.
   */
  async observeNativeHistoryRevision(
    host: Pick<ChatFeatureHost, 'readNativeHistoryRevision' | 'reloadNativeHistory' | 'getConversationSync'>,
  ): Promise<void> {
    if (this.lifecycleState === 'closing' || this.hydrationState !== 'ready' || agentAttentionIsBusy(this.state.phase)) {
      return;
    }
    const entry = this.getOrCreateNativeHistoryGuard(host);
    if (!entry) return;
    await entry.guard.observeCurrent();
  }

  async ensureNativeHistoryCurrent(
    host: Pick<ChatFeatureHost, 'readNativeHistoryRevision' | 'reloadNativeHistory' | 'getConversationSync'>,
    options?: { preflight?: boolean },
  ): Promise<boolean> {
    const closing = () => this.lifecycleState === 'closing';
    if (closing()) return false;
    if (!this.conversationId || this.hydrationState !== 'ready') return true;
    if (agentAttentionIsBusy(this.state.phase)) return true;
    const entry = this.getOrCreateNativeHistoryGuard(host);
    if (!entry) return true;
    const { id, sessionId, guard } = entry;
    const currentSession = () => host.getConversationSync?.(id)?.sessionId ?? null;
    if (options?.preflight) this.nativeHistoryPreflightCount++;
    try {
      return await guard.check() && !closing() && this.conversationId === id && currentSession() === sessionId;
    } finally {
      if (options?.preflight) this.nativeHistoryPreflightCount--;
    }
  }

  get isRunning(): boolean {
    return this.state.isStreaming || this.activeTurn !== null || this.hasBackgroundWork
      || (this.coordinator?.hasSessionWork ?? false);
  }

  get hasWork(): boolean {
    return this.isRunning || this.state.requiresAction || this.state.isRewinding
      || this.state.hasPendingConversationSave || !!this.state.pendingNewSessionPlan;
  }

  /** Presentation-only input and review state have no durable replacement. */
  get canReleaseHistory(): boolean {
    if (!this.conversationId || this.lifecycleState === 'closing' || this.presentation
      || this.hasWork || this.stopping || this.historyRetryWork || this.hydrationState === 'loading'
      || this.nativeHistoryPreflightCount || this.state.isSwitchingConversation || this.state.isCreatingConversation
      || this.state.attention || this.state.diffNotes.length || this.state.followUps.items.length
      || this.state.followUps.editingMessage || this.retainedImages.length || this.retainedQuotes.length
      || this.retainedFileContext?.manualFiles?.length || this.composer.value || this.composer.snapshot.pickedSkills.length) {
      return false;
    }
    return !this.coordinator || this.coordinator.state === 'absent' || this.coordinator.canCool();
  }

  /** Cancels only this runtime; completion includes turn persistence. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    const activeTurn = this.activeTurn;
    this.state.pendingNewSessionPlan = null;
    const cleanup = new Cleanup();
    cleanup.attempt(() => this.controllers.inputController?.cancelStreaming());
    const sessionStop = cleanup.run(() => this.coordinator?.stopSessionWork(activeTurn));
    cleanup.attempt(() => this.state.dismissInteractions('cancelled'));
    this.stopping = (async () => {
      await Promise.all([cleanup.run(() => activeTurn ?? undefined), sessionStop]);
      await this.awaitBackgroundWork();
      this.state.pendingNewSessionPlan = null;
      cleanup.throwIfFailed('Conversation stop failed.');
    })().finally(() => { this.stopping = null; });
    return this.stopping;
  }

  /** A deferred attention reporter retains only runtime identity and numeric UI revision. */
  captureReviewableSettlement(...review: Parameters<ChatState['markReviewRequired']>): () => void {
    const stamp = {
      epoch: this.presentation?.epoch,
      revision: this.presentation?.getActivationRevision?.(),
      wasBackground: this.presentation?.isActive?.() !== true,
    };
    return () => {
      if (!this.presentation || (stamp.wasBackground
        && this.presentation.epoch === stamp.epoch
        && this.presentation.getActivationRevision?.() === stamp.revision)) {
        this.state.markReviewRequired(...review);
      }
    };
  }

  captureMetadataContext(): void {
    const ui = this.presentation?.ui;
    if (!ui || this.hydrationState !== 'ready') return;
    const previous = this.context.snapshot;
    this.context.capture({
      currentNote: ui.fileContextManager && !ui.promptEdit ? ui.fileContextManager.getCurrentNotePath() ?? undefined : previous.currentNote,
      externalContextPaths: ui.externalContextSelector?.getExternalContexts() ?? previous.externalContextPaths,
      enabledMcpServers: ui.mcpServerSelector ? [...ui.mcpServerSelector.getEnabledServers()] : previous.enabledMcpServers,
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  bindPresentationCallbacks(key: string, callbacks: RuntimePresentationCallbacks): () => void {
    const binding = { callbacks };
    this.presentationCallbacks.set(key, binding);
    return () => { if (this.presentationCallbacks.get(key) === binding) this.presentationCallbacks.delete(key); };
  }

  private emit<K extends keyof RuntimePresentationCallbacks>(key: K, ...args: Parameters<NonNullable<RuntimePresentationCallbacks[K]>>): void {
    for (const binding of this.presentationCallbacks.values()) {
      const callback = binding.callbacks[key] as ((...values: typeof args) => void) | undefined;
      callback?.(...args);
    }
    for (const listener of this.listeners) listener();
  }

  get id(): string { return this.binding.id; }
  get lifecycleState(): TabLifecycleState { return this.binding.lifecycleState; }
  set lifecycleState(value: TabLifecycleState) {
    // Late warm/cold notifications must not resurrect a retired runtime.
    if (this.binding.lifecycleState !== 'closing') this.binding.lifecycleState = value;
  }
  get providerId(): ProviderId { return this.binding.providerId; }
  set providerId(value: ProviderId) { this.binding.providerId = value; }
  get conversationId(): string | null { return this.binding.conversationId; }
  set conversationId(value: string | null) {
    if (this.binding.conversationId === value) return;
    this.fileEditUndo.clear();
    this.binding.conversationId = value;
    this.draftPersistence?.rebind(value
      ? { scope: 'conversation', id: value }
      : { scope: 'tab', id: this.id });
    void this.followUpPersistence?.bind(value);
  }

  initializeComposerDraft(storage: ComposerDraftStorage, onError: (error: unknown) => void): Promise<void> {
    if (this.draftInitialization) return this.draftInitialization;
    const identity = this.conversationId
      ? { scope: 'conversation' as const, id: this.conversationId }
      : { scope: 'tab' as const, id: this.id };
    const persistence = new RuntimeDraftPersistence(this.composer, storage, identity, onError);
    this.draftPersistence = persistence;
    this.draftInitialization = persistence.initialize().catch(error => {
      onError(error);
    });
    return this.draftInitialization;
  }

  async flushComposerDraft(): Promise<void> { await this.draftPersistence?.flush(); }

  initializeFollowUps(storage: ComposerDraftStorage, onError: (error: unknown) => void): Promise<void> {
    this.followUpPersistence ??= new RuntimeFollowUpPersistence(this.state.followUps, storage, onError);
    return this.followUpPersistence.bind(this.conversationId).catch(() => undefined);
  }

  async flushFollowUps(): Promise<void> { await this.followUpPersistence?.flush(); }

  get hasFollowUpPersistence(): boolean { return this.followUpPersistence !== null; }

  async disposeFollowUps(): Promise<void> {
    const persistence = this.followUpPersistence;
    this.followUpPersistence = null;
    await persistence?.dispose();
  }

  async disposeComposerDraft(): Promise<void> {
    const persistence = this.draftPersistence;
    this.draftPersistence = null;
    await persistence?.dispose();
  }

  async discardComposerDraft(): Promise<void> {
    const persistence = this.draftPersistence;
    this.draftPersistence = null;
    await persistence?.discard();
  }
  /** An explicit draft must survive a disappearing catalog entry until the user reselects. */
  explicitDraftModel = false;

  get draftModel(): string | null { return this.binding.draftModel; }
  set draftModel(value: string | null) { this.binding.draftModel = value; }
  get executionCoordinator(): ChatExecutionCoordinator | null { return this.coordinator; }
  get activeTurn(): Promise<void> | null { return this.activeTurnValue; }
  get hasBackgroundWork(): boolean { return this.backgroundWorkCount > 0; }
  set activeTurn(value: Promise<void> | null) {
    const wasWorking = this.activeTurnValue !== null;
    this.activeTurnValue = value;
    if (wasWorking !== (value !== null)) this.emit('onWorkChanged');
    if (value === null) this.coordinator?.notifyMayCool();
  }

  setExecutionCoordinator(coordinator: ChatExecutionCoordinator | null): void {
    if (coordinator === this.coordinator) return;
    this.unsubscribeTasks?.();
    this.coordinator = coordinator;
    const refreshTasks = () => {
      const count = coordinator?.getBackgroundTasks?.().length ?? 0;
      if (this.taskCount === count) return;
      this.taskCount = count;
      for (const listener of this.listeners) listener();
    };
    this.unsubscribeTasks = coordinator?.subscribeBackgroundTasks?.(refreshTasks);
    refreshTasks();
  }

  /** Display only. Session ownership and cooling remain provider decisions. */
  get backgroundTaskCount(): number {
    return this.taskCount;
  }

  async disposeExecutionCoordinator(): Promise<void> {
    const coordinator = this.coordinator;
    this.setExecutionCoordinator(null);
    await coordinator?.dispose();
  }

  disposeModels(): void {
    this.fileEditUndo.clear();
    this.controllers.streamController?.dispose();
    this.subagents?.clear();
    this.state.response.reset();
  }

  enqueueBackgroundWork(work: () => Promise<void>): Promise<void> | null {
    if (this.lifecycleState === 'closing' || this.backgroundWorkPauseDepth > 0) return null;

    this.backgroundWorkCount++;
    const pending = this.backgroundWork
      .catch(() => undefined)
      .then(work);
    this.backgroundWork = pending;
    this.emit('onWorkChanged');
    void pending.then(
      () => {
        this.backgroundWorkCount = Math.max(0, this.backgroundWorkCount - 1);
        this.emit('onWorkChanged');
      },
      () => {
        this.backgroundWorkCount = Math.max(0, this.backgroundWorkCount - 1);
        this.emit('onWorkChanged');
      },
    );
    return pending;
  }

  async awaitBackgroundWork(): Promise<void> {
    await this.backgroundWork.catch(() => undefined);
  }

  pauseBackgroundWork(): void {
    this.backgroundWorkPauseDepth++;
  }

  resumeBackgroundWork(): void {
    this.backgroundWorkPauseDepth = Math.max(0, this.backgroundWorkPauseDepth - 1);
  }
}

interface ScrollAnchor {
  readonly scrollTop: number;
  readonly messageId?: string;
  readonly messageIndex?: number;
  readonly offsetTop?: number;
}

const SCROLLED_UP_THRESHOLD_PX = 40;
const SCROLL_ANCHOR_SETTLE_MS = 450;

function captureScrollAnchor(messagesEl: HTMLElement): ScrollAnchor | null {
  const scrollTop = messagesEl.scrollTop;
  const isScrolledUp = messagesEl.scrollHeight > messagesEl.clientHeight
    && messagesEl.scrollHeight - scrollTop - messagesEl.clientHeight > SCROLLED_UP_THRESHOLD_PX;
  if (!isScrolledUp) return null;

  const viewportTop = messagesEl.getBoundingClientRect?.().top ?? 0;
  const candidates = Array.from(messagesEl.querySelectorAll<HTMLElement>('.claudian-message[data-message-id]'));
  for (let i = 0; i < candidates.length; i++) {
    const el = candidates[i];
    const rect = el.getBoundingClientRect?.();
    if (!rect || rect.bottom <= viewportTop) continue;
    const messageId = el.dataset.messageId;
    return {
      scrollTop,
      ...(messageId ? { messageId } : {}),
      messageIndex: i,
      offsetTop: rect.top - viewportTop,
    };
  }
  return { scrollTop };
}

function restoreScrollAnchor(messagesEl: HTMLElement, anchor: ScrollAnchor): void {
  const apply = (): void => {
    if (anchor.offsetTop !== undefined) {
      const candidates = Array.from(
        messagesEl.querySelectorAll<HTMLElement>('.claudian-message[data-message-id]'),
      );
      const target = (anchor.messageId
        ? candidates.find(el => el.dataset.messageId === anchor.messageId)
        : undefined)
        ?? (anchor.messageIndex !== undefined ? candidates[anchor.messageIndex] : undefined);
      if (target) {
        const viewportTop = messagesEl.getBoundingClientRect?.().top ?? 0;
        const targetTop = target.getBoundingClientRect?.().top ?? 0;
        const delta = (targetTop - viewportTop) - anchor.offsetTop;
        if (Math.abs(delta) > 0.5) {
          messagesEl.scrollTop = Math.max(0, messagesEl.scrollTop + delta);
        }
        return;
      }
    }
    messagesEl.scrollTop = anchor.scrollTop;
  };

  apply();

  const ownerWindow = messagesEl.ownerDocument?.defaultView;
  const Mutation = ownerWindow?.MutationObserver;
  if (!ownerWindow || !Mutation) return;

  let frameId: number | null = null;
  let timerId: number | null = null;
  const userIntentEvents = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;

  const stop = (): void => {
    observer.disconnect();
    if (frameId !== null) {
      ownerWindow.cancelAnimationFrame?.(frameId);
      frameId = null;
    }
    if (timerId !== null) {
      ownerWindow.clearTimeout(timerId);
      timerId = null;
    }
    for (const eventName of userIntentEvents) {
      messagesEl.removeEventListener(eventName, stop);
    }
  };

  const scheduleApply = (): void => {
    if (frameId !== null) return;
    if (typeof ownerWindow.requestAnimationFrame !== 'function') {
      apply();
      return;
    }
    frameId = ownerWindow.requestAnimationFrame(() => {
      frameId = null;
      apply();
    });
  };

  const observer = new Mutation(scheduleApply);
  observer.observe(messagesEl, { childList: true, subtree: true });
  for (const eventName of userIntentEvents) {
    messagesEl.addEventListener(eventName, stop, { passive: true });
  }
  timerId = ownerWindow.setTimeout(stop, SCROLL_ANCHOR_SETTLE_MS);
}
