import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

import {
  type ChatRewindMode,
  type ChatRewindOptions,
  type ChatRewindResult,
  type ProviderBackgroundTask,
  type ProviderBackgroundTurnCompletedEvent,
  type ProviderBackgroundTurnStartedEvent,
  type ProviderExecutionEvent,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderRequestedEventScope,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  reportHistoryReplay,
  reportResolvedTurnPrompt,
  type RewindableExecutionSession,
  type SteerableExecutionSession,
} from '@/core/execution';
import { ObsidianWorkspaceToolSession } from '@/core/obsidian/ObsidianWorkspaceToolSession';
import { computeSystemPromptKey } from '@/core/prompt/mainAgent';
import type { ChatMessage } from '@/core/types';
import {
  AcpExecutionEventNormalizer,
  type AcpSessionNotification,
  type AcpUsageUpdate,
  buildAcpUsageInfo,
  extractAcpSessionModeState,
  extractAcpSessionThoughtLevelState,
} from '@/providers/acp';

import { t } from '../../../i18n/i18n';
import {
  compileHistoryContext,
  DEFAULT_HISTORY_REPLAY_BUDGET,
} from '../../../utils/session';
import type { OpencodeCommandCatalog } from '../commands/OpencodeCommandCatalog';
import { OpencodeConversationHistoryService } from '../history/OpencodeConversationHistoryService';
import { resolveOpencodeDatabasePathHint } from '../history/OpencodeHistoryPathResolver';
import { isOpencodeHydrationDiagnosticMessage } from '../history/OpencodeHistoryStore';
import { loadOpencodeTurnStats } from '../history/OpencodeTurnStats';
import { projectOpencodeMetadata } from '../metadata/OpencodeMetadataProjection';
import type { OpencodeWorkerHost } from '../metadata/OpencodeWorkerHost';
import { decodeOpencodeModelId } from '../models';
import {
  isOpencodePlanModeId,
  OPENCODE_PLAN_MODE_ID,
  resolveOpencodeModeForPermissionMode,
} from '../modes';
import { createOpencodeToolStreamAdapter } from '../normalization/opencodeToolNormalization';
import { buildOpencodePrompt } from '../runtime/buildOpencodePrompt';
import { ensureOpencodeModelAvailable } from '../runtime/OpencodeModelAvailability';
import { buildOpencodeRuntimeEnv } from '../runtime/OpencodeRuntimeEnvironment';
import { getOpencodeProviderSettings } from '../settings';
import { getOpencodeState, hasMalformedOpencodeForkSource, hasMalformedOpencodeHistorySources, type OpencodeForkSource } from '../types';
import { getSystemPromptSettings } from './getSystemPromptSettings';
import { rewindOpencodeConversation } from './OpencodeConversationRewind';
import type {
  OpencodeExecutionProfile,
  OpencodeNativeOutput,
  OpencodeNativeSessionInfo,
  OpencodeSessionKernel,
  OpencodeSessionKernelOptions,
} from './OpencodeSessionContract';
import { OpencodeSessionMissingError } from './OpencodeSessionContract';
import { DefaultOpencodeSessionKernel } from './OpencodeSessionKernel';

export type OpencodeAcpSessionKernelFactory = (
  options: OpencodeSessionKernelOptions,
) => OpencodeSessionKernel;

export interface OpencodeExecutionSessionOptions {
  readonly commandCatalog?: Pick<OpencodeCommandCatalog, 'setCommandSnapshot'>;
  readonly createKernel?: OpencodeAcpSessionKernelFactory;
  readonly refreshModelCatalog?: (signal?: AbortSignal) => Promise<boolean>;
}

class AsyncEventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private closed = false;
  private readonly values: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];

  constructor(private readonly onEarlyReturn: () => void) {}

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ done: false, value });
    if (this.closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve) => this.waiters.push(resolve));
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
    } else {
      this.values.push(value);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }
}

class OpencodeExecutionRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  readonly queue: AsyncEventQueue<ProviderExecutionEvent>;
  terminal = false;
  accepted = false;
  acceptingLiveOutput = false;
  contextUsage: AcpUsageUpdate | null = null;
  cancellationRequested = false;
  nativeCompleted = false;
  lastSequence = 0;
  abortCleanup: (() => void) | null = null;

  constructor(
    readonly sessionInstanceId: string,
    private readonly cancelRun: (run: OpencodeExecutionRun) => void,
  ) {
    this.queue = new AsyncEventQueue(() => this.cancel());
    this.events = this.queue;
  }

  cancel(): void {
    if (!this.terminal) this.cancelRun(this);
  }

  scope(sequence = ++this.lastSequence): ProviderRequestedEventScope {
    this.lastSequence = Math.max(this.lastSequence, sequence);
    return {
      executionId: this.executionId,
      kind: 'requested',
      sequence,
      sessionInstanceId: this.sessionInstanceId,
      turnId: this.turnId,
    };
  }

  emit(event: ProviderExecutionEvent): void {
    if (this.terminal) return;
    this.lastSequence = Math.max(this.lastSequence, event.scope.sequence);
    this.queue.push(event);
  }

  accept(nativeUserMessageId?: string): void {
    if (this.accepted || this.terminal) return;
    this.accepted = true;
    this.emit({
      accepted: true,
      ...(nativeUserMessageId ? { nativeUserMessageId } : {}),
      scope: this.scope(),
      type: 'turn_started',
    });
  }

  finish(event: ProviderExecutionEvent): void {
    if (this.terminal) return;
    this.terminal = true;
    this.acceptingLiveOutput = false;
    this.abortCleanup?.();
    this.abortCleanup = null;
    this.queue.push(event);
    this.queue.close();
  }
}

export class OpencodeExecutionSession implements ProviderExecutionSession, SteerableExecutionSession, RewindableExecutionSession {
  readonly providerId = 'opencode' as const;
  readonly sessionInstanceId = randomUUID();

  private readonly createKernel: OpencodeAcpSessionKernelFactory;
  private readonly listeners = new Set<(event: ProviderSessionEvent) => void>();
  private readonly blockedToolCallIds = new Set<string>();
  private readonly backgroundScopes = new Map<string, { id: string; sequence: number; originatingTurnId?: string }>();
  private backgroundTurn: { id: string; sequence: number } | null = null;
  private activeRun: OpencodeExecutionRun | null = null;
  private kernel: OpencodeSessionKernel | null = null;
  private kernelGeneration = 0;
  private kernelConfigurationKey: string | null = null;
  private kernelDisposalPromise: Promise<void> | null = null;
  private readonly obsidianWorkspaceToolSession: ObsidianWorkspaceToolSession;
  private nativeInfo: OpencodeNativeSessionInfo | null = null;
  private nativeVersion: 1 | 2 | undefined;
  private nativeSessionId: string | null;
  private pendingFork: OpencodeForkSource | undefined;
  private forkOpening: Promise<OpencodeNativeSessionInfo> | undefined;
  private rewindOperation: Promise<ChatRewindResult> | undefined;
  private nativeConversationContextEstablished: boolean;
  private databasePath: string | null;
  private readonly seedProviderState: Readonly<Record<string, unknown>>;
  private snapshot: ProviderSessionSnapshot;
  private disposePromise: Promise<void> | null = null;
  private disposed = false;
  private lifecycleGeneration = 0;
  private sessionEventSequence = 0;

  constructor(
    private readonly plugin: OpencodeWorkerHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: OpencodeExecutionSessionOptions = {},
  ) {
    this.obsidianWorkspaceToolSession = new ObsidianWorkspaceToolSession(
      plugin.obsidianWorkspaceToolBridge,
    );
    this.createKernel = options.createKernel
      ?? ((kernelOptions) => new DefaultOpencodeSessionKernel(kernelOptions));
    const providerState = getOpencodeState(config.resumeSeed?.providerState);
    this.nativeSessionId = config.resumeSeed?.providerSessionId ?? providerState.sessionId ?? null;
    this.pendingFork = this.nativeSessionId ? undefined : providerState.forkSource;
    this.seedProviderState = Object.freeze({
      ...providerState,
      ...(hasMalformedOpencodeForkSource(config.resumeSeed?.providerState)
        ? { forkSource: config.resumeSeed?.providerState?.forkSource } : {}),
      ...(hasMalformedOpencodeHistorySources(config.resumeSeed?.providerState)
        ? { historySources: config.resumeSeed?.providerState?.historySources } : {}),
    });
    this.databasePath = providerState.databasePath ?? null;
    this.nativeVersion = providerState.nativeVersion;
    this.nativeConversationContextEstablished = typeof providerState
      .nativeConversationContextEstablished === 'boolean'
      ? providerState.nativeConversationContextEstablished
      : this.nativeSessionId !== null;
    this.snapshot = this.createSnapshot('idle');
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
    if (mode !== 'conversation') return { canRewind: false, error: t('chat.rewind.conversationOnly') };
    const sessionId = this.nativeSessionId;
    const databasePath = this.resolveTrustedDatabasePath();
    if (this.nativeVersion !== 2 || !sessionId || this.pendingFork || !databasePath) {
      return { canRewind: false, error: t('chat.rewind.targetMissing') };
    }
    const generation = this.lifecycleGeneration;
    const isIdle = (): boolean => !this.disposed && !this.disposePromise
      && generation === this.lifecycleGeneration && sessionId === this.nativeSessionId
      && !this.activeRun && !this.backgroundTurn && !this.backgroundScopes.size
      && !(this.kernel?.blocksIdleRelease?.() ?? false);
    if (this.rewindOperation || !isIdle()) return { canRewind: false, error: t('chat.rewind.busy') };

    const operation = (async () => {
      const cliPath = await this.plugin.getResolvedProviderCliPath('opencode') ?? 'opencode';
      const environment = buildOpencodeRuntimeEnv(this.plugin.settings, cliPath, databasePath);
      const result = await rewindOpencodeConversation({
        cliPath, cwd: this.config.vaultWorkingDirectory, environment, databasePath,
        sessionId, userMessageId, confirmed, isIdle, automaticWithdrawal: options?.automaticWithdrawal,
      });
      if (confirmed && result.canRewind) {
        this.nativeConversationContextEstablished = !result.emptied;
        if (this.snapshot.status === 'invalidated') {
          this.snapshot = this.refreshSnapshot('invalidated', this.snapshot.invalidation);
        } else {
          this.snapshot = this.createSnapshot('idle');
        }
        // The next prompt must resume from SQLite after the native commit.
        await this.disposeKernel();
      }
      return result;
    })();
    this.rewindOperation = operation;
    try {
      return await operation;
    } finally {
      this.rewindOperation = undefined;
    }
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed || this.disposePromise) throw new Error('OpenCode execution session is disposed');
    if (this.rewindOperation || this.activeRun || this.backgroundTurn) {
      throw new Error('OpenCode execution session already has an active run');
    }
    const run = new OpencodeExecutionRun(
      this.sessionInstanceId,
      (active) => this.cancelRun(active),
    );
    this.activeRun = run;
    this.blockedToolCallIds.clear();
    const onAbort = () => run.cancel();
    request.signal.addEventListener('abort', onAbort, { once: true });
    run.abortCleanup = () => request.signal.removeEventListener('abort', onAbort);
    if (request.signal.aborted) run.cancel();
    if (!run.terminal) {
      void this.startRun(run, request);
    }
    return run;
  }

  cancel(): void {
    if (this.activeRun && !this.activeRun.terminal) {
      this.activeRun.cancel();
      return;
    }
    if (this.disposed || (!this.backgroundTurn && this.backgroundScopes.size === 0)) return;
    this.lifecycleGeneration += 1;
    this.interruptKernel();
    this.snapshot = this.createInvalidatedSnapshot('cancelled', true, new Error('Cancelled'));
    this.emitSessionSnapshot();
    void this.disposeKernel();
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.disposed ? [] : this.kernel?.getBackgroundTasks?.() ?? [];
  }

  async stopBackgroundTask(id: string): Promise<boolean> {
    const kernel = this.kernel;
    if (this.disposed || !kernel?.stopBackgroundTask) return false;
    try {
      return await kernel.stopBackgroundTask(id) && !this.disposed && this.kernel === kernel;
    } catch (error) {
      if (this.disposed || this.kernel !== kernel) return false;
      throw error;
    }
  }

  blocksIdleRelease(): boolean {
    return !!this.rewindOperation || (this.kernel?.blocksIdleRelease?.() ?? false);
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.snapshot;
  }

  getStatus(): ProviderSessionStatus {
    return this.snapshot.status;
  }

  /** Only native kernels with a steer inbox accept input while a turn is running. */
  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    const run = this.activeRun;
    const kernel = this.kernel;
    const native = this.nativeInfo;
    if (
      !run
      || run.terminal
      || run.cancellationRequested
      || !run.acceptingLiveOutput
      || !kernel?.steer
      || !native
      || request.signal.aborted
    ) return false;
    const prompt = buildPromptBlocks(request, false);
    return kernel.steer({ prompt: prompt.blocks, sessionId: native.sessionId }, prompt.userText);
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    const nativeOperation = this.forkOpening ?? this.rewindOperation;
    this.disposePromise = nativeOperation
      ? nativeOperation.then(() => this.disposeSession(), () => this.disposeSession())
      : this.disposeSession();
    return this.disposePromise;
  }

  private async disposeSession(): Promise<void> {
    this.disposed = true;
    this.lifecycleGeneration += 1;
    const run = this.activeRun;
    if (run && !run.terminal) {
      run.cancellationRequested = true;
      run.acceptingLiveOutput = false;
      run.finish(run.nativeCompleted
        ? {
            reason: 'completed',
            scope: run.scope(),
            type: 'turn_completed',
          }
        : {
        reason: 'session-disposed',
        scope: run.scope(),
        type: 'cancelled',
          });
    }
    this.activeRun = null;
    this.listeners.clear();
    this.snapshot = this.createSnapshot('disposed');
    await this.disposeKernel();
    this.obsidianWorkspaceToolSession.dispose();
  }

  private async startRun(
    run: OpencodeExecutionRun,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    const generation = ++this.lifecycleGeneration;
    let phase: 'connect' | 'open' | 'run' = 'connect';
    let resumeAttempt: string | null = null;
    try {
      const history = request.conversationHistory ?? [];
      if (hasMalformedOpencodeHistorySources(this.seedProviderState)
        || hasMalformedOpencodeForkSource(this.seedProviderState)
        || history.some(isOpencodeHydrationDiagnosticMessage)) {
        throw new Error(t('chat.historyRecoveryUnavailable'));
      }
      if (this.pendingFork && !this.resolveTrustedDatabasePath()) {
        throw new Error('The recorded OpenCode database is unavailable for this fork.');
      }
      if (!this.nativeConversationContextEstablished
        && getOpencodeState(this.seedProviderState).historySources?.length && history.length === 0) {
        // An empty request is safe only when the recorded history is genuinely empty.
        const probe = {
          id: this.sessionInstanceId, providerId: this.providerId, title: '', createdAt: 0, lastActivityAt: 0,
          sessionId: this.nativeSessionId, providerState: { ...this.seedProviderState }, messages: [] as ChatMessage[],
        };
        await new OpencodeConversationHistoryService().hydrateConversationHistory(probe, this.config.vaultWorkingDirectory, {
          environment: buildOpencodeRuntimeEnv(this.plugin.settings, ''),
        });
        if (!this.isRunCurrent(run, generation)) return;
        if (probe.messages.length > 0) throw new Error(t('chat.historyRecoveryUnavailable'));
      }
      const bridgeConnection = this.plugin.obsidianWorkspaceToolBridge
        ? await this.obsidianWorkspaceToolSession.activateForTurn(request.toolPolicy)
        : null;
      const enableObsidianWorkspaceTool = bridgeConnection !== null;
      const initialAvailabilityCheck = this.ensureModelAvailable(request);
      if (initialAvailabilityCheck) await initialAvailabilityCheck;
      const pendingDisposal = this.kernelDisposalPromise;
      if (pendingDisposal) {
        await pendingDisposal;
        if (!this.isRunCurrent(run, generation)) return;
      }
      const providerSettings = getOpencodeProviderSettings(this.plugin.settings);
      const kernelConfigurationKey = buildKernelConfigurationKey(
        request,
        providerSettings,
        enableObsidianWorkspaceTool,
        this.plugin,
        this.config.vaultWorkingDirectory,
      );
      let kernel = this.kernel;
      let native = this.nativeInfo;
      if (
        kernel
        && native
        && this.kernelConfigurationKey !== kernelConfigurationKey
      ) {
        await this.disposeKernel();
        if (!this.isRunCurrent(run, generation)) return;
        kernel = null;
        native = null;
      }
      if (!kernel || !native) {
        const kernelGeneration = ++this.kernelGeneration;
        kernel = this.createKernel({
          config: this.config,
          databasePath: this.resolveDatabasePath(),
          nativeVersion: this.nativeVersion,
          getActiveTurnId: () => this.activeRun?.turnId ?? null,
          openNativeInteraction: () => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            const key = randomUUID();
            const turn = this.openBackgroundScope(key);
            return { turnId: turn.id, close: () => this.closeBackgroundScope(key, 'completed') };
          },
          onBackgroundTasksChanged: () => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            this.emitBackgroundTasksChanged();
          },
          onNativeTaskStarted: (sessionId, originatingTurnId) => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            return this.openBackgroundScope(sessionId, originatingTurnId).id;
          },
          onNativeTaskCompleted: (event) => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            this.emitSessionEvent({ ...event, scope: {
              kind: 'session',
              sequence: ++this.sessionEventSequence,
              sessionInstanceId: this.sessionInstanceId,
            } });
            this.closeBackgroundScope(event.subagentId, event.status === 'completed' ? 'completed' : 'provider-ended');
          },
          onNativeSubagentProgress: progress => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            this.emitSessionEvent({
              type: 'subagent_progress',
              progress,
              scope: {
                kind: 'session',
                sequence: ++this.sessionEventSequence,
                sessionInstanceId: this.sessionInstanceId,
              },
            });
          },
          onNativeTurn: (status, error, requested) => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            if (status === 'started' && !requested) {
              this.snapshot = this.createSnapshot('executing');
              this.emitSessionSnapshot();
              this.backgroundTurn = { id: randomUUID(), sequence: 0 };
              this.emitBackground({ type: 'background_turn_started', providerSessionId: this.nativeSessionId ?? undefined });
            } else if (status === 'completed' && !requested && this.backgroundTurn) {
              if (error) this.emitBackground({ type: 'notice', level: 'warning', message: error });
              this.emitBackground({ type: 'background_turn_completed', reason: 'completed', providerSessionId: this.nativeSessionId ?? undefined });
              this.backgroundTurn = null;
              this.snapshot = this.createSnapshot(this.backgroundScopes.size ? 'executing' : 'idle');
              this.emitSessionSnapshot();
            }
          },
          onNativeOutput: (event: OpencodeNativeOutput, childSessionId) => {
            if (kernelGeneration !== this.kernelGeneration || this.disposed) return;
            const active = this.activeRun;
            const child = childSessionId
              ? this.backgroundScopes.get(childSessionId)
              : undefined;
            if (child && (active?.turnId !== child.originatingTurnId || !active?.acceptingLiveOutput || active.terminal)) {
              this.emitBackground(event, child);
            } else if (this.backgroundTurn) {
              this.emitBackground(event);
            } else if (active?.acceptingLiveOutput && !active.terminal) {
              this.markNativeConversationContextEstablished(active);
              active.accept();
              active.emit({ ...event, scope: active.scope() });
            }
          },
          onClosed: (error) => {
            this.handleKernelClosed(kernelGeneration, error);
          },
          onNotification: (notification) => {
            const active = this.activeRun;
            if (
              active
              && kernelGeneration === this.kernelGeneration
            ) {
              void this.handleNotification(
                this.lifecycleGeneration,
                active,
                notification,
              );
            }
          },
          onPermissionDenied: toolCallId => this.blockedToolCallIds.add(toolCallId),
          plugin: this.plugin,
          sessionInstanceId: this.sessionInstanceId,
        });
        this.kernel = kernel;
        const profile = resolveProfile(request, providerSettings);
        const selectedModeId = request.configuration.permissionMode === 'plan'
          ? OPENCODE_PLAN_MODE_ID
          : [providerSettings.selectedMode, request.configuration.mode].find(id => id && !isOpencodePlanModeId(id));
        await kernel.connect({
          ...(profile === 'managed' && selectedModeId ? { selectedModeId } : {}),
          selectedRawModelId: this.resolveSelectedRawModelId(request.configuration.model) ?? undefined,
          profile,
          systemInstructions: request.configuration.systemInstructions,
          ...(bridgeConnection ? { obsidianWorkspaceToolBridgeConnection: bridgeConnection } : {}),
        });
        if (this.kernel === kernel) {
          this.kernelConfigurationKey = kernelConfigurationKey;
        }
        if (!this.isRunCurrent(run, generation)) return;
        phase = 'open';
        resumeAttempt = this.nativeSessionId;
        if (this.pendingFork) {
          native = await this.openPendingFork(kernel, this.pendingFork, run);
        } else {
          native = await kernel.openSession(resumeAttempt ?? undefined);
          this.captureNativeSessionOwnership(native, run);
        }
        if (!this.isRunCurrent(run, generation)) return;
        phase = 'run';
        this.nativeInfo = native;
        await projectOpencodeMetadata(this.plugin, native);
      } else {
        this.snapshot = this.createSnapshot('executing');
        phase = 'run';
      }
      await this.ensureModelAvailable(request);
      await this.applyConfiguration(kernel, native, request);
      await this.ensureModelAvailable(request);
      if (!this.isRunCurrent(run, generation)) return;

      this.getRunNormalizer(run).reset();
      run.acceptingLiveOutput = true;
      const prompt = buildPromptBlocks(
        request,
        !this.nativeConversationContextEstablished,
      );
      reportResolvedTurnPrompt(request, getPromptCharacters(prompt.blocks));
      const promptStartedAt = Date.now();
      const response = await kernel.prompt({
        prompt: prompt.blocks,
        sessionId: native.sessionId,
      }, prompt.userText, request.context?.userInstruction && request.toolPolicy.kind === 'read-only'
        ? { instruction: request.context.userInstruction, signal: request.signal }
        : undefined);
      this.markNativeConversationContextEstablished(run);
      if (!this.isRunCurrent(run, generation)) return;
      run.nativeCompleted = response.stopReason !== 'cancelled';
      run.accept(response.userMessageId ?? undefined);
      if (response.usage) {
        const usage = buildAcpUsageInfo({
          contextWindow: run.contextUsage,
          model: this.resolveSelectedRawModelId(request.configuration.model) ?? undefined,
          promptUsage: response.usage,
        });
        if (usage) run.emit({ type: 'usage_updated', scope: run.scope(), usage });
      }
      const turnStats = response.stopReason !== 'cancelled' && native.databasePath
        ? await loadOpencodeTurnStats(native.sessionId, {
          databasePath: native.databasePath,
          ...(native.nativeVersion ? { nativeVersion: native.nativeVersion } : {}),
        }, { userMessageId: response.userMessageId, startedAt: promptStartedAt }).catch(() => undefined)
        : undefined;
      if (!this.isRunCurrent(run, generation)) return;
      this.snapshot = this.createSnapshot(this.backgroundTurn || this.backgroundScopes.size ? 'executing' : 'idle');
      run.emit({
        scope: run.scope(),
        snapshot: this.snapshot,
        type: 'session_state_changed',
      });
      run.finish({
        reason: 'completed',
        scope: run.scope(),
        type: 'turn_completed',
        ...(response.nativeAssistantId ? { nativeAssistantId: response.nativeAssistantId } : {}),
        ...(turnStats ? { turnStats } : {}),
      });
      this.activeRun = null;
    } catch (error) {
      if (!this.isRunCurrent(run, generation)) return;
      const missing = phase === 'open'
        && resumeAttempt !== null
        && error instanceof OpencodeSessionMissingError
        && error.sessionId === resumeAttempt;
      this.snapshot = this.createInvalidatedSnapshot(
        missing ? 'provider-session-missing' : 'provider-error',
        true,
        error,
      );
      this.emitRunSnapshot(run);
      run.finish({
        category: missing ? 'provider-session-missing' : 'provider',
        message: formatError(error),
        ...(missing && resumeAttempt
          ? { missingProviderSessionId: resumeAttempt }
          : {}),
        recoverable: true,
        scope: run.scope(),
        type: 'execution_error',
      });
      this.activeRun = null;
      await this.disposeKernel();
    } finally {
      this.obsidianWorkspaceToolSession.deactivateTurn();
    }
  }

  private ensureModelAvailable(request: ProviderExecutionRequest): void | Promise<void> {
    return ensureOpencodeModelAvailable(
      () => this.plugin.settings,
      request.configuration.model,
      this.options.refreshModelCatalog
        ? () => this.options.refreshModelCatalog!(request.signal)
        : undefined,
    );
  }

  private async handleNotification(
    generation: number,
    run: OpencodeExecutionRun,
    notification: AcpSessionNotification,
  ): Promise<void> {
    if (
      !this.isRunCurrent(run, generation)
      || notification.sessionId !== this.nativeSessionId
    ) {
      return;
    }
    const acceptingLiveOutput = run.acceptingLiveOutput;
    const normalizer = this.getRunNormalizer(run);
    let result;
    try {
      result = normalizer.normalize(notification.update);
    } catch {
      return;
    }
    if (result.metadata?.type === 'commands') {
      const commands = result.metadata.commands.map((command) => ({
        ...command,
      }));
      this.options.commandCatalog?.setCommandSnapshot(commands);
    }
    if (
      result.metadata?.type === 'config_options'
      || result.metadata?.type === 'current_mode'
    ) {
      if (
        result.metadata.type === 'config_options'
        && this.nativeInfo
      ) {
        this.nativeInfo = {
          ...this.nativeInfo,
          configOptions: result.metadata.configOptions,
        };
      }
      await projectOpencodeMetadata(this.plugin, {
        ...(result.metadata.type === 'config_options'
          ? { configOptions: result.metadata.configOptions }
          : {}),
        ...(result.metadata.type === 'current_mode'
          ? { currentModeId: result.metadata.currentModeId }
          : {}),
      });
    }
    if (result.metadata?.type === 'current_mode') {
      if (isOpencodePlanModeId(result.metadata.currentModeId)) this.emitSessionMode('plan');
    }
    if (
      acceptingLiveOutput
      && result.events.length > 0
      && this.isRunCurrent(run, generation)
    ) {
      this.markNativeConversationContextEstablished(run);
      run.accept();
      for (const event of result.events) {
        run.emit({
          ...event,
          scope: run.scope(),
        });
      }
    }
  }

  private readonly runNormalizers = new WeakMap<
    OpencodeExecutionRun,
    AcpExecutionEventNormalizer
  >();

  private getRunNormalizer(
    run: OpencodeExecutionRun,
  ): AcpExecutionEventNormalizer {
    let normalizer = this.runNormalizers.get(run);
    if (!normalizer) {
      normalizer = new AcpExecutionEventNormalizer({
        mapUsage: (usage) => {
          if (run.acceptingLiveOutput) run.contextUsage = usage;
          return buildAcpUsageInfo({
            contextWindow: usage,
            model: this.resolveSelectedRawModelId(undefined) ?? undefined,
          });
        },
        isToolBlocked: toolCallId => this.blockedToolCallIds.has(toolCallId),
        scope: {
          executionId: run.executionId,
          kind: 'requested',
          sessionInstanceId: this.sessionInstanceId,
          turnId: run.turnId,
        },
        toolStreamAdapter: createOpencodeToolStreamAdapter(),
      });
      this.runNormalizers.set(run, normalizer);
    }
    return normalizer;
  }

  private async applyConfiguration(
    kernel: OpencodeSessionKernel,
    native: OpencodeNativeSessionInfo,
    request: ProviderExecutionRequest,
  ): Promise<void> {
    const selectedModel = this.resolveSelectedRawModelId(
      request.configuration.model,
    );
    let configOptions = native.configOptions ?? [];
    if (selectedModel) {
      const response = await kernel.setConfigOption({
        configId: 'model',
        sessionId: native.sessionId,
        type: 'select',
        value: selectedModel,
      });
      configOptions = response.configOptions ?? configOptions;
      if (response.configOptions && this.nativeInfo === native) {
        this.nativeInfo = {
          ...native,
          configOptions: response.configOptions,
        };
      }
      await projectOpencodeMetadata(this.plugin, {
        configOptions,
        selectedRawModelId: selectedModel,
      });
    }

    const thoughtState = extractAcpSessionThoughtLevelState({ configOptions });
    if (
      request.configuration.reasoning
      && thoughtState.configId
      && thoughtState.availableLevels.some(
        ({ id }) => id === request.configuration.reasoning,
      )
    ) {
      await kernel.setConfigOption({
        configId: thoughtState.configId,
        sessionId: native.sessionId,
        type: 'select',
        value: request.configuration.reasoning,
      });
    }

    const profile = resolveProfile(request, getOpencodeProviderSettings(this.plugin.settings));
    kernel.setAutoApprove?.(request.configuration.permissionMode === 'yolo' && profile === 'managed');
    const mode = profile === 'passive'
      ? 'claudian-execution-passive'
      : profile === 'readonly'
        ? 'claudian-execution-readonly'
        : resolveSelectedNativeMode(
          request,
          native,
          getOpencodeProviderSettings(this.plugin.settings),
        )
          ?? resolveOpencodeModeForPermissionMode(
            request.configuration.permissionMode,
            extractAcpSessionModeState({
              configOptions,
              modes: native.modes,
            }).availableModes,
          );
    if (mode) {
      await kernel.setConfigOption({
        configId: 'mode',
        sessionId: native.sessionId,
        type: 'select',
        value: mode,
      });
    }
  }

  private resolveSelectedRawModelId(explicit?: string): string | null {
    const selection = explicit
      ?? (typeof this.plugin.settings.model === 'string'
        ? this.plugin.settings.model
        : '');
    return decodeOpencodeModelId(selection) ?? (selection || null);
  }

  private cancelRun(run: OpencodeExecutionRun): void {
    if (!this.isRunCurrent(run, this.lifecycleGeneration) || run.nativeCompleted) return;
    run.cancellationRequested = true;
    run.acceptingLiveOutput = false;
    const admittedPromptId = this.nativeVersion === 2 ? this.kernel?.unannouncedPromptId : undefined;
    if (admittedPromptId) this.nativeConversationContextEstablished = true;
    const generation = ++this.lifecycleGeneration;
    this.interruptKernel();
    this.snapshot = this.createInvalidatedSnapshot(
      'cancelled',
      true,
      new Error('Cancelled'),
    );
    this.emitRunSnapshot(run);
    void this.disposeKernel().finally(() => {
      if (this.disposed || generation !== this.lifecycleGeneration) return;
      if (admittedPromptId) {
        run.accept(admittedPromptId);
        run.emit({ type: 'user_message_started', nativeUserMessageId: admittedPromptId, scope: run.scope() });
      }
      run.finish({
        reason: 'cancelled',
        scope: run.scope(),
        type: 'cancelled',
      });
      this.activeRun = null;
    });
  }

  private interruptKernel(): void {
    if (this.nativeSessionId) {
      try {
        this.kernel?.cancel(this.nativeSessionId);
      } catch {
        // Disposal below remains authoritative when native cancellation fails.
      }
    }
  }

  private handleKernelClosed(
    kernelGeneration: number,
    error: Error,
  ): void {
    if (kernelGeneration !== this.kernelGeneration) return;
    const run = this.activeRun;
    if (!run || run.terminal || this.disposed) {
      if (!this.disposed) {
        this.snapshot = this.createInvalidatedSnapshot(
          'process-exited',
          true,
          error,
        );
        this.emitSessionSnapshot();
        this.emitSessionError(error);
      }
      this.nativeInfo = null;
      void this.disposeKernel();
      return;
    }
    this.lifecycleGeneration += 1;
    this.snapshot = this.createInvalidatedSnapshot(
      'process-exited',
      true,
      error,
    );
    this.emitRunSnapshot(run);
    run.finish({
      category: 'process-exited',
      message: formatError(error),
      recoverable: true,
      scope: run.scope(),
      type: 'execution_error',
    });
    this.activeRun = null;
    this.nativeInfo = null;
    void this.disposeKernel();
  }

  private async openPendingFork(
    kernel: OpencodeSessionKernel,
    source: OpencodeForkSource,
    run: OpencodeExecutionRun,
  ): Promise<OpencodeNativeSessionInfo> {
    if (!kernel.openFork) throw new Error('Deferred forks require OpenCode v2.');
    const opening = kernel.openFork(source).then(native => {
      this.pendingFork = undefined;
      this.nativeConversationContextEstablished = true;
      this.captureNativeSessionOwnership(native, run);
      return native;
    });
    this.forkOpening = opening;
    try {
      return await opening;
    } finally {
      this.forkOpening = undefined;
    }
  }

  private captureNativeSessionOwnership(
    native: OpencodeNativeSessionInfo,
    run: OpencodeExecutionRun,
  ): void {
    if (this.disposed) return;
    this.nativeSessionId = native.sessionId;
    this.databasePath = native.databasePath;
    this.nativeVersion = native.nativeVersion ?? this.nativeVersion;
    this.publishNativeOwnershipSnapshot(run);
  }

  private markNativeConversationContextEstablished(
    run: OpencodeExecutionRun,
  ): void {
    if (this.disposed || this.nativeConversationContextEstablished) return;
    this.nativeConversationContextEstablished = true;
    this.publishNativeOwnershipSnapshot(run);
  }

  private publishNativeOwnershipSnapshot(run: OpencodeExecutionRun): void {
    const currentSnapshot = this.snapshot;
    const isCurrentExecution = (
      this.activeRun === run
      && !run.terminal
      && !run.cancellationRequested
      && !this.disposed
      && !this.disposePromise
      && currentSnapshot.status !== 'invalidated'
      && currentSnapshot.status !== 'disposed'
    );
    this.snapshot = this.refreshSnapshot(
      isCurrentExecution ? 'executing' : currentSnapshot.status,
      currentSnapshot.invalidation,
    );
    if (isCurrentExecution) {
      this.emitRunSnapshot(run);
    } else {
      this.emitSessionSnapshot();
    }
  }

  private resolveDatabasePath(): string | undefined {
    if (
      this.config.nativePersistence === 'disabled-if-supported'
      || (
        this.config.nativePersistence === 'provider-default'
        && this.config.lifecycle === 'ephemeral'
      )
    ) {
      return ':memory:';
    }
    return this.databasePath ?? undefined;
  }

  private resolveTrustedDatabasePath(): string | null {
    const databasePath = this.resolveDatabasePath();
    if (!databasePath || databasePath === ':memory:' || !existsSync(databasePath)) return null;
    const environment = buildOpencodeRuntimeEnv(this.plugin.settings, '');
    return resolveOpencodeDatabasePathHint(databasePath, { environment });
  }

  private isRunCurrent(
    run: OpencodeExecutionRun,
    generation: number,
  ): boolean {
    return (
      !this.disposed
      && !this.disposePromise
      && this.activeRun === run
      && !run.terminal
      && generation === this.lifecycleGeneration
    );
  }

  private async disposeKernel(): Promise<void> {
    if (this.kernelDisposalPromise) return this.kernelDisposalPromise;
    for (const turn of this.backgroundScopes.values()) {
      this.emitBackground({ type: 'background_turn_completed', reason: 'provider-ended' }, turn);
    }
    this.backgroundScopes.clear();
    if (this.backgroundTurn) {
      this.emitBackground({ type: 'background_turn_completed', reason: 'provider-ended' });
      this.backgroundTurn = null;
    }
    const kernel = this.kernel;
    const hadTasks = this.getBackgroundTasks().length > 0;
    this.kernel = null;
    this.nativeInfo = null;
    this.kernelConfigurationKey = null;
    this.kernelGeneration += 1;
    if (hadTasks) this.emitBackgroundTasksChanged();
    if (!kernel) return;

    const opening = this.forkOpening;
    const pending = (async () => {
      try {
        // Let the native reply publish any child ID before closing its transport.
        if (opening) await opening.catch(() => undefined);
        await kernel.dispose();
      } catch {
        // Kernel disposal already owns best-effort cleanup for every resource.
      }
    })();
    this.kernelDisposalPromise = pending;
    void pending.then(() => {
      if (this.kernelDisposalPromise === pending) {
        this.kernelDisposalPromise = null;
      }
    });
    await pending;
  }

  private emitSessionMode(mode: string): void {
    const event: ProviderSessionEvent = {
      mode,
      scope: {
        kind: 'session',
        sequence: ++this.sessionEventSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
      snapshot: this.snapshot,
      type: 'mode_changed',
    };
    this.emitSessionEvent(event);
  }

  private emitRunSnapshot(run: OpencodeExecutionRun): void {
    run.emit({
      scope: run.scope(),
      snapshot: this.snapshot,
      type: 'session_state_changed',
    });
  }

  private emitSessionSnapshot(): void {
    this.emitSessionEvent({
      scope: {
        kind: 'session',
        sequence: ++this.sessionEventSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
      snapshot: this.snapshot,
      type: 'session_state_changed',
    });
  }

  private emitBackgroundTasksChanged(): void {
    this.emitSessionEvent({
      scope: {
        kind: 'session',
        sequence: ++this.sessionEventSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
      type: 'background_tasks_changed',
    });
  }

  private emitSessionError(error: Error): void {
    const event: ProviderSessionEvent = {
      category: 'process-exited',
      message: error.message,
      recoverable: true,
      scope: {
        kind: 'session',
        sequence: ++this.sessionEventSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
      type: 'session_error',
    };
    this.emitSessionEvent(event);
  }

  private openBackgroundScope(
    key: string,
    originatingTurnId?: string,
  ): { id: string; sequence: number; originatingTurnId?: string } {
    const turn = { id: randomUUID(), sequence: 0, originatingTurnId };
    this.backgroundScopes.set(key, turn);
    this.snapshot = this.createSnapshot('executing');
    this.emitSessionSnapshot();
    this.emitBackground({ type: 'background_turn_started', providerSessionId: this.nativeSessionId ?? undefined }, turn);
    return turn;
  }

  private closeBackgroundScope(key: string, reason: 'completed' | 'provider-ended'): void {
    const turn = this.backgroundScopes.get(key);
    if (!turn) return;
    this.emitBackground({ type: 'background_turn_completed', reason }, turn);
    this.backgroundScopes.delete(key);
    if (!this.activeRun && !this.backgroundTurn && this.backgroundScopes.size === 0) {
      this.snapshot = this.createSnapshot('idle');
      this.emitSessionSnapshot();
    }
  }

  private emitBackground(
    event: Omit<ProviderBackgroundTurnStartedEvent, 'scope'>
      | Omit<ProviderBackgroundTurnCompletedEvent, 'scope'>
      | OpencodeNativeOutput,
    turn = this.backgroundTurn,
  ): void {
    if (!turn) return;
    const scoped: ProviderSessionEvent = {
      ...event,
      scope: {
        kind: 'background',
        sessionInstanceId: this.sessionInstanceId,
        turnId: turn.id,
        sequence: ++turn.sequence,
      },
    };
    this.emitSessionEvent(scoped);
  }

  private emitSessionEvent(event: ProviderSessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Session lifecycle must not depend on feature listener behavior.
      }
    }
  }

  private createSnapshot(
    status: Exclude<ProviderSessionStatus, 'invalidated'>,
  ): ProviderSessionSnapshot {
    return this.refreshSnapshot(status);
  }

  private createInvalidatedSnapshot(
    reason: 'cancelled' | 'process-exited' | 'provider-error' | 'provider-session-missing',
    recoverable: boolean,
    error: unknown,
  ): ProviderSessionSnapshot {
    const message = formatError(error);
    return this.refreshSnapshot('invalidated', {
      message,
      reason,
      recoverable,
    });
  }

  private refreshSnapshot(
    status: ProviderSessionStatus,
    invalidation?: ProviderSessionSnapshot['invalidation'],
  ): ProviderSessionSnapshot {
    const previousRevision = this.snapshot?.revision ?? -1;
    const providerState: Record<string, unknown> = {
      ...this.seedProviderState,
      ...(this.nativeVersion ? { nativeVersion: this.nativeVersion } : {}),
      ...(this.databasePath ? { databasePath: this.databasePath } : {}),
      ...(this.nativeSessionId ? { sessionId: this.nativeSessionId } : {}),
      ...(
        this.nativeSessionId
        || typeof this.seedProviderState.nativeConversationContextEstablished
          === 'boolean'
          ? {
              nativeConversationContextEstablished:
                this.nativeConversationContextEstablished,
            }
          : {}
      ),
    };
    const spentFork = !!this.nativeSessionId && this.seedProviderState.forkSource !== undefined && !this.pendingFork;
    if (spentFork) delete providerState.forkSource;
    const base = {
      ...(this.nativeSessionId ? { providerSessionId: this.nativeSessionId } : {}),
      ...(spentFork ? { providerStateDeletes: Object.freeze(['forkSource']) } : {}),
      ...(Object.keys(providerState).length > 0
        ? { providerState: Object.freeze(providerState) }
        : {}),
      providerId: this.providerId,
      revision: previousRevision + 1,
    } as const;
    if (status === 'invalidated') {
      if (!invalidation) {
        throw new Error('Invalidated OpenCode snapshots require a reason.');
      }
      return Object.freeze({
        ...base,
        invalidation: Object.freeze({ ...invalidation }),
        status,
      });
    }
    return Object.freeze({ ...base, status });
  }
}

function resolveSelectedNativeMode(
  request: ProviderExecutionRequest,
  native: OpencodeNativeSessionInfo,
  settings: ReturnType<typeof getOpencodeProviderSettings>,
): string | null {
  const availableModes = extractAcpSessionModeState({
    configOptions: native.configOptions,
    modes: native.modes,
  }).availableModes;
  const planRequested = request.configuration.permissionMode === 'plan';
  const preferred = settings.selectedMode;
  if (
    availableModes.some(mode => mode.id === preferred)
    && isOpencodePlanModeId(preferred) === planRequested
  ) return preferred;
  const requested = request.configuration.mode;
  if (
    requested
    && availableModes.some(mode => mode.id === requested)
    && isOpencodePlanModeId(requested) === planRequested
  ) return requested;
  return availableModes.find(mode => isOpencodePlanModeId(mode.id) === planRequested)?.id ?? null;
}

function resolveProfile(
  request: ProviderExecutionRequest,
  settings: ReturnType<typeof getOpencodeProviderSettings>,
): OpencodeExecutionProfile {
  if (
    request.toolPolicy.kind === 'passive'
    || request.toolPolicy.kind === 'allow-list'
  ) return 'passive';
  if (request.toolPolicy.kind === 'read-only') {
    if (
      request.configuration.permissionMode === 'plan'
      && settings.availableModes.some(mode => isOpencodePlanModeId(mode.id))
    ) return 'managed';
    return 'readonly';
  }
  return 'managed';
}

function buildKernelConfigurationKey(
  request: ProviderExecutionRequest,
  settings: ReturnType<typeof getOpencodeProviderSettings>,
  enableObsidianWorkspaceTool: boolean,
  plugin: OpencodeWorkerHost,
  vaultWorkingDirectory: string,
): string {
  const instructions = request.configuration.systemInstructions;
  return JSON.stringify([
    resolveProfile(request, settings),
    instructions.kind === 'explicit' && instructions.purpose === 'inline-edit' && settings.inlineWebGet,
    enableObsidianWorkspaceTool,
    instructions.kind,
    instructions.kind === 'explicit'
      ? instructions.instructions
      : instructions.kind === 'provider-default'
        ? computeSystemPromptKey(getSystemPromptSettings(plugin, vaultWorkingDirectory), {
          capabilities: { obsidianVaultTool: enableObsidianWorkspaceTool },
        })
        : null,
  ]);
}

function buildPromptBlocks(
  request: ProviderExecutionRequest,
  bootstrapHistory: boolean,
) {
  const text = request.input
    .filter((block): block is Extract<typeof block, { type: 'text' }> => (
      block.type === 'text'
    ))
    .map(({ text: value }) => value)
    .join('\n');
  const images = request.input
    .filter((block): block is Extract<typeof block, { type: 'image' }> => (
      block.type === 'image'
    ))
    .map(({ image }) => image);
  const conversationHistory = bootstrapHistory
    ? [...(request.conversationHistory ?? [])] as ChatMessage[]
    : [];
  const compiledHistory = conversationHistory.length > 0
    ? compileHistoryContext(conversationHistory, DEFAULT_HISTORY_REPLAY_BUDGET)
    : null;
  if (compiledHistory) {
    reportHistoryReplay(request, compiledHistory.stats);
  }
  const currentNote = request.context?.currentNote;
  return buildOpencodePrompt({
    browserSelection: request.context?.browserSelection,
    canvasSelection: request.context?.canvasSelection,
    currentNoteContent: currentNote?.content,
    currentNotePath: currentNote?.path,
    editorSelection: request.context?.editorSelection,
    contextFiles: request.context?.contextFiles ? [...request.context.contextFiles] : undefined,
    externalContextPaths: request.context?.externalContextPaths ? [...request.context.externalContextPaths] : undefined,
    images,
    text,
  }, conversationHistory, compiledHistory?.text);
}

function getPromptCharacters(
  prompt: ReturnType<typeof buildPromptBlocks>['blocks'],
): number {
  return prompt.reduce(
    (total, block) => total + (block.type === 'text' ? block.text.length : 0),
    0,
  );
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
