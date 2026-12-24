import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import type { WorkspaceToolHost } from '@/core/providers/createProviderWorkerHost';

import {
  type ChatRewindMode,
  type ChatRewindOptions,
  type ChatRewindResult,
  type ProviderBackgroundTask,
  type ProviderExecutionErrorCategory,
  type ProviderExecutionEvent,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderRequestedEventScope,
  type ProviderReviewDenialOption,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  type ProviderToolPolicy,
  reportHistoryReplay,
  reportResolvedTurnPrompt,
  resolveProviderSystemInstructions,
  type RewindableExecutionSession,
  type SteerableExecutionSession,
} from '../../../core/execution';
import {
  buildSystemPrompt,
  type SystemPromptSettings,
} from '../../../core/prompt/mainAgent';
import type { ChatMessage, ImageAttachment, StreamChunk, SubagentInfo } from '../../../core/types';
import { createTurnStats, isTokenCount } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { appendBrowserContext } from '../../../utils/browser';
import { appendCanvasContext } from '../../../utils/canvas';
import {
  appendContextFiles,
  appendCurrentNote,
  appendCurrentNoteContent,
} from '../../../utils/context';
import { appendEditorContext } from '../../../utils/editor';
import {
  buildPromptWithHistoryContext,
  compileHistoryContext,
  DEFAULT_HISTORY_REPLAY_BUDGET,
} from '../../../utils/session';
import {
  deriveCodexSessionsRootFromSessionPath,
  findCodexSessionFileAsync,
} from '../history/CodexHistoryStore';
import { getCodexModelOptions } from '../modelOptions';
import {
  findCodexModel,
  resolveCodexModelServiceTier,
  resolveCodexReasoningEffort,
} from '../models';
import { toCodexRuntimeModelId } from '../modelSelection';
import { CodexAppServerProcess } from '../runtime/CodexAppServerProcess';
import {
  initializeCodexAppServerTransport,
  resolveCodexAppServerLaunchSpec,
  supportsCodexReviewGrants,
} from '../runtime/codexAppServerSupport';
import type {
  ConfigReadParams,
  ConfigReadResult,
  GuardianReviewCompleted,
  ItemCompletedNotification,
  SandboxPolicy,
  ServerRequestResolvedNotification,
  ThreadCompactStartResult,
  ThreadForkResult,
  ThreadReadResult,
  ThreadResumeResult,
  ThreadRevertResult,
  ThreadRollbackResult,
  ThreadStartResult,
  ThreadStatusChangedNotification,
  ThreadTurnsListResult,
  TurnCompletedNotification,
  TurnStartedNotification,
  TurnStartResult,
  TurnSteerResult,
  UserInput,
} from '../runtime/codexAppServerTypes';
import { CodexDynamicToolRegistry } from '../runtime/CodexDynamicToolRegistry';
import type { CodexLaunchSpec } from '../runtime/codexLaunchTypes';
import { CodexNotificationRouter } from '../runtime/CodexNotificationRouter';
import { createCodexObsidianWorkspaceTool } from '../runtime/CodexObsidianWorkspaceTool';
import {
  CodexRpcResponseError,
  CodexRpcTransport,
} from '../runtime/CodexRpcTransport';
import {
  type CodexRuntimeContext,
  createCodexRuntimeContext,
} from '../runtime/CodexRuntimeContext';
import {
  CODEX_WORKSPACE_DEPENDENCY_TOOL_NAME,
  CODEX_WORKSPACE_DEPENDENCY_TOOL_NAMESPACE,
  CODEX_WORKSPACE_DEPENDENCY_TOOL_VERSION,
  createCodexWorkspaceDependencyTool,
} from '../runtime/CodexWorkspaceDependencyTool';
import { describeReviewAction, guardianOverrideParams } from '../runtime/notifications/codexAutoReview';
import {
  type CodexSafeMode,
  getCodexProviderSettings,
  getEffectiveCodexReasoningSummary,
} from '../settings';
import type {
  CodexPendingForkTarget,
  CodexProviderState,
} from '../types';
import { CodexBackgroundTasks } from './CodexBackgroundTasks';
import { adaptCodexStreamChunk } from './CodexExecutionEventAdapter';
import { CodexExecutionServerRequestRouter } from './CodexExecutionServerRequestRouter';
import { CodexSubagentTracker } from './CodexSubagentTracker';

const PASSIVE_INSTRUCTIONS =
  'Do not invoke tools. Complete the request only from the supplied input and context.';
const LEGACY_WORKSPACE_DEPENDENCY_INSTRUCTIONS =
  'This thread predates Oh My Claudian client-hosted workspace dependency tools. Do not emulate load_workspace_dependencies or install replacement dependencies.';
const CODEX_SUPPORTS_EXACT_BUILT_IN_TOOL_ALLOW_LIST = false;
const MISSED_TURN_COMPLETION_GRACE_MS = 1_000;
const MISSED_TURN_COMPLETION_MAX_ATTEMPTS = 3;
const MISSED_TURN_COMPLETION_RETRY_BASE_MS = 500;
const THREAD_READ_RECOVERY_TIMEOUT_MS = 5_000;
const CODEX_CONSUMED_FORK_STATE_KEYS = [
  'forkSource',
  'forkSourceSessionFilePath',
  'forkSourceTranscriptRootPath',
  'pendingForkTarget',
] as const;
const JSON_RPC_PRE_HANDOFF_REJECTION_CODES = new Set([
  -32600,
  -32601,
  -32602,
]);

interface CodexPolicy {
  readonly approvalPolicy: string;
  readonly sandbox: string;
  readonly sandboxPolicy?: SandboxPolicy;
}

interface CodexInputBundle {
  readonly input: UserInput[];
  cleanup(): void;
}

interface TurnCompletion {
  readonly status: 'completed' | 'failed' | 'interrupted';
  readonly nativeTurnId: string;
  readonly errorMessage?: string;
  readonly durationMs?: number | null;
}

interface CodexEnsuredThread {
  threadId: string;
  sessionFilePath: string | null;
  forkCheckpoint?: string;
}

class CodexExecutionRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly events: AsyncIterable<ProviderExecutionEvent>;

  private readonly queue = new AsyncEventQueue<ProviderExecutionEvent>(
    () => this.cancel(),
  );
  private sequence = 0;
  private terminal = false;
  private cancelRequested = false;
  private abortListener: (() => void) | null = null;

  nativeThreadId: string | null = null;
  nativeTurnId: string | null = null;
  completion: TurnCompletion | null = null;
  readonly responseTokens = new Map<string, number | undefined>();

  constructor(
    private readonly sessionInstanceId: string,
    private readonly cancelRun: (run: CodexExecutionRun) => void,
  ) {
    this.events = this.queue;
  }

  get isTerminal(): boolean {
    return this.terminal;
  }

  get isCancellationRequested(): boolean {
    return this.cancelRequested;
  }

  createScope(): ProviderRequestedEventScope {
    return Object.freeze({
      kind: 'requested',
      sessionInstanceId: this.sessionInstanceId,
      executionId: this.executionId,
      turnId: this.turnId,
      sequence: ++this.sequence,
    });
  }

  emit(event: ProviderExecutionEvent): void {
    if (!this.terminal) {
      this.queue.push(event);
    }
  }

  finish(event: ProviderExecutionEvent): void {
    if (this.terminal) return;
    this.terminal = true;
    this.detachAbortSignal();
    this.queue.push(event);
    this.queue.close();
  }

  cancel(): void {
    if (this.cancelRequested || this.terminal) return;
    this.cancelRequested = true;
    this.cancelRun(this);
  }

  attachAbortSignal(signal: AbortSignal): void {
    const listener = () => this.cancel();
    this.abortListener = () => signal.removeEventListener('abort', listener);
    signal.addEventListener('abort', listener, { once: true });
    if (signal.aborted) this.cancel();
  }

  private detachAbortSignal(): void {
    this.abortListener?.();
    this.abortListener = null;
  }
}

class AsyncEventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private closed = false;

  constructor(private readonly onEarlyReturn: () => void) {}

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) {
      return Promise.resolve({ done: false, value });
    }
    if (this.closed) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise(resolve => this.waiters.push(resolve));
  }

  return(): Promise<IteratorResult<T>> {
    if (!this.closed) this.onEarlyReturn();
    return Promise.resolve({ done: true, value: undefined });
  }

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ done: false, value });
      return;
    }
    this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }
}

export class CodexExecutionSession
  implements ProviderExecutionSession, SteerableExecutionSession, RewindableExecutionSession {
  readonly providerId = 'codex' as const;
  readonly sessionInstanceId = randomUUID();

  private readonly seedState: Readonly<Record<string, unknown>>;
  private readonly serverRequestRouter: CodexExecutionServerRequestRouter;
  private readonly sessionEventListeners =
    new Set<(event: ProviderSessionEvent) => void>();
  private sessionEventSequence = 0;
  private readonly subagents: CodexSubagentTracker;
  private readonly backgroundTasks: CodexBackgroundTasks;
  private readonly activeInputBundles = new Set<CodexInputBundle>();

  private process: CodexAppServerProcess | null = null;
  private transport: CodexRpcTransport | null = null;
  private launchSpec: CodexLaunchSpec | null = null;
  private runtimeContext: CodexRuntimeContext | null = null;
  private dynamicToolRegistry = new CodexDynamicToolRegistry();
  private notificationRouter: CodexNotificationRouter | null = null;
  private recentDenials: GuardianReviewCompleted[] = [];
  private activeRun: CodexExecutionRun | null = null;
  private rewinding = false;
  private pendingTurnNotifications: Array<{ method: string; params: unknown }> = [];
  private processExitHandler: (() => void) | null = null;
  private processDisposalPromise: Promise<void> | null = null;
  private forkIdentityPromise: Promise<CodexPendingForkTarget> | null = null;
  private forkSetupPromise: Promise<CodexEnsuredThread> | null = null;
  private disposePromise: Promise<void> | null = null;
  private completionRecoveryTimer: number | null = null;
  private completionRecoveryRetryTimer: number | null = null;
  private completionRecoveryRun: CodexExecutionRun | null = null;
  private completionRecoveryAttempts = 0;
  private completionRecoveryInFlight = false;
  private disposed = false;
  private lifecycleGeneration = 0;
  private sessionFileDiscoveryThreadId: string | null = null;

  private threadId: string | null;
  private loadedThreadId: string | null = null;
  private loadedThreadSandbox: string | null = null;
  private loadedThreadSandboxRevision = 0;
  private sessionFilePath: string | null;
  private workspaceDependencyToolVersion: number | null;
  private pendingFork: CodexProviderState['forkSource'];
  private pendingForkTarget: CodexPendingForkTarget | undefined;
  private nativeConversationContextEstablished: boolean;
  private readonly providerStateDeletes = new Set<string>();
  private snapshot: ProviderSessionSnapshot;

  constructor(
    private readonly plugin: WorkspaceToolHost,
    private readonly config: ProviderSessionConfig,
  ) {
    this.seedState = Object.freeze({ ...(config.resumeSeed?.providerState ?? {}) });
    this.backgroundTasks = new CodexBackgroundTasks(
      this.sessionInstanceId,
      () => this.loadedThreadId,
      () => this.transport,
      () => this.emitBackgroundTasksChanged(),
    );
    this.subagents = new CodexSubagentTracker(
      subagent => this.emitSubagentUpdate(subagent),
      async threadId => {
        if (!this.transport) throw new Error('Codex transport is unavailable');
        return (await this.transport.request<ThreadReadResult>(
          'thread/read',
          { threadId, includeTurns: true },
          THREAD_READ_RECOVERY_TIMEOUT_MS,
        )).thread;
      },
      () => this.resolveTargetWorkingDirectory(),
    );
    const codexState = this.seedState as CodexProviderState;
    this.pendingFork = codexState.forkSource;
    this.pendingForkTarget = this.pendingFork
      ? normalizePendingForkTarget(codexState.pendingForkTarget)
      : undefined;
    this.threadId = this.pendingForkTarget?.threadId
      ?? codexState.threadId
      ?? config.resumeSeed?.providerSessionId
      ?? null;
    this.nativeConversationContextEstablished = typeof codexState
      .nativeConversationContextEstablished === 'boolean'
      ? codexState.nativeConversationContextEstablished
      : this.threadId !== null || this.pendingFork !== undefined;
    this.sessionFilePath = this.pendingForkTarget?.sessionFilePath
      ?? codexState.sessionFilePath
      ?? null;
    this.workspaceDependencyToolVersion =
      codexState.workspaceDependencyToolVersion ?? null;
    this.snapshot = this.buildSnapshot('idle', 0);
    this.serverRequestRouter = new CodexExecutionServerRequestRouter(
      this.sessionInstanceId,
      config.interactionPort,
      (threadId, turnId) => this.observeNativeTurn(threadId, turnId),
      () => supportsCodexReviewGrants(this.runtimeContext?.initializeResult.userAgent),
      itemId => this.notificationRouter?.getFileChangeInput(itemId),
    );
  }

  previewRewind(userMessageId: string, _assistantMessageId?: string, mode: ChatRewindMode = 'conversation'): Promise<ChatRewindResult> {
    return this.runRewind(userMessageId, mode, false);
  }

  rewind(
    userMessageId: string,
    _assistantMessageId?: string,
    mode: ChatRewindMode = 'conversation',
    options?: ChatRewindOptions,
  ): Promise<ChatRewindResult> {
    return this.runRewind(userMessageId, mode, true, options);
  }

  private async runRewind(
    userMessageId: string,
    mode: ChatRewindMode,
    confirmed: boolean,
    options?: ChatRewindOptions,
  ): Promise<ChatRewindResult> {
    const threadId = this.threadId;
    if (mode !== 'conversation') return { canRewind: false, error: t('chat.rewind.conversationOnly') };
    if (!threadId || this.pendingFork || !this.resolveNativePersistence()) {
      return { canRewind: false, error: t('chat.rewind.targetMissing') };
    }

    const generation = this.lifecycleGeneration;
    const isIdle = () => !this.disposed && generation === this.lifecycleGeneration
      && this.threadId === threadId && this.snapshot.status === 'idle'
      && !this.activeRun && !this.hasBackgroundWork();
    const busy = () => ({ canRewind: false as const, error: t('chat.rewind.busy') });
    if (this.rewinding || !isIdle()) return busy();
    this.rewinding = true;
    try {
      await this.ensureProcess(generation);
      const transport = this.transport;
      if (!transport || !isIdle()) return busy();

      const { thread } = await transport.request<ThreadReadResult>('thread/read', { threadId, includeTurns: false });
      if (thread.id !== threadId) return { canRewind: false, error: t('chat.rewind.targetMissing') };
      if (thread.historyMode !== 'paginated') return { canRewind: false, error: t('chat.rewind.legacyCodex') };
      if (!isIdle() || thread.status.type === 'active') return busy();

      // Confirmed rewind requires an owned, loaded thread. Resume by ID so the server follows its latest rollout.
      if (confirmed && this.loadedThreadId !== threadId) {
        const resumed = await transport.request<ThreadResumeResult>('thread/resume', {
          threadId, excludeTurns: true, experimentalRawEvents: true,
        });
        if (resumed.thread.id !== threadId) return { canRewind: false, error: t('chat.rewind.targetMissing') };
        if (!isIdle() || resumed.thread.status.type === 'active') return busy();
      }

      const checkpoint = options?.automaticWithdrawal
        ? await this.findUnansweredRewindTurn(transport, threadId, userMessageId)
        : await this.findRewindTurn(transport, threadId, userMessageId, isIdle);
      if (!isIdle()) return busy();
      if (!checkpoint) return { canRewind: false, error: t('chat.rewind.targetMissing') };
      if (!confirmed) return { canRewind: true };

      const result = await transport.request<ThreadRevertResult>('thread/revert', {
        threadId, beforeTurnId: checkpoint.turnId,
      });
      const replacement = this.toHostSessionPath(result.thread.path);
      if (result.thread.id !== threadId || !replacement) {
        return { canRewind: false, error: t('chat.rewind.targetMissing') };
      }

      this.sessionFilePath = replacement;
      this.nativeConversationContextEstablished = checkpoint.hasEarlierTurn;
      this.recentDenials = [];
      this.subagents.clear();
      this.backgroundTasks.reset();
      const snapshot = this.snapshot;
      this.updateSnapshot(snapshot.status, snapshot.status === 'invalidated' ? snapshot.invalidation : undefined);
      return { canRewind: true, sessionStrategy: 'preserve-provider-session' };
    } finally {
      this.rewinding = false;
    }
  }

  private async findUnansweredRewindTurn(
    transport: CodexRpcTransport, threadId: string, userMessageId: string,
  ): Promise<{ turnId: string; hasEarlierTurn: boolean } | null> {
    // A late reply may have reached native history after the plugin stopped listening.
    // A revert removes everything after the target, so only a prompt-only latest turn is safe.
    const page: ThreadTurnsListResult = await transport.request('thread/turns/list', {
      threadId, cursor: null, limit: 2, sortDirection: 'desc', itemsView: 'full',
    });
    const latest = page.data[0];
    if (latest?.status !== 'interrupted' || latest.items.length !== 1) return null;
    const [prompt] = latest.items;
    if (prompt.type !== 'userMessage' || prompt.id !== userMessageId) return null;
    return { turnId: latest.id, hasEarlierTurn: page.data.length > 1 || Boolean(page.nextCursor) };
  }

  private async findRewindTurn(
    transport: CodexRpcTransport, threadId: string, userMessageId: string, isIdle: () => boolean,
  ): Promise<{ turnId: string; hasEarlierTurn: boolean } | null> {
    let cursor: string | null = null;
    const visited = new Set<string>();
    let hasEarlierTurn = false;
    do {
      const page: ThreadTurnsListResult = await transport.request('thread/turns/list', {
        threadId, cursor, limit: 32, sortDirection: 'asc', itemsView: 'full',
      });
      for (const turn of page.data) {
        const prompts = turn.items.filter(item => item.type === 'userMessage');
        // A live steer has its own item ID but no independent turn boundary.
        if (prompts[0]?.id === userMessageId || (turn.id === userMessageId && prompts.length === 1)) {
          return { turnId: turn.id, hasEarlierTurn };
        }
        hasEarlierTurn = true;
      }
      cursor = page.nextCursor;
      if (!cursor || visited.has(cursor)) break;
      visited.add(cursor);
    } while (isIdle());
    return null;
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) {
      throw new Error('Codex execution session has been disposed.');
    }
    if (this.rewinding) throw new Error('Codex execution session is rewinding.');
    if (this.activeRun) {
      throw new Error('Codex execution session already has an active requested run.');
    }

    const run = new CodexExecutionRun(
      this.sessionInstanceId,
      current => this.cancelRun(current),
    );
    this.activeRun = run;
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) {
      void this.executeRun(run, request);
    }
    return run;
  }

  cancel(): void {
    this.activeRun?.cancel();
  }

  hasBackgroundWork(): boolean {
    return this.subagents.hasBackgroundWork()
      || this.backgroundTasks.hasRunningAgent
      || this.backgroundTasks.hasTerminalWork;
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.disposed ? [] : this.backgroundTasks.tasks;
  }

  stopBackgroundTask(id: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return this.backgroundTasks.stop(id);
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.snapshot;
  }

  getStatus(): ProviderSessionStatus {
    return this.snapshot.status;
  }

  /**
   * Denials the CLI still holds for this thread, newest first. Approving one writes
   * `thread/approveGuardianDeniedAction`, which authorizes exactly one retry.
   */
  getReviewDenials(): readonly ProviderReviewDenialOption[] {
    if (!this.#canApproveReview) return [];
    const threadId = this.threadId;
    return this.recentDenials
      .filter(event => event.threadId === threadId)
      .map(event => ({
        approve: async (): Promise<boolean> => {
          const transport = this.transport;
          if (!transport || !this.#canApproveReview || threadId !== this.threadId || !this.recentDenials.includes(event)) {
            return false;
          }
          this.recentDenials = this.recentDenials.filter(entry => entry !== event);
          try {
            await transport.request('thread/approveGuardianDeniedAction', guardianOverrideParams(event));
            return true;
          } catch (error) {
            // The action is still denied, so offer it again.
            this.#rememberReview(event, true);
            throw error;
          }
        },
        description: event.review.rationale ?? undefined,
        label: describeReviewAction(event.action),
        value: event.reviewId,
      }));
  }

  get #canApproveReview(): boolean {
    return supportsCodexReviewGrants(this.runtimeContext?.initializeResult.userAgent);
  }

  #rememberReview(event: GuardianReviewCompleted, force = false): void {
    if (!force && (!this.#canApproveReview || event.review.status !== 'denied')) return;
    const others = this.recentDenials.filter(entry => entry.threadId !== event.threadId || entry.reviewId !== event.reviewId);
    this.recentDenials = [event, ...others].slice(0, 10);
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    this.sessionEventListeners.add(listener);
    return () => {
      this.sessionEventListeners.delete(listener);
    };
  }

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    const run = this.activeRun;
    const transport = this.transport;
    const nativeThreadId = run?.nativeThreadId;
    const nativeTurnId = run?.nativeTurnId;
    if (
      this.disposed
      || !run
      || run.isTerminal
      || run.isCancellationRequested
      || !nativeThreadId
      || !nativeTurnId
      || !transport
      || request.signal.aborted
    ) {
      return false;
    }

    const bundle = this.buildInputBundle(request);
    this.activeInputBundles.add(bundle);
    try {
      const result = await transport.request<TurnSteerResult>('turn/steer', {
        threadId: nativeThreadId,
        input: bundle.input,
        expectedTurnId: nativeTurnId,
      });
      if (
        !result
        || typeof result !== 'object'
        || result.turnId !== nativeTurnId
      ) {
        throw new Error('Codex returned an ambiguous steer acknowledgement.');
      }
      return true;
    } catch (error) {
      if (
        error instanceof CodexRpcResponseError
        && JSON_RPC_PRE_HANDOFF_REJECTION_CODES.has(error.code)
      ) {
        return false;
      }
      throw error;
    } finally {
      this.disposeInputBundle(bundle);
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.lifecycleGeneration += 1;
    this.activeRun?.cancel();
    this.serverRequestRouter.abortAll('session-disposed');
    this.disposePromise = this.disposeInternal();
    return this.disposePromise;
  }

  private async disposeInternal(): Promise<void> {
    this.cleanupInputBundles();
    this.notificationRouter?.endTurn();
    this.notificationRouter = null;
    this.subagents.clear();
    this.pendingTurnNotifications = [];
    try {
      const processDisposal = this.disposeOwnedProcessAfterForkIdentity();
      const [processResult] = await Promise.allSettled([
        processDisposal,
        this.settleForkSetup(),
      ]);
      if (processResult.status === 'rejected') {
        throw processResult.reason;
      }
    } finally {
      this.updateSnapshot('disposed');
      this.emitSessionState();
      this.sessionEventListeners.clear();
    }
  }

  private async executeRun(
    run: CodexExecutionRun,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    const generation = this.lifecycleGeneration;
    try {
      const settings = this.resolveProviderSettings();
      const model = this.resolveModel(request, settings);
      if (!model) {
        this.finishError(
          run,
          'configuration',
          'No Codex model is selected. Enable a model in Oh My Claudian settings.',
          true,
        );
        return;
      }
      const effort = this.resolveReasoningEffort(request, settings, model);

      if (
        request.toolPolicy.kind === 'allow-list'
        && !CODEX_SUPPORTS_EXACT_BUILT_IN_TOOL_ALLOW_LIST
      ) {
        this.finishError(
          run,
          'configuration',
          'Codex app-server does not support exact allow-list enforcement for provider built-in tools.',
          false,
        );
        return;
      }

      if (
        isCompactRequest(request)
        && !this.nativeConversationContextEstablished
      ) {
        this.finishError(
          run,
          'configuration',
          'Codex cannot compact before its native context is restored. Send a normal prompt first.',
          true,
        );
        return;
      }

      await this.ensureProcess(generation);
      if (!this.isRunCurrent(run, generation)) return;

      const policy = this.resolvePolicy(request, settings);
      const baseInstructions = this.resolveBaseInstructions(request);
      const nativePersistence = this.resolveNativePersistence();
      const replayConversationHistory = !this.nativeConversationContextEstablished;
      const thread = await this.ensureThread(
        run,
        request,
        model,
        settings,
        policy,
        baseInstructions,
        nativePersistence,
        generation,
      );
      if (!this.isRunCurrent(run, generation)) return;
      if (thread.forkCheckpoint) {
        this.nativeConversationContextEstablished = true;
      }

      run.nativeThreadId = thread.threadId;
      const threadIdentityChanged = this.threadId !== thread.threadId
        || (
          thread.sessionFilePath !== null
          && this.sessionFilePath !== thread.sessionFilePath
        );
      this.threadId = thread.threadId;
      if (thread.sessionFilePath) {
        this.sessionFilePath = thread.sessionFilePath;
      }
      if (threadIdentityChanged || this.snapshot.status !== 'executing') {
        this.updateSnapshot('executing');
        this.emitSnapshot(run);
      }

      this.notificationRouter = new CodexNotificationRouter(
        chunk => this.handleStreamChunk(run, chunk),
        undefined,
        this.resolveTargetWorkingDirectory(),
        false,
        () => this.#canApproveReview,
      );
      const isPlanTurn = request.configuration.mode === 'plan'
        || request.configuration.permissionMode === 'plan'
        || settings.permissionMode === 'plan';
      this.notificationRouter.beginTurn({ isPlanTurn });
      this.pendingTurnNotifications = [];

      if (isCompactRequest(request)) {
        await this.transport!.request<ThreadCompactStartResult>(
          'thread/compact/start',
          { threadId: thread.threadId },
        );
        return;
      }
      if (startsWithCompactCommand(request)) {
        this.finishError(
          run,
          'configuration',
          '/compact does not accept arguments',
          true,
        );
        return;
      }

      const turnInput = this.buildTurnPrompt(
        request,
        thread.forkCheckpoint,
        replayConversationHistory,
      );
      reportResolvedTurnPrompt(request, turnInput.length);
      const bundle = this.buildInputBundle(request, turnInput);
      this.activeInputBundles.add(bundle);
      const serviceTier = resolveCodexServiceTier(
        request.configuration.serviceTier ?? settings.serviceTier,
        model,
        settings,
      );
      const collaborationMode = {
        mode: isPlanTurn ? 'plan' as const : 'default' as const,
        settings: {
          model,
          reasoning_effort: effort,
          developer_instructions: null,
        },
      };

      const sandboxPolicy = await this.resolveTurnSandboxPolicy(policy);
      if (!this.isRunCurrent(run, generation)) return;
      // A turn override may take effect before, or without, its acknowledgement.
      const sandboxRevision = sandboxPolicy
        ? this.setLoadedThreadSandbox(null)
        : null;
      const result = await this.transport!.request<TurnStartResult>('turn/start', {
        threadId: thread.threadId,
        input: bundle.input,
        approvalPolicy: policy.approvalPolicy,
        model,
        serviceTier,
        ...(effort !== null ? { effort } : {}),
        summary: effort === null ? 'none' : getEffectiveCodexReasoningSummary(settings, model),
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
        collaborationMode,
      });
      if (sandboxRevision === this.loadedThreadSandboxRevision) {
        this.setLoadedThreadSandbox(policy.sandbox);
      }
      this.markNativeConversationContextEstablished(run);
      if (!this.isRunCurrent(run, generation)) return;
      this.observeNativeTurn(thread.threadId, result.turn.id);
    } catch (error) {
      if (!this.isRunCurrent(run, generation) || run.isCancellationRequested) {
        return;
      }
      this.handleExecutionFailure(run, error);
    }
  }

  private async ensureProcess(generation: number): Promise<void> {
    await this.processDisposalPromise;
    if (this.disposed || generation !== this.lifecycleGeneration) {
      throw new Error('Codex execution session has been disposed.');
    }
    if (
      this.process
      && this.transport
      && this.process.isAlive()
    ) {
      return;
    }

    await this.shutdownDeadProcess();
    if (this.disposed || generation !== this.lifecycleGeneration) {
      throw new Error('Codex execution session has been disposed.');
    }
    const launchSpec = await resolveCodexAppServerLaunchSpec(createProviderLaunchHost(this.plugin, 'codex'));
    if (this.disposed || generation !== this.lifecycleGeneration) {
      throw new Error('Codex execution session has been disposed.');
    }

    const process = new CodexAppServerProcess(launchSpec);
    this.launchSpec = launchSpec;
    this.process = process;
    const exitHandler = () => this.handleProcessExit(process);
    this.processExitHandler = exitHandler;
    process.onExit(exitHandler);

    try {
      process.start();
      if (this.disposed || generation !== this.lifecycleGeneration) {
        throw new Error('Codex execution session has been disposed.');
      }
      const transport = new CodexRpcTransport(process);
      this.transport = transport;
      transport.start();
      if (this.disposed || generation !== this.lifecycleGeneration) {
        throw new Error('Codex execution session has been disposed.');
      }
      const initializeResult = await initializeCodexAppServerTransport(transport);
      if (this.disposed || generation !== this.lifecycleGeneration) {
        throw new Error('Codex execution session has been disposed.');
      }

      this.runtimeContext = createCodexRuntimeContext(launchSpec, initializeResult);
      this.dynamicToolRegistry = new CodexDynamicToolRegistry();
      this.dynamicToolRegistry.register(
        createCodexWorkspaceDependencyTool(this.runtimeContext),
      );
      this.dynamicToolRegistry.register(
        createCodexObsidianWorkspaceTool(this.plugin.obsidianWorkspace),
      );
      this.serverRequestRouter.setDynamicToolRegistry(this.dynamicToolRegistry);
      this.wireTransportHandlers(transport, generation);
    } catch (error) {
      try {
        await this.disposeOwnedProcess();
      } catch {
        // Preserve the startup failure that caused cleanup.
      }
      throw error;
    }
  }

  private async shutdownDeadProcess(): Promise<void> {
    await this.disposeOwnedProcess();
  }

  private wireTransportHandlers(
    transport: CodexRpcTransport,
    generation: number,
  ): void {
    const notificationMethods = [
      'item/agentMessage/delta',
      'item/started',
      'item/completed',
      'item/plan/delta',
      'item/reasoning/textDelta',
      'item/reasoning/summaryTextDelta',
      'item/reasoning/summaryPartAdded',
      'thread/tokenUsage/updated',
      'turn/plan/updated',
      'turn/completed',
      'error',
      'thread/started',
      'thread/closed',
      'thread/status/changed',
      'turn/started',
      'serverRequest/resolved',
      'item/commandExecution/outputDelta',
      'item/fileChange/outputDelta',
      'item/fileChange/patchUpdated',
      'item/autoApprovalReview/completed',
      'guardianWarning',
      'autoApprovalReview/strictReviewRequired',
      'rawResponseItem/completed',
      'rawResponse/completed',
      'event_msg',
    ];
    for (const method of notificationMethods) {
      transport.onNotification(
        method,
        (params) => {
          if (!this.isTransportCurrent(transport, generation)) return;
          this.handleNotification(method, params);
        },
      );
    }

    const serverRequestMethods = [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      'item/tool/requestUserInput',
      'item/tool/call',
      'mcpServer/elicitation/request',
    ];
    for (const method of serverRequestMethods) {
      transport.onServerRequest(
        method,
        (requestId, params) => {
          if (!this.isTransportCurrent(transport, generation)) {
            return Promise.reject(new Error('Stale Codex app-server transport.'));
          }
          return this.serverRequestRouter.handleServerRequest(
            requestId,
            method,
            params,
          );
        },
      );
    }
  }

  private isTransportCurrent(
    transport: CodexRpcTransport,
    generation: number,
  ): boolean {
    return (
      !this.disposed
      && this.transport === transport
      && generation === this.lifecycleGeneration
    );
  }

  private handleNotification(method: string, params: unknown): void {
    if (this.disposed) return;
    if (method === 'serverRequest/resolved') {
      const resolved = params as ServerRequestResolvedNotification;
      this.serverRequestRouter.resolveNativeRequest(
        resolved.requestId,
        resolved.threadId,
      );
      return;
    }

    this.backgroundTasks.observe(method, params);
    if (method === 'item/completed') {
      const notification = params as ItemCompletedNotification;
      if (notification.item.type === 'subAgentActivity') {
        if (notification.threadId === this.threadId) {
          this.subagents.activity(notification.item, notification.turnId);
        } else {
          this.subagents.childActivity(notification.threadId, notification.item, notification.turnId);
        }
      }
    }
    if (method === 'turn/started') {
      const started = params as TurnStartedNotification;
      if (this.subagents.turnStarted(started.threadId, started.turn.id)) return;
    }
    if (method === 'turn/completed') {
      const completed = params as TurnCompletedNotification;
      if (this.subagents.turnCompleted(completed.threadId, completed.turn)) return;
    }
    // Guardian warnings carry a thread but no turn, including on child threads.
    if (method === 'guardianWarning' && (params as { threadId: string }).threadId !== this.threadId) return;
    const childScope = extractNotificationScope(method, params);
    if (childScope && this.subagents.handleNotification(childScope.threadId, childScope.turnId, method, params)) return;

    const run = this.activeRun;
    if (!run || run.isTerminal || run.isCancellationRequested) return;
    if (method === 'turn/started') {
      const started = params as TurnStartedNotification;
      this.observeNativeTurn(started.threadId, started.turn.id);
      return;
    }
    if (method === 'thread/status/changed') {
      const changed = params as ThreadStatusChangedNotification;
      if (changed.threadId !== run.nativeThreadId) return;
      if (changed.status.type === 'idle') {
        this.scheduleMissedTurnCompletionRecovery(run);
      } else {
        this.cancelMissedTurnCompletionRecovery();
      }
      return;
    }

    const scope = extractNotificationScope(method, params);
    // Resume can replay usage from the previous turn before turn/start is acknowledged.
    // Usage is not evidence that the requested turn has started.
    if (method === 'thread/tokenUsage/updated' && !run.nativeTurnId) {
      this.pendingTurnNotifications.push({ method, params });
      return;
    }
    if (scope) {
      if (!this.observeNativeTurn(scope.threadId, scope.turnId)) return;
      if (
        scope.threadId !== run.nativeThreadId
        || scope.turnId !== run.nativeTurnId
      ) {
        return;
      }
    } else if (!run.nativeTurnId) {
      this.pendingTurnNotifications.push({ method, params });
      return;
    }

    if (method === 'turn/completed') {
      this.cancelMissedTurnCompletionRecovery();
      const completed = params as TurnCompletedNotification;
      run.completion = {
        status: completed.turn.status === 'inProgress'
          ? 'failed'
          : completed.turn.status,
        nativeTurnId: completed.turn.id,
        durationMs: completed.turn.durationMs,
        ...(completed.turn.error?.message
          ? { errorMessage: completed.turn.error.message }
          : {}),
      };
    }
    this.captureResponseUsage(run, method, params);
    if (method === 'item/autoApprovalReview/completed') {
      this.#rememberReview(params as GuardianReviewCompleted);
    }
    this.notificationRouter?.handleNotification(method, params);
  }

  private scheduleMissedTurnCompletionRecovery(run: CodexExecutionRun): void {
    if (
      this.completionRecoveryTimer
      || this.completionRecoveryRetryTimer
      || !run.nativeThreadId
      || !run.nativeTurnId
      || this.completionRecoveryInFlight
    ) {
      return;
    }
    if (this.completionRecoveryRun !== run) {
      this.completionRecoveryRun = run;
      this.completionRecoveryAttempts = 0;
    }
    const generation = this.lifecycleGeneration;
    this.completionRecoveryTimer = window.setTimeout(() => {
      this.completionRecoveryTimer = null;
      void this.recoverMissedTurnCompletion(run, generation);
    }, MISSED_TURN_COMPLETION_GRACE_MS);
  }

  private cancelMissedTurnCompletionRecovery(): void {
    if (this.completionRecoveryTimer !== null) {
      window.clearTimeout(this.completionRecoveryTimer);
    }
    if (this.completionRecoveryRetryTimer !== null) {
      window.clearTimeout(this.completionRecoveryRetryTimer);
    }
    this.completionRecoveryTimer = null;
    this.completionRecoveryRetryTimer = null;
    this.completionRecoveryRun = null;
    this.completionRecoveryAttempts = 0;
    this.completionRecoveryInFlight = false;
  }

  private async recoverMissedTurnCompletion(
    run: CodexExecutionRun,
    generation: number,
  ): Promise<void> {
    const transport = this.transport;
    const threadId = run.nativeThreadId;
    const turnId = run.nativeTurnId;
    if (
      !transport
      || !threadId
      || !turnId
      || this.activeRun !== run
      || run.isTerminal
      || run.isCancellationRequested
      || generation !== this.lifecycleGeneration
    ) {
      return;
    }

    this.completionRecoveryInFlight = true;
    this.completionRecoveryAttempts += 1;

    let result: ThreadReadResult;
    try {
      result = await transport.request<ThreadReadResult>(
        'thread/read',
        { threadId, includeTurns: true },
        THREAD_READ_RECOVERY_TIMEOUT_MS,
      );
    } catch {
      this.completionRecoveryInFlight = false;
      this.retryMissedTurnCompletion(run, generation);
      return;
    }
    this.completionRecoveryInFlight = false;
    if (
      this.activeRun !== run
      || run.isTerminal
      || run.isCancellationRequested
      || generation !== this.lifecycleGeneration
    ) {
      this.retryMissedTurnCompletion(run, generation);
      return;
    }
    const turn = result.thread.turns.find(candidate => candidate.id === turnId);
    if (!turn || turn.status === 'inProgress') {
      this.retryMissedTurnCompletion(run, generation);
      return;
    }
    this.handleNotification('turn/completed', { threadId, turn });
  }

  private retryMissedTurnCompletion(
    run: CodexExecutionRun,
    generation: number,
  ): void {
    if (
      this.activeRun !== run
      || run.isTerminal
      || run.isCancellationRequested
      || generation !== this.lifecycleGeneration
    ) {
      return;
    }
    if (this.completionRecoveryAttempts < MISSED_TURN_COMPLETION_MAX_ATTEMPTS) {
      const delay = MISSED_TURN_COMPLETION_RETRY_BASE_MS
        * (2 ** (this.completionRecoveryAttempts - 1));
      this.completionRecoveryRetryTimer = window.setTimeout(() => {
        this.completionRecoveryRetryTimer = null;
        this.scheduleMissedTurnCompletionRecovery(run);
      }, delay);
      return;
    }
    this.cancelMissedTurnCompletionRecovery();
    this.finishError(
      run,
      'provider',
      'Codex became idle, but its completed turn could not be recovered.',
      true,
    );
  }

  private observeNativeTurn(threadId: string, nativeTurnId: string): boolean {
    const run = this.activeRun;
    if (
      !run
      || run.isTerminal
      || run.isCancellationRequested
      || run.nativeThreadId !== threadId
    ) {
      return false;
    }
    if (run.nativeTurnId && run.nativeTurnId !== nativeTurnId) {
      return false;
    }
    this.markNativeConversationContextEstablished(run);
    if (!run.nativeTurnId) {
      run.nativeTurnId = nativeTurnId;
      this.serverRequestRouter.setActiveTurn({
        localTurnId: run.turnId,
        nativeThreadId: threadId,
        nativeTurnId,
        toolPolicy: this.currentRunToolPolicy ?? { kind: 'provider-default' },
      });
      run.emit({
        type: 'turn_started',
        scope: run.createScope(),
        accepted: true,
        nativeTurnId,
      });
      this.flushPendingTurnNotifications(run);
    }
    return true;
  }

  private markNativeConversationContextEstablished(
    run: CodexExecutionRun,
  ): void {
    if (this.nativeConversationContextEstablished) return;
    this.nativeConversationContextEstablished = true;
    this.publishNativeOwnershipSnapshot(run);
  }

  private currentRunToolPolicy: ProviderToolPolicy | null = null;

  private flushPendingTurnNotifications(run: CodexExecutionRun): void {
    const pending = this.pendingTurnNotifications;
    this.pendingTurnNotifications = [];
    for (const notification of pending) {
      const scope = extractNotificationScope(
        notification.method,
        notification.params,
      );
      if (
        scope
        && (
          scope.threadId !== run.nativeThreadId
          || scope.turnId !== run.nativeTurnId
        )
      ) {
        continue;
      }
      if (notification.method === 'turn/completed') {
        const completed = notification.params as TurnCompletedNotification;
        run.completion = {
          status: completed.turn.status === 'inProgress'
            ? 'failed'
            : completed.turn.status,
          nativeTurnId: completed.turn.id,
          durationMs: completed.turn.durationMs,
          ...(completed.turn.error?.message
            ? { errorMessage: completed.turn.error.message }
            : {}),
        };
      }
      this.captureResponseUsage(run, notification.method, notification.params);
      this.notificationRouter?.handleNotification(
        notification.method,
        notification.params,
      );
    }
  }

  private handleStreamChunk(run: CodexExecutionRun, chunk: StreamChunk): void {
    if (this.activeRun !== run || run.isTerminal) return;
    if (chunk.type === 'error') {
      this.finishError(
        run,
        chunk.code === 'provider_session_missing'
          ? 'provider-session-missing'
          : 'provider',
        chunk.content,
        chunk.code === 'provider_session_missing',
        chunk.providerSessionId,
      );
      return;
    }
    if (chunk.type === 'done') {
      const completion = run.completion;
      if (completion?.status === 'failed') {
        this.finishError(
          run,
          'provider',
          completion.errorMessage ?? 'Codex turn failed.',
          true,
        );
      } else if (
        completion?.status === 'interrupted'
        || run.isCancellationRequested
      ) {
        this.finishCancelled(run);
      } else {
        this.finishCompleted(run, completion?.nativeTurnId);
      }
      return;
    }

    const event = adaptCodexStreamChunk(chunk, run.createScope());
    if (event) run.emit(event);
  }

  private setLoadedThread(threadId: string): void {
    if (this.loadedThreadId && this.loadedThreadId !== threadId) this.backgroundTasks.reset();
    this.loadedThreadId = threadId;
  }

  private async ensureThread(
    run: CodexExecutionRun,
    request: ProviderExecutionRequest,
    model: string,
    settings: Record<string, unknown>,
    policy: CodexPolicy,
    baseInstructions: string,
    persistExtendedHistory: boolean | undefined,
    generation: number,
  ): Promise<CodexEnsuredThread> {
    this.currentRunToolPolicy = request.toolPolicy;
    if (
      this.pendingFork
      && (this.pendingForkTarget !== undefined || !this.threadId)
    ) {
      return this.ensureForkThread(
        run,
        request,
        model,
        settings,
        policy,
        baseInstructions,
        persistExtendedHistory,
        generation,
      );
    }

    if (this.threadId && this.loadedThreadId !== this.threadId) {
      const result = await this.transport!.request<ThreadResumeResult>(
        'thread/resume',
        {
          threadId: this.threadId,
          model,
          approvalPolicy: policy.approvalPolicy,
          sandbox: policy.sandbox,
          serviceTier: resolveCodexServiceTier(
            request.configuration.serviceTier ?? settings.serviceTier,
            model,
            settings,
          ),
          baseInstructions: this.workspaceDependencyToolVersion === null
            ? `${baseInstructions}\n\n${LEGACY_WORKSPACE_DEPENDENCY_INSTRUCTIONS}`
            : baseInstructions,
          experimentalRawEvents: true,
          ...(persistExtendedHistory !== undefined
            ? { persistExtendedHistory }
            : {}),
        },
      );
      this.subagents.seed(result.thread);
      this.setLoadedThread(result.thread.id);
      this.setLoadedThreadSandbox(sandboxModeOf(result.sandbox));
      return {
        threadId: result.thread.id,
        sessionFilePath: this.toHostSessionPath(result.thread.path),
      };
    }

    if (this.threadId) {
      return {
        threadId: this.threadId,
        sessionFilePath: this.sessionFilePath,
      };
    }

    const dynamicTools = shouldExposeDynamicTools(request.toolPolicy)
      ? this.dynamicToolRegistry.getThreadStartSpecs().filter(spec =>
        isThreadStartToolAllowed(request.toolPolicy, spec.namespace, spec.name)
      )
      : [];
    const result = await this.transport!.request<ThreadStartResult>(
      'thread/start',
      {
        model,
        cwd: this.resolveTargetWorkingDirectory(),
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandbox,
        serviceTier: resolveCodexServiceTier(
          request.configuration.serviceTier ?? settings.serviceTier,
          model,
          settings,
        ),
        baseInstructions,
        experimentalRawEvents: true,
        ...(persistExtendedHistory === false
          ? { ephemeral: true }
          : {}),
        ...(persistExtendedHistory !== undefined
          ? { persistExtendedHistory }
          : {}),
        ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
      },
    );
    this.subagents.seed(result.thread);
    this.setLoadedThread(result.thread.id);
    this.setLoadedThreadSandbox(sandboxModeOf(result.sandbox));
    this.workspaceDependencyToolVersion = dynamicTools.some(spec =>
      spec.namespace === CODEX_WORKSPACE_DEPENDENCY_TOOL_NAMESPACE
      && spec.name === CODEX_WORKSPACE_DEPENDENCY_TOOL_NAME
    )
      ? CODEX_WORKSPACE_DEPENDENCY_TOOL_VERSION
      : null;
    const sessionFilePath = this.toHostSessionPath(result.thread.path);
    this.threadId = result.thread.id;
    this.sessionFilePath = sessionFilePath;
    this.publishNativeOwnershipSnapshot(run);
    return {
      threadId: result.thread.id,
      sessionFilePath,
    };
  }

  private ensureForkThread(
    run: CodexExecutionRun,
    request: ProviderExecutionRequest,
    model: string,
    settings: Record<string, unknown>,
    policy: CodexPolicy,
    baseInstructions: string,
    persistExtendedHistory: boolean | undefined,
    generation: number,
  ): Promise<CodexEnsuredThread> {
    if (this.forkSetupPromise) return this.forkSetupPromise;
    const transport = this.transport;
    if (!transport || !this.pendingFork) {
      return Promise.reject(new Error('Codex fork setup is not available.'));
    }

    const setup = this.materializeForkThread(
      run,
      request,
      model,
      settings,
      policy,
      baseInstructions,
      persistExtendedHistory,
      generation,
      transport,
    );
    this.forkSetupPromise = setup;
    void setup.then(
      () => this.clearForkSetup(setup),
      () => this.clearForkSetup(setup),
    );
    return setup;
  }

  private async materializeForkThread(
    run: CodexExecutionRun,
    request: ProviderExecutionRequest,
    model: string,
    settings: Record<string, unknown>,
    policy: CodexPolicy,
    baseInstructions: string,
    persistExtendedHistory: boolean | undefined,
    generation: number,
    transport: CodexRpcTransport,
  ): Promise<CodexEnsuredThread> {
    const fork = this.pendingFork;
    if (!fork) throw new Error('Codex fork source is not available.');

    let target = this.pendingForkTarget;
    if (!target) {
      target = await this.resolveForkIdentity(run, fork, transport);
    }

    if (!this.isRunCurrent(run, generation)) {
      throw new Error('Codex fork setup was interrupted after child adoption.');
    }

    const resumeResult = await transport.request<ThreadResumeResult>(
      'thread/resume',
      {
        threadId: target.threadId,
        model,
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandbox,
        serviceTier: resolveCodexServiceTier(
          request.configuration.serviceTier ?? settings.serviceTier,
          model,
          settings,
        ),
        baseInstructions: `${baseInstructions}\n\n${LEGACY_WORKSPACE_DEPENDENCY_INSTRUCTIONS}`,
        experimentalRawEvents: true,
        ...(persistExtendedHistory !== undefined
          ? { persistExtendedHistory }
          : {}),
      },
    );
    if (!this.isRunCurrent(run, generation)) {
      throw new Error('Codex fork setup was interrupted while resuming the child.');
    }
    if (resumeResult.thread.id !== target.threadId) {
      throw new Error('Codex resumed a different thread than the owned fork target.');
    }

    this.setLoadedThread(target.threadId);
    this.setLoadedThreadSandbox(sandboxModeOf(resumeResult.sandbox));
    const checkpointIndex = resumeResult.thread.turns.findIndex(
      turn => turn.id === fork.resumeAt,
    );
    if (checkpointIndex < 0) {
      throw new Error(`Fork checkpoint not found: ${fork.resumeAt}`);
    }
    const firstLaterTurn = resumeResult.thread.turns[checkpointIndex + 1];
    if (firstLaterTurn) {
      let revertResult: ThreadRevertResult;
      try {
        revertResult = await transport.request<ThreadRevertResult>(
          'thread/revert',
          { threadId: target.threadId, beforeTurnId: firstLaterTurn.id },
        );
      } catch (error) {
        // Only an explicit method rejection proves no revert was applied.
        const unsupported = error instanceof CodexRpcResponseError && (
          error.code === -32601
          || (error.code === -32600 && error.message.startsWith(
            'Invalid request: unknown variant `thread/revert`, expected ',
          ))
        );
        if (!unsupported) throw error;
        if (!this.isRunCurrent(run, generation)) {
          throw new Error('Codex fork setup was interrupted before legacy rollback.', { cause: error });
        }
        revertResult = await transport.request<ThreadRollbackResult>(
          'thread/rollback',
          {
            threadId: target.threadId,
            numTurns: resumeResult.thread.turns.length - checkpointIndex - 1,
          },
        );
      }
      if (!this.isRunCurrent(run, generation)) {
        throw new Error('Codex fork setup was interrupted while reverting the child.');
      }
      if (revertResult.thread.id !== target.threadId) {
        throw new Error('Codex reverted a different thread than the owned fork target.');
      }
    }

    this.consumePendingForkState();
    this.updateSnapshot('idle');
    this.emitSnapshot(run);
    return {
      threadId: target.threadId,
      sessionFilePath: target.sessionFilePath ?? null,
      forkCheckpoint: fork.resumeAt,
    };
  }

  private resolveForkIdentity(
    run: CodexExecutionRun,
    fork: NonNullable<CodexProviderState['forkSource']>,
    transport: CodexRpcTransport,
  ): Promise<CodexPendingForkTarget> {
    if (this.forkIdentityPromise) return this.forkIdentityPromise;

    const pathMapper = this.launchSpec?.pathMapper;
    const identity = transport.request<ThreadForkResult>(
      'thread/fork',
      { threadId: fork.sessionId, lastTurnId: fork.resumeAt },
    ).then((forkResult) => {
      this.setLoadedThreadSandbox(sandboxModeOf(forkResult.sandbox));
      const threadId = normalizeString(forkResult.thread.id);
      if (!threadId) {
        throw new Error('Codex fork did not return a child thread ID.');
      }
      const sessionFilePath = forkResult.thread.path
        ? pathMapper?.toHostPath(forkResult.thread.path) ?? forkResult.thread.path
        : null;
      const target: CodexPendingForkTarget = {
        threadId,
        ...(sessionFilePath
          ? { sessionFilePath }
          : {}),
      };
      this.adoptPendingForkTarget(run, target);
      return target;
    });
    this.forkIdentityPromise = identity;
    void identity.then(
      () => this.clearForkIdentity(identity),
      () => this.clearForkIdentity(identity),
    );
    return identity;
  }

  private adoptPendingForkTarget(
    run: CodexExecutionRun,
    target: CodexPendingForkTarget,
  ): void {
    this.pendingForkTarget = target;
    this.threadId = target.threadId;
    this.sessionFilePath = target.sessionFilePath ?? null;
    this.updateSnapshot('idle');
    this.emitSnapshot(run);
  }

  private clearForkSetup(setup: Promise<CodexEnsuredThread>): void {
    if (this.forkSetupPromise === setup) {
      this.forkSetupPromise = null;
    }
  }

  private clearForkIdentity(
    identity: Promise<CodexPendingForkTarget>,
  ): void {
    if (this.forkIdentityPromise === identity) {
      this.forkIdentityPromise = null;
    }
  }

  private async settleForkIdentity(): Promise<void> {
    const identity = this.forkIdentityPromise;
    if (!identity) return;
    try {
      await identity;
    } catch {
      // A rejected fork request exposes no child identity to retain.
    }
  }

  private async settleForkSetup(): Promise<void> {
    const setup = this.forkSetupPromise;
    if (!setup) return;
    try {
      await setup;
    } catch {
      // The active run owns error or cancellation projection.
    }
  }

  private cancelRun(run: CodexExecutionRun): void {
    if (this.activeRun !== run || run.isTerminal) return;
    this.cancelMissedTurnCompletionRecovery();
    this.lifecycleGeneration += 1;
    this.serverRequestRouter.abortAll('cancelled');
    const transport = this.transport;
    if (transport && run.nativeThreadId && run.nativeTurnId) {
      void transport.request('turn/interrupt', {
        threadId: run.nativeThreadId,
        turnId: run.nativeTurnId,
      }).catch(() => undefined);
    }
    const processDisposal = this.disposeOwnedProcessAfterForkIdentity();
    void Promise.allSettled([
      processDisposal,
      this.settleForkSetup(),
    ]).then(() => this.finishCancelled(run));
  }

  private finishCompleted(
    run: CodexExecutionRun,
    nativeCheckpointId?: string,
  ): void {
    if (this.activeRun !== run || run.isTerminal) return;
    this.finishRunState(run);
    const counts = [...run.responseTokens.values()];
    const turnStats = createTurnStats(
      counts.length > 0 && counts.every(isTokenCount)
        ? counts.reduce((sum, count) => sum + count, 0)
        : undefined,
      run.completion?.durationMs,
    );
    run.finish({
      type: 'turn_completed',
      ...(turnStats ? { turnStats } : {}),
      scope: run.createScope(),
      reason: 'completed',
      ...(nativeCheckpointId
        ? {
            nativeAssistantId: nativeCheckpointId,
            nativeCheckpointId,
          }
        : {}),
    });
    this.releaseRun(run);
  }

  private captureResponseUsage(run: CodexExecutionRun, method: string, params: unknown): void {
    if (method !== 'rawResponse/completed' || !params || typeof params !== 'object') return;
    const response = params as {
      threadId?: string;
      turnId?: string;
      responseId?: string;
      usage?: { outputTokens?: unknown };
    };
    if (
      response.threadId !== run.nativeThreadId
      || response.turnId !== run.nativeTurnId
      || !response.responseId
    ) return;
    run.responseTokens.set(
      response.responseId,
      isTokenCount(response.usage?.outputTokens) ? response.usage.outputTokens : undefined,
    );
  }

  private finishCancelled(run: CodexExecutionRun): void {
    if (this.activeRun !== run || run.isTerminal) return;
    this.finishRunState(run);
    run.finish({
      type: 'cancelled',
      scope: run.createScope(),
      reason: 'cancelled',
    });
    this.releaseRun(run);
  }

  private finishError(
    run: CodexExecutionRun,
    category: ProviderExecutionErrorCategory,
    message: string,
    recoverable: boolean,
    missingProviderSessionId?: string,
  ): void {
    if (this.activeRun !== run || run.isTerminal) return;
    const shouldInvalidate =
      category === 'provider-session-missing'
      || category === 'process-exited'
      || category === 'transport';
    if (shouldInvalidate) {
      const reason: ProviderSessionInvalidation['reason'] =
        category === 'provider-session-missing'
          ? 'provider-session-missing'
          : category === 'process-exited'
            ? 'process-exited'
            : 'transport-closed';
      this.updateSnapshot('invalidated', {
        reason,
        recoverable,
        message,
      });
    } else {
      this.updateSnapshot('idle');
    }
    this.emitSnapshot(run);
    run.finish({
      type: 'execution_error',
      scope: run.createScope(),
      category,
      message,
      recoverable,
      ...(missingProviderSessionId ? { missingProviderSessionId } : {}),
    });
    this.releaseRun(run);
  }

  private finishRunState(run: CodexExecutionRun): void {
    this.updateSnapshot('idle');
    this.emitSnapshot(run);
  }

  private releaseRun(run: CodexExecutionRun): void {
    this.cancelMissedTurnCompletionRecovery();
    this.notificationRouter?.endTurn();
    this.notificationRouter = null;
    this.pendingTurnNotifications = [];
    this.serverRequestRouter.abortAll(
      run.isCancellationRequested ? 'cancelled' : 'resolved',
    );
    this.cleanupInputBundles();
    this.currentRunToolPolicy = null;
    if (this.activeRun === run) {
      this.activeRun = null;
    }
    this.discoverSessionFile();
  }

  private handleExecutionFailure(
    run: CodexExecutionRun,
    error: unknown,
  ): void {
    const message = error instanceof Error
      ? error.message
      : 'Unknown Codex error';
    if (isMissingThreadError(message)) {
      this.finishError(
        run,
        'provider-session-missing',
        message,
        true,
        this.threadId ?? undefined,
      );
      return;
    }
    const category = isTransportError(message) ? 'transport' : 'provider';
    this.finishError(run, category, message, category === 'transport');
  }

  private handleProcessExit(process: CodexAppServerProcess): void {
    if (this.process !== process || this.disposed) return;
    this.lifecycleGeneration += 1;
    const run = this.activeRun;
    // The dead transport cannot deliver an unresolved fork identity.
    const processDisposal = this.disposeOwnedProcess();
    if (run && !run.isTerminal && !run.isCancellationRequested) {
      const forkSetup = this.forkSetupPromise;
      if (forkSetup) {
        void Promise.allSettled([
          processDisposal,
          this.settleForkSetup(),
        ]).then(() => {
          this.finishError(
            run,
            'process-exited',
            'Codex app-server process exited unexpectedly.',
            true,
          );
        });
      } else {
        this.finishError(
          run,
          'process-exited',
          'Codex app-server process exited unexpectedly.',
          true,
        );
      }
    } else {
      this.updateSnapshot('invalidated', {
        reason: 'process-exited',
        recoverable: true,
        message: 'Codex app-server process exited unexpectedly.',
      });
      this.emitSessionState();
    }
    void processDisposal.catch(() => undefined);
  }

  private async disposeOwnedProcessAfterForkIdentity(): Promise<void> {
    await this.settleForkIdentity();
    await this.disposeOwnedProcess();
  }

  private disposeOwnedProcess(): Promise<void> {
    if (this.processDisposalPromise) return this.processDisposalPromise;

    const transport = this.transport;
    this.transport = null;
    const process = this.process;
    this.process = null;
    const exitHandler = this.processExitHandler;
    this.processExitHandler = null;
    if (process && exitHandler) process.offExit(exitHandler);

    this.launchSpec = null;
    this.runtimeContext = null;
    this.recentDenials = [];
    this.loadedThreadId = null;
    this.backgroundTasks.reset();
    this.setLoadedThreadSandbox(null);
    this.dynamicToolRegistry = new CodexDynamicToolRegistry();
    this.serverRequestRouter.setDynamicToolRegistry(null);

    if (!transport && !process) return Promise.resolve();

    let cleanupError: unknown;
    try {
      transport?.dispose();
    } catch (error) {
      cleanupError = error;
    }
    const pending = (async () => {
      try {
        await process?.shutdown();
      } catch (error) {
        cleanupError ??= error;
      }
      if (cleanupError instanceof Error) throw cleanupError;
      if (cleanupError !== undefined) {
        throw new Error(String(cleanupError));
      }
    })();
    this.processDisposalPromise = pending;
    void pending.then(
      () => this.clearProcessDisposal(pending),
      () => this.clearProcessDisposal(pending),
    );
    return pending;
  }

  private clearProcessDisposal(pending: Promise<void>): void {
    if (this.processDisposalPromise === pending) {
      this.processDisposalPromise = null;
    }
  }

  private emitSnapshot(run: CodexExecutionRun): void {
    run.emit({
      type: 'session_state_changed',
      scope: run.createScope(),
      snapshot: this.snapshot,
    });
  }

  private emitSessionState(): void {
    const event: ProviderSessionEvent = {
      type: 'session_state_changed',
      scope: {
        kind: 'session',
        sessionInstanceId: this.sessionInstanceId,
        sequence: ++this.sessionEventSequence,
      },
      snapshot: this.snapshot,
    };
    for (const listener of this.sessionEventListeners) {
      try {
        listener(event);
      } catch {
        // Session listeners cannot interfere with native lifecycle cleanup.
      }
    }
  }

  private emitBackgroundTasksChanged(): void {
    const event: ProviderSessionEvent = {
      type: 'background_tasks_changed',
      scope: {
        kind: 'session',
        sessionInstanceId: this.sessionInstanceId,
        sequence: ++this.sessionEventSequence,
      },
    };
    for (const listener of this.sessionEventListeners) {
      try {
        listener(event);
      } catch {
        // Presentation listeners cannot interfere with native work.
      }
    }
  }

  private emitSubagentUpdate(subagent: SubagentInfo): void {
    const event: ProviderSessionEvent = {
      type: 'subagent_updated',
      scope: {
        kind: 'session',
        sessionInstanceId: this.sessionInstanceId,
        sequence: ++this.sessionEventSequence,
      },
      subagent,
    };
    for (const listener of this.sessionEventListeners) {
      try {
        listener(event);
      } catch {
        // Session listeners cannot interfere with native event handling.
      }
    }
  }

  private publishNativeOwnershipSnapshot(run: CodexExecutionRun): void {
    const currentSnapshot = this.snapshot;
    const isCurrentExecution = (
      this.activeRun === run
      && !run.isTerminal
      && !run.isCancellationRequested
      && !this.disposed
      && currentSnapshot.status !== 'invalidated'
      && currentSnapshot.status !== 'disposed'
      && currentSnapshot.status !== 'cancelling'
    );
    if (isCurrentExecution) {
      this.updateSnapshot('executing');
    } else if (currentSnapshot.status === 'invalidated') {
      this.updateSnapshot('invalidated', currentSnapshot.invalidation);
    } else {
      this.updateSnapshot(currentSnapshot.status);
    }
    if (this.activeRun === run && !run.isTerminal) {
      this.emitSnapshot(run);
    } else {
      this.emitSessionState();
    }
  }

  private updateSnapshot(
    status: ProviderSessionStatus,
    invalidation?: ProviderSessionInvalidation,
  ): void {
    this.snapshot = status === 'invalidated'
      ? this.buildSnapshot(status, this.snapshot.revision + 1, invalidation)
      : this.buildSnapshot(status, this.snapshot.revision + 1);
  }

  private buildSnapshot(
    status: ProviderSessionStatus,
    revision: number,
    invalidation?: ProviderSessionInvalidation,
  ): ProviderSessionSnapshot {
    const providerState = {
      ...this.seedState,
      ...(this.threadId
        ? {
            threadId: this.threadId,
            nativeConversationContextEstablished:
              this.nativeConversationContextEstablished,
          }
        : {}),
      ...(this.sessionFilePath
        ? { sessionFilePath: this.sessionFilePath }
        : {}),
      ...(this.resolveTranscriptRootHost()
        ? { transcriptRootPath: this.resolveTranscriptRootHost()! }
        : {}),
      ...(this.workspaceDependencyToolVersion !== null
        ? {
            workspaceDependencyToolVersion:
              this.workspaceDependencyToolVersion,
          }
        : {}),
      ...(this.pendingForkTarget
        ? { pendingForkTarget: { ...this.pendingForkTarget } }
        : {}),
    } as CodexProviderState & Record<string, unknown>;
    for (const key of this.providerStateDeletes) {
      delete providerState[key];
    }
    const providerStateDeletes = [...this.providerStateDeletes];
    const base = {
      providerId: this.providerId,
      revision,
      ...(this.threadId ? { providerSessionId: this.threadId } : {}),
      providerState: Object.freeze(providerState),
      ...(providerStateDeletes.length > 0
        ? { providerStateDeletes: Object.freeze(providerStateDeletes) }
        : {}),
    };
    if (status === 'invalidated') {
      const resolvedInvalidation: ProviderSessionInvalidation = invalidation ?? {
        reason: 'provider-error',
        recoverable: false,
      };
      return Object.freeze({
          ...base,
          status,
          invalidation: Object.freeze(resolvedInvalidation),
        });
    }
    return Object.freeze({ ...base, status });
  }

  private consumePendingForkState(): void {
    this.pendingFork = undefined;
    this.pendingForkTarget = undefined;
    for (const key of CODEX_CONSUMED_FORK_STATE_KEYS) {
      this.providerStateDeletes.add(key);
    }
  }

  private resolveProviderSettings(): Record<string, unknown> {
    const settings = this.plugin.settings as Record<string, unknown>;
    return {
      ...settings,
      model: readProviderProjection(settings, 'savedProviderModel')
        ?? settings.model,
      effortLevel: readProviderProjection(settings, 'savedProviderEffort')
        ?? settings.effortLevel,
      serviceTier: readProviderProjection(settings, 'savedProviderServiceTier')
        ?? settings.serviceTier,
      permissionMode: readProviderProjection(
        settings,
        'savedProviderPermissionMode',
      ) ?? settings.permissionMode,
    };
  }

  private resolveModel(
    request: ProviderExecutionRequest,
    settings: Record<string, unknown>,
  ): string | null {
    const selected = normalizeString(request.configuration.model)
      ?? normalizeString(settings.model);
    if (!selected) return null;
    const runtimeModel = toCodexRuntimeModelId(selected);
    const enabled = getCodexModelOptions(settings).some(
      option => toCodexRuntimeModelId(option.value) === runtimeModel,
    );
    return enabled ? runtimeModel : null;
  }

  private resolveReasoningEffort(
    request: ProviderExecutionRequest,
    settings: Record<string, unknown>,
    model: string,
  ): string | null {
    const codexSettings = getCodexProviderSettings(settings);
    const modelMetadata = findCodexModel(codexSettings.discoveredModels, model);
    if (modelMetadata?.supportedReasoningEfforts.length === 0) return null;

    const requestedEffort = request.configuration.reasoning === null
      ? null
      : normalizeString(request.configuration.reasoning)
        ?? normalizeString(settings.effortLevel);
    const effort = resolveCodexReasoningEffort(
      modelMetadata,
      codexSettings.enableUltraEffort,
      requestedEffort,
    );
    if (!effort) {
      throw new Error(`Codex model "${model}" has no enabled reasoning efforts.`);
    }
    return effort;
  }

  private resolveBaseInstructions(request: ProviderExecutionRequest): string {
    const base = resolveProviderSystemInstructions(
      request.configuration.systemInstructions,
      () => buildSystemPrompt(this.getSystemPromptSettings(), {
        capabilities: {
          obsidianVaultTool: shouldExposeDynamicTools(request.toolPolicy)
            && isThreadStartToolAllowed(request.toolPolicy, 'obsidian', 'vault'),
        },
      }),
    ) ?? '';
    return [
      base,
      ...(request.toolPolicy.kind === 'passive' ? [PASSIVE_INSTRUCTIONS] : []),
    ].filter(Boolean).join('\n\n');
  }

  private getSystemPromptSettings(): SystemPromptSettings {
    return {
      mediaFolder: this.plugin.settings.mediaFolder,
      customPrompt: this.plugin.settings.systemPrompt,
      vaultPath: this.config.vaultWorkingDirectory,
      userName: this.plugin.settings.userName,
    };
  }

  private resolveNativePersistence(): boolean | undefined {
    if (this.config.nativePersistence === 'enabled') return true;
    if (this.config.nativePersistence === 'disabled-if-supported') return false;
    return this.config.lifecycle === 'persistent';
  }

  private resolvePolicy(
    request: ProviderExecutionRequest,
    settings: Record<string, unknown>,
  ): CodexPolicy {
    const toolPolicy = request.toolPolicy;
    if (toolPolicy.kind === 'passive' || toolPolicy.kind === 'read-only') {
      return {
        approvalPolicy: 'never',
        sandbox: 'read-only',
        sandboxPolicy: strictReadOnlySandbox(),
      };
    }
    if (toolPolicy.kind === 'allow-list') {
      return {
        approvalPolicy: 'never',
        sandbox: 'read-only',
        sandboxPolicy: strictReadOnlySandbox(),
      };
    }
    if (toolPolicy.kind === 'unrestricted') {
      return {
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
    }

    const permissionMode =
      normalizeString(request.configuration.permissionMode)
      ?? normalizeString(request.configuration.mode)
      ?? normalizeString(settings.permissionMode)
      ?? 'normal';
    const safeMode = getCodexProviderSettings(settings).safeMode;
    const sandboxConfig = resolveCodexSandboxConfig(permissionMode, safeMode);
    if (sandboxConfig.sandbox === 'danger-full-access') {
      return { ...sandboxConfig, sandboxPolicy: { type: 'dangerFullAccess' } };
    }
    if (sandboxConfig.sandbox === 'read-only') {
      return { ...sandboxConfig, sandboxPolicy: strictReadOnlySandbox() };
    }
    return sandboxConfig;
  }

  private setLoadedThreadSandbox(mode: string | null): number {
    this.loadedThreadSandbox = mode;
    return ++this.loadedThreadSandboxRevision;
  }

  private async resolveTurnSandboxPolicy(
    policy: CodexPolicy,
  ): Promise<SandboxPolicy | undefined> {
    if (policy.sandboxPolicy) return policy.sandboxPolicy;
    if (this.loadedThreadSandbox === policy.sandbox) return undefined;
    if (policy.sandbox !== 'workspace-write') return strictReadOnlySandbox();

    const { config } = await this.transport!.request<ConfigReadResult>('config/read', {
      cwd: this.resolveTargetWorkingDirectory(),
    } satisfies ConfigReadParams);
    const configured = config.sandbox_workspace_write;
    return {
      type: 'workspaceWrite',
      writableRoots: configured?.writable_roots ?? [],
      readOnlyAccess: { type: 'fullAccess' },
      networkAccess: configured?.network_access ?? false,
      excludeTmpdirEnvVar: configured?.exclude_tmpdir_env_var ?? false,
      excludeSlashTmp: configured?.exclude_slash_tmp ?? false,
    };
  }

  private buildTurnPrompt(
    request: ProviderExecutionRequest,
    forkCheckpoint?: string,
    replayConversationHistory = false,
  ): string {
    let prompt = request.input
      .filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n\n');
    const context = request.context;
    if (context?.currentNote) {
      prompt = context.currentNote.content === undefined
        ? appendCurrentNote(prompt, context.currentNote.path)
        : appendCurrentNoteContent(
          prompt,
          context.currentNote.path,
          context.currentNote.content,
        );
    }
    if (context?.editorSelection) {
      prompt = appendEditorContext(prompt, context.editorSelection);
    }
    if (context?.browserSelection) {
      prompt = appendBrowserContext(prompt, context.browserSelection);
    }
    if (context?.canvasSelection) {
      prompt = appendCanvasContext(prompt, context.canvasSelection);
    }
    if (context?.contextFiles?.length) {
      prompt = appendContextFiles(prompt, [...context.contextFiles]);
    }
    if (context?.externalContextPaths?.length) {
      prompt = appendContextFiles(prompt, [...context.externalContextPaths]);
    }

    const history = request.conversationHistory;
    if (!history?.length) return prompt;
    if (forkCheckpoint) {
      const checkpointIndex = history.findIndex(
        message => message.assistantMessageId === forkCheckpoint,
      );
      if (checkpointIndex >= 0 && checkpointIndex < history.length - 1) {
        const compiledSuffix = compileHistoryContext(
          history.slice(checkpointIndex + 1),
          DEFAULT_HISTORY_REPLAY_BUDGET,
        );
        reportHistoryReplay(request, compiledSuffix.stats);
        if (compiledSuffix.text.trim()) return `${compiledSuffix.text}\n\nUser: ${prompt}`;
      }
      return prompt;
    }
    if (replayConversationHistory) {
      const compiledHistory = compileHistoryContext(
        history as ChatMessage[],
        DEFAULT_HISTORY_REPLAY_BUDGET,
      );
      reportHistoryReplay(request, compiledHistory.stats);
      return buildPromptWithHistoryContext(
        compiledHistory.text || null,
        prompt,
        prompt,
        history as ChatMessage[],
      );
    }
    return prompt;
  }

  private buildInputBundle(
    request: ProviderExecutionRequest,
    promptOverride?: string,
  ): CodexInputBundle {
    const input: UserInput[] = [];
    let tempDirectory: string | null = null;
    const cleanup = () => {
      if (!tempDirectory) return;
      try {
        fs.rmSync(tempDirectory, { recursive: true, force: true });
      } catch {
        // Temporary image cleanup is best-effort.
      }
      tempDirectory = null;
    };

    try {
      const images = request.input
        .filter(block => block.type === 'image')
        .map(block => block.image);
      if (images.length > 0) {
        tempDirectory = fs.mkdtempSync(
          path.join(os.tmpdir(), 'claudian-codex-images-'),
        );
        images.forEach((image, index) => {
          if (!image.mediaType.startsWith('image/')) return;
          const filePath = path.join(
            tempDirectory!,
            `${index + 1}-${toAttachmentFilename(image, index)}`,
          );
          fs.writeFileSync(filePath, Buffer.from(image.data, 'base64'));
          input.push({
            type: 'localImage',
            path: this.mapRequiredHostPath(filePath),
          });
        });
      }

      const prompt = promptOverride
        ?? request.input
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n\n');
      if (prompt) {
        input.push({ type: 'text', text: prompt, text_elements: [] });
      }
      return { input, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  private disposeInputBundle(bundle: CodexInputBundle): void {
    this.activeInputBundles.delete(bundle);
    bundle.cleanup();
  }

  private cleanupInputBundles(): void {
    for (const bundle of this.activeInputBundles) bundle.cleanup();
    this.activeInputBundles.clear();
  }

  private resolveTargetWorkingDirectory(): string {
    if (!this.launchSpec) return this.config.vaultWorkingDirectory;
    const mapped = this.launchSpec.pathMapper.toTargetPath(
      this.config.vaultWorkingDirectory,
    );
    return mapped ?? this.launchSpec.targetCwd;
  }

  private mapRequiredHostPath(hostPath: string): string {
    const targetPath = this.mapHostPathToTarget(hostPath);
    if (!targetPath) {
      throw new Error(
        `Codex cannot access path from the selected target: ${hostPath}`,
      );
    }
    return targetPath;
  }

  private mapHostPathToTarget(hostPath: string | null): string | null {
    if (!hostPath) return null;
    return this.launchSpec?.pathMapper.toTargetPath(hostPath) ?? hostPath;
  }

  private toHostSessionPath(targetPath: string | null | undefined): string | null {
    if (!targetPath) return null;
    return this.launchSpec?.pathMapper.toHostPath(targetPath) ?? targetPath;
  }

  private resolveTranscriptRootHost(): string | null {
    return this.runtimeContext?.sessionsDirHost
      ?? deriveCodexSessionsRootFromSessionPath(this.sessionFilePath);
  }

  private discoverSessionFile(): void {
    const threadId = this.threadId;
    if (
      this.disposed
      || this.config.lifecycle !== 'persistent'
      || this.sessionFilePath
      || !threadId
      || this.sessionFileDiscoveryThreadId === threadId
    ) return;

    const generation = this.lifecycleGeneration;
    this.sessionFileDiscoveryThreadId = threadId;
    void findCodexSessionFileAsync(
      threadId,
      this.resolveTranscriptRootHost() ?? undefined,
    ).then(found => {
      if (
        !found
        || this.disposed
        || generation !== this.lifecycleGeneration
        || this.threadId !== threadId
        || this.sessionFilePath
      ) return;

      this.sessionFilePath = found;
      this.updateSnapshot(this.snapshot.status);
      this.emitSessionState();
    }).catch(() => {
      // Transcript discovery is best effort and must not affect turn completion.
    }).finally(() => {
      if (this.sessionFileDiscoveryThreadId === threadId) {
        this.sessionFileDiscoveryThreadId = null;
      }
    });
  }

  private isRunCurrent(
    run: CodexExecutionRun,
    generation: number,
  ): boolean {
    return (
      !this.disposed
      && generation === this.lifecycleGeneration
      && this.activeRun === run
      && !run.isTerminal
      && !run.isCancellationRequested
    );
  }
}

function normalizeString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizePendingForkTarget(
  value: unknown,
): CodexPendingForkTarget | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const threadId = normalizeString(record.threadId);
  if (!threadId) return undefined;
  const sessionFilePath = normalizeString(record.sessionFilePath);
  return {
    threadId,
    ...(sessionFilePath ? { sessionFilePath } : {}),
  };
}

function readProviderProjection(
  settings: Record<string, unknown>,
  key: string,
): unknown {
  const map = settings[key];
  return map && typeof map === 'object' && !Array.isArray(map)
    ? (map as Record<string, unknown>).codex
    : undefined;
}

function resolveCodexSandboxConfig(
  permissionMode: string,
  safeMode: CodexSafeMode,
): { approvalPolicy: string; sandbox: string } {
  if (permissionMode === 'yolo') {
    return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  }
  if (permissionMode === 'plan') {
    return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
  }
  return { approvalPolicy: 'on-request', sandbox: safeMode };
}

function sandboxModeOf(policy: SandboxPolicy | undefined): string | null {
  switch (policy?.type) {
    case 'dangerFullAccess': return 'danger-full-access';
    case 'workspaceWrite': return 'workspace-write';
    case 'readOnly': return 'read-only';
    default: return null;
  }
}

function strictReadOnlySandbox(): SandboxPolicy {
  return {
    type: 'readOnly',
    access: { type: 'fullAccess' },
    networkAccess: false,
  };
}

function resolveCodexServiceTier(
  serviceTier: unknown,
  modelId: string,
  settings: Record<string, unknown>,
): string | null {
  const model = findCodexModel(
    getCodexProviderSettings(settings).discoveredModels,
    modelId,
  );
  return resolveCodexModelServiceTier(model, serviceTier, modelId);
}

function shouldExposeDynamicTools(policy: ProviderToolPolicy): boolean {
  return (
    policy.kind === 'provider-default'
    || policy.kind === 'unrestricted'
    || policy.kind === 'allow-list'
  );
}

function isThreadStartToolAllowed(
  policy: ProviderToolPolicy,
  namespace: string | null | undefined,
  name: string,
): boolean {
  if (policy.kind === 'provider-default' || policy.kind === 'unrestricted') {
    return true;
  }
  if (policy.kind !== 'allow-list') return false;
  const qualified = namespace ? `${namespace}.${name}` : name;
  return policy.names.includes(name) || policy.names.includes(qualified);
}

function isCompactRequest(request: ProviderExecutionRequest): boolean {
  const text = request.input
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim();
  return text.toLowerCase() === '/compact';
}

function startsWithCompactCommand(request: ProviderExecutionRequest): boolean {
  const text = request.input
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('')
    .trim();
  return /^\/compact\s+/i.test(text);
}

function extractNotificationScope(
  method: string,
  params: unknown,
): { threadId: string; turnId: string } | null {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return null;
  }
  const notification = params as Record<string, unknown>;
  const threadId = normalizeString(notification.threadId);
  if (!threadId) return null;
  if (method === 'turn/completed') {
    const turn = notification.turn;
    const turnId = turn && typeof turn === 'object' && !Array.isArray(turn)
      ? normalizeString((turn as Record<string, unknown>).id)
      : null;
    return turnId ? { threadId, turnId } : null;
  }
  const turnId = normalizeString(notification.turnId)
    ?? normalizeString(notification.turn_id);
  return turnId ? { threadId, turnId } : null;
}

function isMissingThreadError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('thread') && (
      normalized.includes('not found')
      || normalized.includes('does not exist')
      || normalized.includes('missing')
    )
  );
}

function isTransportError(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes('transport')
    || normalized.includes('request timeout')
    || normalized.includes('process exited')
  );
}

function toAttachmentFilename(
  attachment: ImageAttachment,
  index: number,
): string {
  const sourceName = attachment.name.trim();
  const base = sourceName.replace(/[^A-Za-z0-9._-]/g, '_')
    || `image-${index + 1}`;
  const subtype = attachment.mediaType.split('/')[1] ?? 'img';
  const fallback = subtype === 'jpeg' ? '.jpg' : `.${subtype}`;
  const filename = base.includes('.') ? base : base + fallback;
  // Sanitized names are ASCII. Reserve space for the per-turn index prefix.
  const limit = 200;
  if (filename.length <= limit) return filename;
  const suffix = path.extname(filename);
  const extension = suffix.length > 1 && suffix.length <= 16 ? suffix : fallback;
  return base.slice(0, limit - extension.length) + extension;
}
