import {
  computeConversationInputDigest,
  CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
  type ConversationInputRecord,
} from '@/core/bootstrap/ConversationInputLedgerStorage';
import type {
  BackgroundTurnCompletionDropCause,
  BackgroundTurnCompletionDropReport,
  ChatRewindMode,
  ChatRewindOptions,
  ChatRewindPreview,
  ChatRewindResult,
  ConversationBranchRecoveryRequest,
  ConversationBranchRequest,
  ConversationBranchResult,
  ConversationBranchState,
  ProviderApprovalInteractionResponse,
  ProviderBackgroundTask,
  ProviderExecutionBackend,
  ProviderExecutionConfiguration,
  ProviderExecutionDiagnostics,
  ProviderExecutionEvent,
  ProviderExecutionInvalidationReason,
  ProviderExecutionLifecycleRegistry,
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderExecutionSession,
  ProviderInteractionDismissReason,
  ProviderInteractionPort,
  ProviderNativeResumeSeed,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
  ProviderToolPolicy,
} from '@/core/execution';
import {
  isBranchableExecutionSession,
  isModeConfigurableExecutionSession,
  isRewindableExecutionSession,
  isSteerableExecutionSession,
} from '@/core/execution';
import type {
  ChatMessage,
  ForkSource,
  ImageAttachment,
  ProviderId,
} from '@/core/types';
import { t } from '@/i18n/i18n';
import { throwIfAborted } from '@/utils/abort';
import { toError } from '@/utils/error';

import {
  ExecutionSessionSupervisor,
} from './ExecutionSessionSupervisor';
import type { WarmExecutionPool } from './WarmExecutionPool';

export type ChatExecutionCoordinatorState =
  | 'absent'
  | 'idle'
  | 'active'
  | 'stale'
  | 'disposed';

export interface ChatExecutionConversationBinding {
  readonly conversationId: string;
  readonly providerId: ProviderId;
  readonly resumeSeed?: ProviderNativeResumeSeed;
}

export interface ChatTurnMessageBinding {
  readonly user: ChatMessage;
  readonly assistant: ChatMessage;
}

export interface ChatTurnSubmission {
  readonly inputRecordId: string;
  readonly localMessageId?: string;
  readonly userTurnOrdinal: number;
  readonly timestamp: number;
  readonly rawDisplayText: string;
  readonly canonicalText: string;
  readonly images: readonly ImageAttachment[];
  readonly context?: ProviderExecutionRequest['context'];
  readonly conversationHistory?: readonly ChatMessage[];
  readonly configuration: ProviderExecutionConfiguration;
  readonly toolPolicy: ProviderToolPolicy;
  readonly diagnostics?: ProviderExecutionDiagnostics;
  readonly messages?: ChatTurnMessageBinding;
}

export interface ChatExecutionPersistence {
  registerExecutionBinding(
    conversationId: string,
    bindingId: string,
    providerGeneration: number,
  ): void;
  persistExecutionSnapshot(
    conversationId: string,
    bindingId: string,
    providerGeneration: number,
    snapshot: ProviderSessionSnapshot,
  ): Promise<boolean>;
  releaseExecutionBinding(conversationId: string, bindingId: string): void;
  stageConversationInput(
    conversationId: string,
    record: ConversationInputRecord,
  ): Promise<void>;
  acceptConversationInput(
    conversationId: string,
    recordId: string,
    nativeIds?: {
      providerUserMessageId?: string;
      providerAssistantMessageId?: string;
    },
  ): Promise<void>;
  discardStagedConversationInput(
    conversationId: string,
    recordId: string,
  ): Promise<void>;
  discardIncompleteConversationInput(
    conversationId: string,
    recordId: string,
  ): Promise<void>;
  copyConversationInputsForFork(
    sourceConversationId: string,
    targetConversationId: string,
    throughAssistantCheckpointId?: string,
  ): Promise<void>;
  truncateConversationInputsFrom(
    conversationId: string,
    inputIdentity: string,
  ): Promise<void>;
}

export type MissingProviderSessionResolution =
  | 'deleted'
  | 'reset'
  | 'preserved'
  | 'not_found';

export interface ChatExecutionEventContext {
  readonly conversationId: string;
  readonly bindingId: string;
  readonly providerGeneration: number;
  readonly session: ProviderExecutionSession;
  readonly inputRecordId?: string;
}

export interface ChatExecutionCoordinatorDeps {
  readonly lifecycleRegistry: ProviderExecutionLifecycleRegistry;
  readonly resolveBackend: (providerId: ProviderId) => ProviderExecutionBackend;
  readonly onBackgroundTurnCompletionDropped?: (
    report: BackgroundTurnCompletionDropReport,
  ) => void;
  readonly persistence: ChatExecutionPersistence;
  readonly interactionPort: ProviderInteractionPort;
  readonly vaultWorkingDirectory: string;
  readonly createId: () => string;
  readonly onRequestedEvent?: (
    event: ProviderExecutionEvent,
    context: ChatExecutionEventContext,
  ) => void | Promise<void>;
  readonly onSessionEvent?: (
    event: ProviderSessionEvent,
    context: ChatExecutionEventContext,
  ) => void | Promise<void>;
  readonly resolveMissingProviderSession: (
    conversationId: string,
    missingProviderSessionId?: string,
  ) => Promise<MissingProviderSessionResolution>;
  readonly onError?: (error: unknown) => void;
  readonly warmExecution?: {
    readonly ownerId: string;
    readonly pool: WarmExecutionPool;
    readonly canCool: () => boolean;
    readonly canCoolForHistoryRefresh?: (turn: Promise<void>) => boolean;
    readonly onWarmStateChanged?: (isWarm: boolean) => void;
  };
}

export interface ChatExecutionResult {
  readonly status:
    | 'completed'
    | 'cancelled'
    | 'error'
    | 'missing-session'
    | 'invalidated';
  readonly accepted: boolean;
  readonly planCompleted: boolean;
  readonly nativeUserMessageId?: string;
  readonly nativeAssistantMessageId?: string;
  readonly nativeCheckpointId?: string;
  readonly error?: Extract<ProviderExecutionEvent, { type: 'execution_error' }>;
  readonly missingSessionResolution?: MissingProviderSessionResolution;
}

interface SessionBinding {
  readonly conversation: ChatExecutionConversationBinding;
  readonly bindingId: string;
  readonly generation: number;
  readonly session: ProviderExecutionSession;
  lastSnapshotRevision: number;
  pendingWorkCount: number;
  sessionSequence: number;
  readonly backgroundSequences: Map<string, number>;
  readonly completedBackgroundTurns: Set<string>;
}

interface ActiveExecution {
  readonly binding: SessionBinding;
  readonly run: ProviderExecutionRun;
  readonly requestController: AbortController;
  readonly inputRecordId: string;
  readonly hasImages: boolean;
  readonly messages?: ChatTurnMessageBinding;
  terminationOverride: 'cancelled' | 'invalidated' | null;
}

interface PendingInteraction {
  readonly sessionInstanceId: string;
  readonly turnId: string;
}

interface PendingSteerAttempt {
  readonly conversationId: string;
  readonly inputRecordId: string;
  acceptedByProviderEvent: boolean;
  acceptancePromise: Promise<void> | null;
  nativeUserMessageAcceptancePromise: Promise<void> | null;
}

export class ChatExecutionInteractionStaleError extends Error {
  constructor(readonly interactionId: string) {
    super(`Provider interaction is stale: ${interactionId}`);
    this.name = 'ChatExecutionInteractionStaleError';
  }
}

export class ChatExecutionPreHandoffError extends Error {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = 'ChatExecutionPreHandoffError';
    this.cause = cause;
  }
}

export class ChatExecutionCoordinator {
  private readonly supervisor: ExecutionSessionSupervisor;
  private readonly fencedInteractionPort: ProviderInteractionPort;
  private conversation: ChatExecutionConversationBinding | null = null;
  private sessionBinding: SessionBinding | null = null;
  private activeExecution: ActiveExecution | null = null;
  private requestController: AbortController | null = null;
  private readonly backgroundTaskListeners = new Set<() => void>();
  private readonly pendingInteractions = new Map<string, PendingInteraction>();
  private readonly pendingSteerAttempts = new Map<string, PendingSteerAttempt>();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private stale = false;
  private branchRecoveryRequired = false;
  private protectedOperationCount = 0;
  private conversationBindingGeneration = 0;
  private preparationTail: Promise<void> = Promise.resolve();
  /** Settles once every released binding has persisted its final state and given up its claim. */
  private bindingReleases: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ChatExecutionCoordinatorDeps) {
    this.supervisor = new ExecutionSessionSupervisor(deps.lifecycleRegistry);
    this.fencedInteractionPort = this.createInteractionPort();
  }

  get state(): ChatExecutionCoordinatorState {
    if (this.disposed) return 'disposed';
    if (this.activeExecution) return 'active';
    if (this.stale) return 'stale';
    return this.sessionBinding ? 'idle' : 'absent';
  }

  get snapshot(): ProviderSessionSnapshot | null {
    return this.sessionBinding?.session.getSnapshot() ?? null;
  }

  isEventContextCurrent(context: ChatExecutionEventContext): boolean {
    const binding = this.sessionBinding;
    return Boolean(
      binding
      && binding.conversation.conversationId === context.conversationId
      && binding.bindingId === context.bindingId
      && binding.generation === context.providerGeneration
      && binding.session === context.session
      && this.isBindingCurrent(binding),
    );
  }

  async bindConversation(
    conversation: ChatExecutionConversationBinding | null,
  ): Promise<void> {
    await this.runProtectedOperation(() => this.bindConversationProtected(conversation));
  }

  private async bindConversationProtected(
    conversation: ChatExecutionConversationBinding | null,
  ): Promise<void> {
    this.assertAvailable();
    if (sameConversationBinding(this.conversation, conversation)) {
      this.conversation = conversation;
      return;
    }

    this.conversationBindingGeneration += 1;
    this.invalidateActiveExecution('invalidated', 'conversation-switched');
    this.pendingSteerAttempts.clear();
    this.conversation = conversation;
    this.branchRecoveryRequired = false;
    this.stale = false;
    await this.releaseSessionBinding();
  }

  async prepare(): Promise<void> {
    await this.runProtectedOperation(() => this.enqueuePreparation());
  }

  private enqueuePreparation(): Promise<void> {
    const pending = this.preparationTail
      .catch(() => undefined)
      .then(() => this.prepareSession());
    this.preparationTail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending;
  }

  private async prepareSession(): Promise<void> {
    // A release can start while this waits; nothing below awaits before registering, so once the barrier is
    // unchanged after settling, no release can start before the claim.
    await this.waitForBindingReleases();
    this.assertAvailable();
    const conversation = this.requireConversation();
    const bindingGeneration = this.conversationBindingGeneration;
    await this.acquireWarmSlot();
    if (!this.isPreparationCurrent(conversation, bindingGeneration)) {
      this.releaseWarmSlot();
      return;
    }
    if (this.sessionBinding && this.isBindingCurrent(this.sessionBinding)) return;
    // Warm-slot acquisition awaits, so release the barrier once more immediately before registering the claim.
    await this.waitForBindingReleases();
    if (!this.isPreparationCurrent(conversation, bindingGeneration)) {
      this.releaseWarmSlot();
      return;
    }
    if (this.sessionBinding && this.isBindingCurrent(this.sessionBinding)) return;
    try {
      const backend = this.deps.resolveBackend(conversation.providerId);
      if (backend.providerId !== conversation.providerId) {
        throw new Error(
          `Execution backend provider mismatch: expected ${conversation.providerId}, got ${backend.providerId}`,
        );
      }

      const supervised = this.supervisor.acquire(
        backend,
        {
          lifecycle: 'persistent',
          nativePersistence: 'enabled',
          resumeSeed: conversation.resumeSeed,
          vaultWorkingDirectory: this.deps.vaultWorkingDirectory,
          interactionPort: this.fencedInteractionPort,
        },
        (reason, released) => this.handleLeaseInvalidation(reason, released),
        (event) => this.handleSessionEvent(event),
      );
      const binding: SessionBinding = {
        conversation,
        bindingId: this.deps.createId(),
        generation: supervised.generation,
        session: supervised.session,
        lastSnapshotRevision: -1,
        pendingWorkCount: 0,
        sessionSequence: 0,
        backgroundSequences: new Map(),
        completedBackgroundTurns: new Set(),
      };
      this.sessionBinding = binding;
      this.stale = false;
      if (this.getBackgroundTasks().length) this.publishBackgroundTasks();
      this.deps.persistence.registerExecutionBinding(
        conversation.conversationId,
        binding.bindingId,
        binding.generation,
      );
      try {
        await this.persistSnapshot(binding, binding.session.getSnapshot());
        if (
          this.isBindingCurrent(binding)
          && this.isPreparationCurrent(conversation, bindingGeneration)
        ) {
          this.deps.warmExecution?.onWarmStateChanged?.(true);
        }
      } catch (error) {
        await this.releaseSessionBinding();
        throw error;
      }
    } catch (error) {
      if (!this.sessionBinding) {
        this.releaseWarmSlot();
      }
      throw error;
    }
  }

  async execute(submission: ChatTurnSubmission): Promise<ChatExecutionResult> {
    return this.runProtectedOperation(() => this.executeProtected(submission));
  }

  private async executeProtected(
    submission: ChatTurnSubmission,
  ): Promise<ChatExecutionResult> {
    this.assertAvailable();
    if (this.branchRecoveryRequired) {
      throw new ChatExecutionPreHandoffError('Conversation branch recovery must finish before sending.');
    }
    if (this.activeExecution) {
      throw new Error('A chat execution is already active');
    }
    if (this.requestController) {
      throw new Error('A chat execution is already preparing');
    }
    const requestController = new AbortController();
    try {
      this.requestController = requestController;
      const conversation = this.requireConversation();
      const record = createInputRecord(submission);
      try {
        await this.deps.persistence.stageConversationInput(
          conversation.conversationId,
          record,
        );
      } catch (error) {
        throw new ChatExecutionPreHandoffError(error);
      }

      let binding: SessionBinding;
      let run: ProviderExecutionRun;
      try {
        if (!sameConversationBinding(conversation, this.conversation)) {
          throw new Error('Chat execution binding changed before provider handoff');
        }
        throwIfAborted(requestController.signal, 'Turn cancelled before provider handoff');
        await this.prepare();
        if (!sameConversationBinding(conversation, this.conversation)) {
          throw new Error('Chat execution binding changed before provider handoff');
        }
        throwIfAborted(requestController.signal, 'Turn cancelled before provider handoff');
        binding = this.requireCurrentSessionBinding();
        run = binding.session.execute(
          createExecutionRequest(submission, requestController.signal),
        );
      } catch (error) {
        try {
          await this.discardPreSendRecord(conversation.conversationId, record.id);
        } catch (discardError) {
          throw new ChatExecutionPreHandoffError(discardError);
        }
        throw new ChatExecutionPreHandoffError(error);
      }

      const active: ActiveExecution = {
        binding,
        run,
        requestController,
        inputRecordId: record.id,
        hasImages: submission.images.length > 0,
        messages: submission.messages,
        terminationOverride: null,
      };
      this.activeExecution = active;

      try {
        return await this.consumeRequestedEvents(active);
      } finally {
        this.dismissInteractionsForTurn(active.run.turnId, 'native-rejected');
        if (this.activeExecution === active) {
          this.activeExecution = null;
        }
      }
    } finally {
      if (this.requestController === requestController) {
        this.requestController = null;
      }
    }
  }

  get blocksStreamingFork(): boolean {
    const binding = this.sessionBinding;
    return !!binding && this.isBindingCurrent(binding) && binding.session.blocksStreamingFork?.() === true;
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    const binding = this.sessionBinding;
    if (!binding || !this.isBindingCurrent(binding)) return [];
    return binding.session.getBackgroundTasks?.() ?? [];
  }

  openBackgroundTaskTranscript(id: string) {
    const binding = this.sessionBinding;
    if (!binding || !this.isBindingCurrent(binding)) return null;
    const read = binding.session.getBackgroundTasks?.().find(task => task.id === id)?.readTranscript;
    if (!read) return null;
    return {
      read: async () => {
        if (!this.isBindingCurrent(binding)) return null;
        const messages = await read();
        return this.isBindingCurrent(binding) ? messages : null;
      },
      isRunning: () => this.isBindingCurrent(binding)
        && binding.session.getBackgroundTasks?.().some(task => task.id === id) === true,
    };
  }

  subscribeBackgroundTasks(listener: () => void): () => void {
    if (this.disposed) return () => undefined;
    this.backgroundTaskListeners.add(listener);
    return () => { this.backgroundTaskListeners.delete(listener); };
  }

  async stopBackgroundTask(id: string): Promise<boolean> {
    const binding = this.sessionBinding;
    if (!binding || !this.isBindingCurrent(binding)
      || !binding.session.getBackgroundTasks?.().some(task => task.id === id)) return false;
    try {
      const stopped = await binding.session.stopBackgroundTask?.(id);
      return this.isBindingCurrent(binding) && stopped === true;
    } catch (error) {
      if (!this.isBindingCurrent(binding)) return false;
      throw error;
    }
  }

  private publishBackgroundTasks(): void {
    for (const listener of this.backgroundTaskListeners) {
      try {
        listener();
      } catch {
        // Presentation failures must not prevent binding release.
      }
    }
  }

  get hasSessionWork(): boolean {
    return this.activeExecution !== null || (this.sessionBinding?.session.hasBackgroundWork?.() ?? false);
  }

  /** Explicit whole-session Stop, including provider-owned background work. */
  async stopSessionWork(waitForTurn?: Promise<void> | null): Promise<void> {
    this.cancel();
    const binding = this.sessionBinding;
    binding?.session.cancel();
    try {
      await waitForTurn;
    } finally {
      // Some providers only cancel their active run. Release residual native
      // child work after turn persistence, without stopping a replacement binding.
      if (binding && this.sessionBinding === binding
        && binding.session.hasBackgroundWork?.() && !this.activeExecution) {
        await this.runProtectedOperation(async () => {
          try {
            await this.persistSnapshot(binding, binding.session.getSnapshot());
          } finally {
            if (this.sessionBinding === binding && !this.activeExecution) {
              await this.releaseSessionBinding();
            }
          }
        });
      }
    }
  }

  cancel(): void {
    this.requestController?.abort();
    const active = this.activeExecution;
    if (!active) return;
    active.terminationOverride = 'cancelled';
    active.requestController.abort();
    this.dismissInteractionsForTurn(active.run.turnId, 'cancelled');
    active.run.cancel();
  }

  /**
   * Offers the session's recent auto-review denials for a one-shot re-approval. The picker is not a
   * turn: it creates no boundary, and a stale binding or selection approves nothing.
   */
  async approveRecentDenial(): Promise<'approved' | 'empty' | 'dismissed'> {
    return this.runProtectedOperation(async () => {
      const binding = this.sessionBinding;
      const denials = binding?.session.getReviewDenials?.() ?? [];
      if (!binding || denials.length === 0) return 'empty';
      const interactionId = this.deps.createId();
      let response: ProviderApprovalInteractionResponse;
      try {
        response = await this.deps.interactionPort.requestApproval({
          decisionOptions: denials.map(({ description, label, value }) => ({ description, label, value })),
          description: t('chat.approval.review.pickerSubtitle'),
          input: {},
          interactionId,
          kind: 'approval',
          presentation: 'action-picker',
          sessionInstanceId: binding.session.sessionInstanceId,
          toolName: '/approve',
          turnId: interactionId,
        }, new AbortController().signal);
      } catch (error) {
        if (error instanceof ChatExecutionInteractionStaleError) return 'dismissed';
        throw error;
      }
      if (response.interactionId !== interactionId || !this.isBindingCurrent(binding)) return 'dismissed';
      const decision = response.decision;
      const value = typeof decision === 'object' && decision.type === 'select-option' ? decision.value : undefined;
      const selected = denials.find(option => option.value === value);
      if (!selected) return 'dismissed';
      return await selected.approve() ? 'approved' : 'dismissed';
    });
  }

  async steer(submission: ChatTurnSubmission): Promise<boolean> {
    return this.runProtectedOperation(() => this.steerProtected(submission));
  }

  private async steerProtected(submission: ChatTurnSubmission): Promise<boolean> {
    if (this.branchRecoveryRequired) return false;
    this.assertAvailable();
    await this.touchWarmSlot();
    const binding = this.requireCurrentSessionBinding();
    if (!isSteerableExecutionSession(binding.session)) return false;
    const record = createInputRecord(submission);
    try {
      await this.deps.persistence.stageConversationInput(
        binding.conversation.conversationId,
        record,
      );
    } catch (error) {
      throw new ChatExecutionPreHandoffError(error);
    }
    const attempt: PendingSteerAttempt = {
      acceptedByProviderEvent: false,
      acceptancePromise: null,
      conversationId: binding.conversation.conversationId,
      inputRecordId: record.id,
      nativeUserMessageAcceptancePromise: null,
    };
    this.pendingSteerAttempts.set(record.id, attempt);
    const controller = new AbortController();
    let retainForReconciliation = false;
    try {
      let accepted: boolean;
      try {
        accepted = await binding.session.steer(
          createExecutionRequest(submission, controller.signal),
        );
      } catch (error) {
        if (!attempt.acceptedByProviderEvent) {
          retainForReconciliation = true;
          throw error;
        }
        await this.acceptPendingSteerAttempt(attempt);
        return true;
      }

      if (attempt.acceptedByProviderEvent) {
        await this.acceptPendingSteerAttempt(attempt);
        return true;
      }
      if (!accepted) {
        try {
          await this.deps.persistence.discardStagedConversationInput(
            binding.conversation.conversationId,
            record.id,
          );
        } catch (error) {
          throw new ChatExecutionPreHandoffError(error);
        }
        return false;
      }
      retainForReconciliation = true;
      await this.acceptPendingSteerAttempt(attempt);
      return true;
    } finally {
      if (
        !retainForReconciliation
        && this.pendingSteerAttempts.get(record.id) === attempt
      ) {
        this.pendingSteerAttempts.delete(record.id);
      }
    }
  }

  get supportsConversationBranches(): boolean {
    const binding = this.sessionBinding;
    return !!binding && this.isBindingCurrent(binding) && isBranchableExecutionSession(binding.session);
  }

  async getConversationBranches(messages: readonly ChatMessage[] = []): Promise<ConversationBranchState> {
    const binding = this.sessionBinding;
    if (!binding || !this.isBindingCurrent(binding) || !isBranchableExecutionSession(binding.session)) {
      return { branches: {}, userMessageIds: {} };
    }
    const result = await binding.session.getConversationBranches(messages);
    return this.isBindingCurrent(binding) ? result : { branches: {}, userMessageIds: {} };
  }

  navigateConversationBranch(request: ConversationBranchRequest): Promise<ConversationBranchResult> {
    return this.changeConversationBranch(request);
  }

  reconcileConversationBranch(request: ConversationBranchRecoveryRequest): Promise<ConversationBranchResult> {
    return this.changeConversationBranch(request);
  }

  private async changeConversationBranch(
    request: ConversationBranchRequest | ConversationBranchRecoveryRequest,
  ): Promise<ConversationBranchResult> {
    if (this.branchRecoveryRequired && 'userMessageId' in request) {
      return { status: 'recovery-required', error: 'Reconcile the current branch before navigating again.' };
    }
    const binding = this.sessionBinding;
    if (this.requestController || this.protectedOperationCount > 0
      || (binding?.session.hasBackgroundWork?.() ?? false) || this.pendingInteractions.size) {
      return { status: 'failed', error: 'Conversation is busy.' };
    }
    const controller = new AbortController();
    this.requestController = controller;
    const conversation = this.conversation;
    const abort = () => controller.abort(request.signal?.reason);
    request.signal?.addEventListener('abort', abort, { once: true });
    if (request.signal?.aborted) abort();
    try {
      return await this.runProtectedOperation(async () => {
        await this.prepare();
        const binding = this.requireCurrentSessionBinding();
        if (conversation !== this.conversation || !isBranchableExecutionSession(binding.session)) {
          return { status: 'failed', error: 'Conversation branching is unavailable.' };
        }
        if (controller.signal.aborted) return { status: 'cancelled' };
        const result = 'userMessageId' in request
          ? await binding.session.navigateConversationBranch({ ...request, signal: controller.signal })
          : await binding.session.reconcileConversationBranch({ ...request, signal: controller.signal });
        if (!this.isBindingCurrent(binding)) return { status: 'failed', error: 'Conversation changed during branching.' };
        try {
          await this.persistSnapshot(binding, binding.session.getSnapshot(), true);
          if (result.status !== 'failed') this.branchRecoveryRequired = result.status === 'recovery-required';
          return result;
        } catch (error) {
          this.branchRecoveryRequired = true;
          return {
            status: 'recovery-required',
            error: String(error),
            ...('messages' in result ? { messages: result.messages } : {}),
          };
        }
      });
    } catch (error) {
      return { status: 'failed', error: String(error) };
    } finally {
      request.signal?.removeEventListener('abort', abort);
      if (this.requestController === controller) this.requestController = null;
    }
  }

  async acceptSteerFromProviderEvent(
    inputRecordId: string,
    nativeUserMessageId?: string,
  ): Promise<boolean> {
    const attempt = this.pendingSteerAttempts.get(inputRecordId);
    if (!attempt) return false;

    attempt.acceptedByProviderEvent = true;
    try {
      await this.acceptPendingSteerAttempt(attempt, nativeUserMessageId);
      return true;
    } finally {
      if (this.pendingSteerAttempts.get(inputRecordId) === attempt) {
        this.pendingSteerAttempts.delete(inputRecordId);
        this.notifyMayCool();
      }
    }
  }

  releaseSteerCorrelation(inputRecordId: string): void {
    this.pendingSteerAttempts.delete(inputRecordId);
    this.notifyMayCool();
  }

  async previewRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode?: ChatRewindMode,
  ): Promise<ChatRewindPreview> {
    return this.runProtectedOperation(() => this.previewRewindProtected(
      userMessageId,
      assistantMessageId,
      mode,
    ));
  }

  private async previewRewindProtected(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode?: ChatRewindMode,
  ): Promise<ChatRewindPreview> {
    await this.prepare();
    const activeExecutionError = this.getActiveExecutionMutationError('rewind');
    if (activeExecutionError) {
      return { canRewind: false, error: activeExecutionError };
    }
    const session = this.requireCurrentSessionBinding().session;
    if (!isRewindableExecutionSession(session)) {
      return { canRewind: false, error: 'Rewind is not supported by this provider.' };
    }
    return session.previewRewind(userMessageId, assistantMessageId, mode);
  }

  async setMode(mode: string): Promise<boolean> {
    return this.runProtectedOperation(() => this.setModeProtected(mode));
  }

  private async setModeProtected(mode: string): Promise<boolean> {
    await this.prepare();
    if (this.getActiveExecutionMutationError('change mode')) {
      return false;
    }
    const binding = this.requireCurrentSessionBinding();
    if (!isModeConfigurableExecutionSession(binding.session)) return false;
    const applied = await binding.session.setMode(mode);
    if (!applied || !this.isBindingCurrent(binding)) return false;
    await this.persistSnapshot(binding, binding.session.getSnapshot());
    return true;
  }

  async rewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode?: ChatRewindMode,
    options?: ChatRewindOptions,
  ): Promise<ChatRewindResult> {
    return this.runProtectedOperation(() => this.rewindProtected(
      userMessageId,
      assistantMessageId,
      mode,
      options,
    ));
  }

  private async rewindProtected(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode?: ChatRewindMode,
    options?: ChatRewindOptions,
  ): Promise<ChatRewindResult> {
    await this.prepare();
    const activeExecutionError = this.getActiveExecutionMutationError('rewind');
    if (activeExecutionError) {
      return { canRewind: false, error: activeExecutionError };
    }
    const binding = this.requireCurrentSessionBinding();
    if (!isRewindableExecutionSession(binding.session)) {
      return { canRewind: false, error: 'Rewind is not supported by this provider.' };
    }
    const result = await binding.session.rewind(userMessageId, assistantMessageId, mode, options);
    if (!result.canRewind) return result;
    await this.deps.persistence.truncateConversationInputsFrom(
      binding.conversation.conversationId,
      userMessageId,
    );
    if (!this.isBindingCurrent(binding)) return result;
    if (result.sessionStrategy === 'checkpoint-resume') {
      await this.releaseSessionBinding();
    } else {
      await this.persistSnapshot(binding, binding.session.getSnapshot());
    }
    return result;
  }

  async resolveForkSource(
    assistantCheckpointId: string,
    resolveFallbackSessionId: () => Promise<string | null>,
  ): Promise<ForkSource | null> {
    const currentSessionId = this.sessionBinding
      && this.isBindingCurrent(this.sessionBinding)
      ? this.sessionBinding.session.getSnapshot().providerSessionId
      : undefined;
    const sessionId = currentSessionId ?? await resolveFallbackSessionId();
    return sessionId
      ? { sessionId, resumeAt: assistantCheckpointId }
      : null;
  }

  async copyInputsForFork(
    targetConversationId: string,
    throughAssistantCheckpointId?: string,
  ): Promise<void> {
    const conversation = this.requireConversation();
    await this.deps.persistence.copyConversationInputsForFork(
      conversation.conversationId,
      targetConversationId,
      throughAssistantCheckpointId,
    );
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.conversationBindingGeneration += 1;
    this.invalidateActiveExecution('invalidated', 'session-disposed');
    this.pendingSteerAttempts.clear();
    this.disposePromise = this.preparationTail
      .catch(() => undefined)
      .then(() => this.releaseSessionBinding())
      .then(() => this.bindingReleases)
      .finally(() => this.backgroundTaskListeners.clear());
    return this.disposePromise;
  }

  canCool(): boolean {
    return this.canCoolWithOwnerCheck(() => this.deps.warmExecution?.canCool() ?? true);
  }

  private canCoolWithOwnerCheck(ownerCheck: () => boolean): boolean {
    const binding = this.sessionBinding;
    return Boolean(
      binding
      && !this.disposed
      && !this.branchRecoveryRequired
      && this.protectedOperationCount === 0
      && this.activeExecution === null
      && this.pendingInteractions.size === 0
      && this.pendingSteerAttempts.size === 0
      && binding.backgroundSequences.size === 0
      && binding.pendingWorkCount === 0
      && !(binding.session.hasBackgroundWork?.() ?? false)
      && !(binding.session.blocksIdleRelease?.() ?? false)
      && ownerCheck(),
    );
  }

  notifyMayCool(): void {
    const warmExecution = this.deps.warmExecution;
    if (!warmExecution) return;
    this.fireAndReport(
      warmExecution.pool.notifyOwnerMayCool(warmExecution.ownerId),
    );
  }

  async cool(): Promise<void> {
    await this.coolWithOwnerCheck(() => this.deps.warmExecution?.canCool() ?? true);
  }

  async coolForHistoryRefresh(turn: Promise<void>): Promise<void> {
    await this.coolWithOwnerCheck(() => this.deps.warmExecution?.canCoolForHistoryRefresh?.(turn) ?? false);
  }

  private async coolWithOwnerCheck(ownerCheck: () => boolean): Promise<void> {
    this.assertAvailable();
    if (!this.sessionBinding) {
      this.releaseWarmSlot();
      return;
    }
    if (!this.canCoolWithOwnerCheck(ownerCheck)) {
      throw new Error('Chat execution is busy and cannot be cooled');
    }

    const binding = this.sessionBinding;
    await this.persistSnapshot(binding, binding.session.getSnapshot());
    if (this.sessionBinding !== binding || !this.canCoolWithOwnerCheck(ownerCheck)) {
      throw new Error('Chat execution became busy while cooling');
    }
    await this.releaseSessionBinding();
  }

  private async consumeRequestedEvents(
    active: ActiveExecution,
  ): Promise<ChatExecutionResult> {
    let lastSequence = 0;
    let accepted = false;
    let planCompleted = false;
    let nativeUserMessageId: string | undefined;
    let nativeAssistantMessageId: string | undefined;
    let nativeCheckpointId: string | undefined;
    let sawSubmittedUserMessage = false;
    let submittedMessages: typeof active.messages | undefined = active.messages;
    let terminalSinkFailure: { readonly error: unknown } | undefined;
    let terminal:
      | Extract<
          ProviderExecutionEvent,
          { type: 'turn_completed' | 'cancelled' | 'execution_error' }
        >
      | undefined;

    for await (const event of active.run.events) {
      if (!this.isActiveExecutionCurrent(active)) break;
      if (
        event.scope.sessionInstanceId !== active.binding.session.sessionInstanceId
        || event.scope.executionId !== active.run.executionId
        || event.scope.turnId !== active.run.turnId
        || event.scope.sequence <= lastSequence
      ) {
        continue;
      }
      lastSequence = event.scope.sequence;

      if (event.type === 'turn_started' && event.accepted) {
        accepted = true;
        nativeUserMessageId = event.nativeUserMessageId ?? nativeUserMessageId;
        attachUserMessageId(submittedMessages, nativeUserMessageId);
        await this.deps.persistence.acceptConversationInput(
          active.binding.conversation.conversationId,
          active.inputRecordId,
          { providerUserMessageId: nativeUserMessageId },
        );
      } else if (event.type === 'user_message_started' && accepted) {
        if (sawSubmittedUserMessage) {
          submittedMessages = undefined;
        } else {
          sawSubmittedUserMessage = true;
          nativeUserMessageId = event.nativeUserMessageId ?? nativeUserMessageId;
          attachUserMessageId(submittedMessages, nativeUserMessageId);
          await this.deps.persistence.acceptConversationInput(
            active.binding.conversation.conversationId,
            active.inputRecordId,
            { providerUserMessageId: nativeUserMessageId },
          );
        }
      } else if (event.type === 'assistant_message_started') {
        nativeAssistantMessageId =
          event.nativeAssistantId ?? nativeAssistantMessageId;
        attachAssistantMessageId(submittedMessages, nativeAssistantMessageId);
      } else if (event.type === 'session_state_changed' || event.type === 'mode_changed') {
        await this.persistSnapshot(active.binding, event.snapshot);
      } else if (event.type === 'turn_completed') {
        terminal = event;
        planCompleted = event.planCompleted === true;
        nativeAssistantMessageId =
          event.nativeAssistantId ?? nativeAssistantMessageId;
        nativeCheckpointId =
          event.nativeCheckpointId ?? nativeCheckpointId;
        attachAssistantMessageId(
          submittedMessages,
          nativeAssistantMessageId ?? nativeCheckpointId,
        );
        if (accepted) {
          await this.deps.persistence.acceptConversationInput(
            active.binding.conversation.conversationId,
            active.inputRecordId,
            {
              providerUserMessageId: nativeUserMessageId,
              providerAssistantMessageId:
                nativeAssistantMessageId ?? nativeCheckpointId,
            },
          );
        }
      } else if (event.type === 'cancelled' || event.type === 'execution_error') {
        terminal = event;
      }

      try {
        await this.deps.onRequestedEvent?.(
          event,
          this.createEventContext(active.binding, active.inputRecordId),
        );
      } catch (error) {
        if (!terminal) throw error;
        terminalSinkFailure = { error };
      }
      if (terminal) break;
    }

    if (isDefinitePreHandoffRejection(terminal, accepted)) {
      await this.discardPreSendRecord(
        active.binding.conversation.conversationId,
        active.inputRecordId,
      );
      throw new ChatExecutionPreHandoffError(
        terminalSinkFailure?.error ?? terminal,
      );
    }
    if (
      active.hasImages
      && accepted
      && terminal?.type === 'execution_error'
      && !nativeAssistantMessageId
    ) {
      await this.deps.persistence.discardIncompleteConversationInput(
        active.binding.conversation.conversationId,
        active.inputRecordId,
      );
    }
    const unacceptedMissingSession = isUnacceptedMissingSession(terminal, accepted);
    const missingSessionTerminal = terminal?.type === 'execution_error'
      && terminal.category === 'provider-session-missing';
    if (unacceptedMissingSession) {
      try {
        await this.discardPreSendRecord(
          active.binding.conversation.conversationId,
          active.inputRecordId,
        );
      } catch (error) {
        throw new ChatExecutionPreHandoffError(error);
      }
    }
    if (terminalSinkFailure && !missingSessionTerminal) {
      throw terminalSinkFailure.error;
    }

    if (active.terminationOverride
      && !(active.terminationOverride === 'cancelled' && terminal?.type === 'turn_completed')) {
      return createInterruptedResult(active.terminationOverride, accepted);
    }
    if (!this.isBindingCurrent(active.binding)) {
      return createInterruptedResult('invalidated', accepted);
    }
    if (!terminal) {
      return createInterruptedResult('cancelled', accepted);
    }
    if (terminal.type === 'turn_completed') {
      return {
        status: 'completed',
        accepted,
        planCompleted,
        nativeUserMessageId,
        nativeAssistantMessageId,
        nativeCheckpointId,
      };
    }
    if (terminal.type === 'cancelled') {
      return {
        status: 'cancelled',
        accepted,
        planCompleted: false,
        nativeUserMessageId,
        nativeAssistantMessageId,
      };
    }
    if (terminal.category === 'provider-session-missing') {
      let resolution: MissingProviderSessionResolution;
      try {
        resolution = await this.deps.resolveMissingProviderSession(
          active.binding.conversation.conversationId,
          terminal.missingProviderSessionId,
        );
      } catch (error) {
        if (unacceptedMissingSession) {
          throw new ChatExecutionPreHandoffError(error);
        }
        throw error;
      }
      if (
        this.conversation?.conversationId
          !== active.binding.conversation.conversationId
      ) {
        if (terminalSinkFailure) throw terminalSinkFailure.error;
        return createInterruptedResult('invalidated', accepted);
      }
      try {
        if (this.sessionBinding === active.binding) {
          await this.releaseSessionBinding();
        }
        if (resolution === 'deleted' || resolution === 'not_found') {
          this.conversation = null;
        } else if (resolution === 'reset' && this.conversation) {
          this.conversation = {
            ...this.conversation,
            resumeSeed: undefined,
          };
        }
        this.stale = resolution !== 'deleted' && resolution !== 'not_found';
      } catch (error) {
        if (unacceptedMissingSession) {
          throw new ChatExecutionPreHandoffError(error);
        }
        throw error;
      }
      if (terminalSinkFailure) {
        if (unacceptedMissingSession) {
          throw new ChatExecutionPreHandoffError(terminalSinkFailure.error);
        }
        throw terminalSinkFailure.error;
      }
      return {
        status: 'missing-session',
        accepted,
        planCompleted: false,
        nativeUserMessageId,
        nativeAssistantMessageId,
        error: terminal,
        missingSessionResolution: resolution,
      };
    }
    return {
      status: 'error',
      accepted,
      planCompleted: false,
      nativeUserMessageId,
      nativeAssistantMessageId,
      error: terminal,
    };
  }

  private handleSessionEvent(event: ProviderSessionEvent): void {
    const binding = this.sessionBinding;
    if (!binding) {
      this.reportBackgroundCompletionDrop(event, 'no-binding');
      return;
    }
    if (!this.isBindingCurrent(binding)) {
      this.reportBackgroundCompletionDrop(event, 'stale-binding');
      return;
    }
    if (event.scope.sessionInstanceId !== binding.session.sessionInstanceId) {
      this.reportBackgroundCompletionDrop(event, 'foreign-session-instance');
      return;
    }

    if (event.scope.kind === 'background') {
      const previous = binding.backgroundSequences.get(event.scope.turnId);
      if (event.type === 'background_turn_started') {
        if (previous !== undefined) {
          this.reportBackgroundCompletionDrop(event, 'duplicate-start');
          return;
        }
        if (binding.completedBackgroundTurns.has(event.scope.turnId)) {
          this.reportBackgroundCompletionDrop(event, 'replayed-completed-turn');
          return;
        }
        if (event.scope.sequence <= 0) {
          this.reportBackgroundCompletionDrop(event, 'malformed-start');
          return;
        }
        binding.backgroundSequences.set(event.scope.turnId, event.scope.sequence);
        this.fireAndReport(this.touchWarmSlot());
      } else {
        if (previous === undefined || event.scope.sequence <= previous) {
          if (event.type === 'background_turn_completed') {
            this.reportBackgroundCompletionDrop(event, 'stale-completion-sequence');
          }
          return;
        }
        binding.backgroundSequences.set(event.scope.turnId, event.scope.sequence);
      }
    } else {
      if (event.scope.sequence <= binding.sessionSequence) return;
      binding.sessionSequence = event.scope.sequence;
    }

    if (event.type === 'background_tasks_changed') {
      this.publishBackgroundTasks();
      this.notifyMayCool();
      return;
    }

    const eventWork: Promise<unknown>[] = [];
    if (event.type === 'session_state_changed' || event.type === 'mode_changed') {
      eventWork.push(this.persistSnapshot(binding, event.snapshot));
    }
    try {
      eventWork.push(Promise.resolve(
        this.deps.onSessionEvent?.(event, this.createEventContext(binding)),
      ));
    } catch (error) {
      eventWork.push(Promise.reject(toError(error, 'Session event handler failed')));
    }
    this.trackBindingWork(binding, Promise.all(eventWork));
    if (event.type === 'background_turn_completed') {
      binding.backgroundSequences.delete(event.scope.turnId);
      binding.completedBackgroundTurns.add(event.scope.turnId);
      this.notifyMayCool();
    }
  }

  /** Names a background turn that ended without reaching the chat; other scopes and event kinds are normal traffic. */
  private reportBackgroundCompletionDrop(
    event: ProviderSessionEvent,
    cause: BackgroundTurnCompletionDropCause,
  ): void {
    if (event.scope.kind !== 'background') return;
    if (
      event.type !== 'background_turn_started'
      && event.type !== 'background_turn_completed'
    ) {
      return;
    }
    const providerId = this.sessionBinding?.conversation.providerId
      ?? this.conversation?.providerId;
    if (!providerId) return;
    this.deps.onBackgroundTurnCompletionDropped?.({
      cause,
      providerId,
      sequence: event.scope.sequence,
      sessionInstanceId: event.scope.sessionInstanceId,
      turnId: event.scope.turnId,
    });
  }

  private getActiveExecutionMutationError(operation: string): string | null {
    return this.activeExecution
      ? `Cannot ${operation} while a chat execution is active.`
      : null;
  }

  private async persistSnapshot(
    binding: SessionBinding,
    snapshot: ProviderSessionSnapshot,
    requirePersistence = false,
  ): Promise<void> {
    if (!this.isBindingCurrent(binding)) return;
    await this.writeSnapshot(binding, snapshot, requirePersistence);
  }

  /** Writes a newer snapshot; release-time callers establish that the binding's claim is still held. */
  private async writeSnapshot(
    binding: SessionBinding,
    snapshot: ProviderSessionSnapshot,
    requirePersistence = false,
  ): Promise<void> {
    if (
      snapshot.providerId !== binding.conversation.providerId
      || snapshot.revision <= binding.lastSnapshotRevision
    ) {
      return;
    }
    const persisted = await this.deps.persistence.persistExecutionSnapshot(
      binding.conversation.conversationId,
      binding.bindingId,
      binding.generation,
      snapshot,
    );
    if (!persisted && requirePersistence) throw new Error('Branch snapshot was not persisted.');
    binding.lastSnapshotRevision = Math.max(
      binding.lastSnapshotRevision,
      snapshot.revision,
    );
  }

  private trackBindingWork(
    binding: SessionBinding,
    work: Promise<unknown>,
  ): void {
    binding.pendingWorkCount += 1;
    void work
      .catch((error) => this.deps.onError?.(error))
      .finally(() => {
        binding.pendingWorkCount = Math.max(0, binding.pendingWorkCount - 1);
        if (this.sessionBinding === binding && binding.pendingWorkCount === 0) {
          this.notifyMayCool();
        }
      });
  }

  private handleLeaseInvalidation(
    _reason: ProviderExecutionInvalidationReason,
    released: Promise<void>,
  ): void {
    const binding = this.sessionBinding;
    if (!binding) return;
    this.sessionBinding = null;
    this.publishBackgroundTasks();
    this.stale = true;
    this.pendingSteerAttempts.clear();
    this.invalidateActiveExecution('invalidated', 'provider-transition');
    const settle = this.holdReleasedBinding(binding);
    void this.trackBindingRelease(settle(released)).catch(error => this.deps.onError?.(error));
    this.releaseWarmSlot();
  }

  private async releaseSessionBinding(): Promise<void> {
    const binding = this.sessionBinding;
    this.sessionBinding = null;
    if (binding) this.publishBackgroundTasks();
    const settle = binding ? this.holdReleasedBinding(binding) : null;
    const release = this.supervisor.release();
    try {
      await (settle ? this.trackBindingRelease(settle(release)) : release);
    } finally {
      this.releaseWarmSlot();
    }
  }

  private trackBindingRelease(release: Promise<void>): Promise<void> {
    const settled = release.catch(() => undefined);
    this.bindingReleases = Promise.all([this.bindingReleases, settled]).then(() => undefined);
    return release;
  }

  private async waitForBindingReleases(): Promise<void> {
    let releases: Promise<void>;
    do {
      releases = this.bindingReleases;
      await releases;
    } while (releases !== this.bindingReleases);
  }

  /**
   * Release can settle provider state after event routing ends (Pi follows a stopped turn's native leaf once
   * its process exits). Listen from before the release starts, persist that state while the claim is still
   * held, then give up the claim once the native session has finished disposal.
   */
  private holdReleasedBinding(binding: SessionBinding): (release: Promise<void>) => Promise<void> {
    let settled: ProviderSessionSnapshot | undefined;
    const stopListening = binding.session.onEvent((event) => {
      if (event.type === 'session_state_changed' && event.snapshot.status !== 'disposed') {
        settled = event.snapshot;
      }
    });
    return async (release) => {
      try {
        await release;
        if (settled) {
          await this.writeSnapshot(binding, settled).catch(error => this.deps.onError?.(error));
        }
      } finally {
        stopListening();
        this.deps.persistence.releaseExecutionBinding(
          binding.conversation.conversationId,
          binding.bindingId,
        );
      }
    };
  }

  private async acquireWarmSlot(): Promise<void> {
    const warmExecution = this.deps.warmExecution;
    if (!warmExecution) return;

    try {
      await warmExecution.pool.acquire({
        id: warmExecution.ownerId,
        canCool: () => this.canCool(),
        cool: () => this.cool(),
      });
    } catch (error) {
      if (!this.sessionBinding) {
        warmExecution.pool.release(warmExecution.ownerId);
      }
      throw error;
    }
  }

  private releaseWarmSlot(): void {
    const warmExecution = this.deps.warmExecution;
    if (!warmExecution) return;
    const wasWarm = warmExecution.pool.has(warmExecution.ownerId);
    warmExecution.pool.release(warmExecution.ownerId);
    if (wasWarm) {
      warmExecution.onWarmStateChanged?.(false);
    }
  }

  private async touchWarmSlot(): Promise<void> {
    const warmExecution = this.deps.warmExecution;
    if (!warmExecution) return;
    await warmExecution.pool.touch(warmExecution.ownerId);
  }

  private async runProtectedOperation<T>(operation: () => Promise<T>): Promise<T> {
    this.protectedOperationCount += 1;
    try {
      return await operation();
    } finally {
      this.protectedOperationCount -= 1;
      if (this.protectedOperationCount === 0) {
        this.notifyMayCool();
      }
    }
  }

  private invalidateActiveExecution(
    status: 'cancelled' | 'invalidated',
    dismissReason: ProviderInteractionDismissReason,
  ): void {
    this.requestController?.abort();
    const active = this.activeExecution;
    if (active) {
      active.terminationOverride = status;
      active.requestController.abort();
      active.run.cancel();
    }
    this.dismissAllInteractions(dismissReason);
  }

  private isActiveExecutionCurrent(active: ActiveExecution): boolean {
    return (
      this.activeExecution === active
      && this.isBindingCurrent(active.binding)
    );
  }

  private isBindingCurrent(binding: SessionBinding): boolean {
    return (
      !this.disposed
      && this.sessionBinding === binding
      && sameConversationBinding(binding.conversation, this.conversation)
      && this.supervisor.isCurrent(binding.session, binding.generation)
    );
  }

  private isPreparationCurrent(
    conversation: ChatExecutionConversationBinding,
    bindingGeneration: number,
  ): boolean {
    return (
      !this.disposed
      && bindingGeneration === this.conversationBindingGeneration
      && sameConversationBinding(conversation, this.conversation)
    );
  }

  private acceptPendingSteerAttempt(
    attempt: PendingSteerAttempt,
    nativeUserMessageId?: string,
  ): Promise<void> {
    if (!attempt.acceptancePromise) {
      if (nativeUserMessageId) {
        attempt.nativeUserMessageAcceptancePromise =
          this.deps.persistence.acceptConversationInput(
            attempt.conversationId,
            attempt.inputRecordId,
            { providerUserMessageId: nativeUserMessageId },
          );
        attempt.acceptancePromise = attempt.nativeUserMessageAcceptancePromise;
      } else {
        attempt.acceptancePromise = this.deps.persistence.acceptConversationInput(
          attempt.conversationId,
          attempt.inputRecordId,
        );
      }
    }
    if (!nativeUserMessageId) return attempt.acceptancePromise;
    if (attempt.nativeUserMessageAcceptancePromise) {
      return attempt.nativeUserMessageAcceptancePromise;
    }

    const persistNativeUserMessageId = (): Promise<void> => (
      this.deps.persistence.acceptConversationInput(
        attempt.conversationId,
        attempt.inputRecordId,
        { providerUserMessageId: nativeUserMessageId },
      )
    );
    attempt.nativeUserMessageAcceptancePromise = attempt.acceptancePromise.then(
      persistNativeUserMessageId,
      persistNativeUserMessageId,
    );
    return attempt.nativeUserMessageAcceptancePromise;
  }

  private requireCurrentSessionBinding(): SessionBinding {
    const binding = this.sessionBinding;
    if (!binding || !this.isBindingCurrent(binding)) {
      throw new Error('No current chat execution session');
    }
    return binding;
  }

  private requireConversation(): ChatExecutionConversationBinding {
    if (!this.conversation) {
      throw new Error('No conversation is bound for chat execution');
    }
    return this.conversation;
  }

  private assertAvailable(): void {
    if (this.disposed) {
      throw new Error('Chat execution coordinator is disposed');
    }
  }

  private createEventContext(
    binding: SessionBinding,
    inputRecordId?: string,
  ): ChatExecutionEventContext {
    return {
      conversationId: binding.conversation.conversationId,
      bindingId: binding.bindingId,
      providerGeneration: binding.generation,
      session: binding.session,
      inputRecordId,
    };
  }

  private createInteractionPort(): ProviderInteractionPort {
    return {
      requestApproval: (request, signal) => this.forwardInteraction(
        request,
        signal,
        () => this.deps.interactionPort.requestApproval(request, signal),
      ),
      askUserQuestion: (request, signal) => this.forwardInteraction(
        request,
        signal,
        () => this.deps.interactionPort.askUserQuestion(request, signal),
      ),
      requestPlanDecision: (request, signal) => this.forwardInteraction(
        request,
        signal,
        () => this.deps.interactionPort.requestPlanDecision(request, signal),
      ),
      dismissInteraction: (interactionId, reason) => {
        this.pendingInteractions.delete(interactionId);
        this.deps.interactionPort.dismissInteraction(interactionId, reason);
        this.notifyMayCool();
      },
    };
  }

  private async forwardInteraction<
    TRequest extends {
      interactionId: string;
      sessionInstanceId: string;
      turnId: string;
    },
    TResponse extends { interactionId: string },
  >(
    request: TRequest,
    signal: AbortSignal,
    forward: () => Promise<TResponse>,
  ): Promise<TResponse> {
    if (!this.isInteractionCurrent(request) || signal.aborted) {
      throw new ChatExecutionInteractionStaleError(request.interactionId);
    }
    if (this.pendingInteractions.has(request.interactionId)) {
      throw new Error(`Duplicate provider interaction: ${request.interactionId}`);
    }
    this.pendingInteractions.set(request.interactionId, {
      sessionInstanceId: request.sessionInstanceId,
      turnId: request.turnId,
    });
    const pending = this.pendingInteractions.get(request.interactionId);
    try {
      const response = await forward();
      if (
        response.interactionId !== request.interactionId
        || signal.aborted
        || this.pendingInteractions.get(request.interactionId) !== pending
        || !this.isInteractionCurrent(request)
      ) {
        throw new ChatExecutionInteractionStaleError(request.interactionId);
      }
      return response;
    } finally {
      if (this.pendingInteractions.get(request.interactionId) === pending) {
        this.pendingInteractions.delete(request.interactionId);
      }
      this.notifyMayCool();
    }
  }

  private isInteractionCurrent(request: {
    backgroundTaskId?: string;
    sessionInstanceId: string;
    turnId: string;
  }): boolean {
    const binding = this.sessionBinding;
    if (
      !binding
      || !this.isBindingCurrent(binding)
      || request.sessionInstanceId !== binding.session.sessionInstanceId
    ) {
      return false;
    }
    if (request.backgroundTaskId !== undefined) {
      return request.turnId === request.backgroundTaskId
        && binding.session.getBackgroundTasks?.().some(task => task.id === request.backgroundTaskId && !task.stopping) === true;
    }
    if (this.activeExecution?.run.turnId === request.turnId) return true;
    return binding.backgroundSequences.has(request.turnId);
  }

  private dismissInteractionsForTurn(
    turnId: string,
    reason: ProviderInteractionDismissReason,
  ): void {
    for (const [interactionId, pending] of this.pendingInteractions) {
      if (pending.turnId !== turnId) continue;
      this.pendingInteractions.delete(interactionId);
      this.deps.interactionPort.dismissInteraction(interactionId, reason);
    }
    this.notifyMayCool();
  }

  private dismissAllInteractions(reason: ProviderInteractionDismissReason): void {
    for (const interactionId of this.pendingInteractions.keys()) {
      this.deps.interactionPort.dismissInteraction(interactionId, reason);
    }
    this.pendingInteractions.clear();
    this.notifyMayCool();
  }

  private async discardPreSendRecord(
    conversationId: string,
    recordId: string,
  ): Promise<void> {
    await this.deps.persistence.discardStagedConversationInput(
      conversationId,
      recordId,
    );
  }

  private fireAndReport(promise: Promise<unknown>): void {
    void promise.catch((error) => this.deps.onError?.(error));
  }
}

function createExecutionRequest(
  submission: ChatTurnSubmission,
  signal: AbortSignal,
): ProviderExecutionRequest {
  return {
    input: [
      ...(submission.canonicalText
        ? [{ type: 'text' as const, text: submission.canonicalText }]
        : []),
      ...submission.images.map((image) => ({
        type: 'image' as const,
        image,
      })),
    ],
    context: submission.context,
    conversationHistory: submission.conversationHistory,
    configuration: submission.configuration,
    toolPolicy: submission.toolPolicy,
    diagnostics: submission.diagnostics,
    signal,
  };
}

function createInputRecord(
  submission: ChatTurnSubmission,
): ConversationInputRecord {
  const { externalContextPaths: _, ...context } = submission.context ?? {};
  const ledgerContext = Object.keys(context).length > 0 ? context : undefined;
  return {
    schemaVersion: CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
    id: submission.inputRecordId,
    userTurnOrdinal: submission.userTurnOrdinal,
    state: 'staged',
    localMessageId: submission.localMessageId,
    timestamp: submission.timestamp,
    rawDisplayText: submission.rawDisplayText,
    canonicalText: submission.canonicalText,
    context: ledgerContext,
    images: [...submission.images],
    contentDigest: computeConversationInputDigest({
      visibleText: submission.rawDisplayText,
      images: submission.images,
    }),
  };
}

function sameConversationBinding(
  left: ChatExecutionConversationBinding | null,
  right: ChatExecutionConversationBinding | null,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.conversationId === right.conversationId
    && left.providerId === right.providerId
    && JSON.stringify(left.resumeSeed) === JSON.stringify(right.resumeSeed)
  );
}

function createInterruptedResult(
  status: 'cancelled' | 'invalidated',
  accepted: boolean,
): ChatExecutionResult {
  return {
    status,
    accepted,
    planCompleted: false,
  };
}

function isDefinitePreHandoffRejection(
  terminal: Extract<
    ProviderExecutionEvent,
    { type: 'turn_completed' | 'cancelled' | 'execution_error' }
  > | undefined,
  accepted: boolean,
): boolean {
  return (
    !accepted
    && terminal?.type === 'execution_error'
    && terminal.category === 'configuration'
  );
}

function isUnacceptedMissingSession(
  terminal: Extract<
    ProviderExecutionEvent,
    { type: 'turn_completed' | 'cancelled' | 'execution_error' }
  > | undefined,
  accepted: boolean,
): boolean {
  return (
    !accepted
    && terminal?.type === 'execution_error'
    && terminal.category === 'provider-session-missing'
  );
}

function attachUserMessageId(
  messages: ChatTurnMessageBinding | undefined,
  nativeId: string | undefined,
): void {
  if (messages && nativeId) messages.user.userMessageId = nativeId;
}

function attachAssistantMessageId(
  messages: ChatTurnMessageBinding | undefined,
  nativeId: string | undefined,
): void {
  if (messages && nativeId) messages.assistant.assistantMessageId = nativeId;
}
