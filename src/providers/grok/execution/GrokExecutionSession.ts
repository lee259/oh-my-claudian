import { randomUUID } from 'node:crypto';

import type {
  ChatRewindMode,
  ChatRewindOptions,
  ChatRewindPreview,
  ChatRewindResult,
  ModeConfigurableExecutionSession,
  ProviderBackgroundTask,
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderExecutionSession,
  ProviderRequestedEventScope,
  ProviderSessionConfig,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
  ProviderSessionStatus,
  RewindableExecutionSession,
  SteerableExecutionSession,
} from '../../../core/execution';
import {
  reportHistoryReplay,
  reportResolvedTurnPrompt,
} from '../../../core/execution';
import { getProviderAdditionalArguments } from '../../../core/providers/ProviderAdditionalArguments';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import type { ChatMessage } from '../../../core/types';
import { appendBrowserContext } from '../../../utils/browser';
import { appendCanvasContext } from '../../../utils/canvas';
import { appendContextFiles, appendCurrentNote } from '../../../utils/context';
import { appendEditorContext } from '../../../utils/editor';
import {
  buildPromptWithHistoryContext,
  compileHistoryContext,
  DEFAULT_HISTORY_REPLAY_BUDGET,
} from '../../../utils/session';
import {
  type AcpContentBlock,
  AcpExecutionEventNormalizer,
  AcpInteractionController,
  type AcpPromptResponse,
  type AcpSessionConfigOption,
  type AcpSessionModelState,
  type AcpSessionNotification,
  AcpToolStreamAdapter,
  type AcpUsage,
  type AcpUsageUpdate,
  buildAcpUsageInfo,
  isKnownACPSessionUpdate,
  mapAcpApprovalDecision,
} from '../../acp';
import type { GrokCommandCatalog } from '../commands/GrokCommandCatalog';
import { computeGrokEnvironmentHash } from '../env/GrokSettingsReconciler';
import { readGrokAgentHostMetadata } from '../history/GrokAgentHostStore';
import {
  resolveGrokSessionCwd,
  resolveGrokSessionDirectory,
} from '../history/GrokHistoryPathResolver';
import {
  grokReplyId, loadGrokLiveTranscript, readGrokWakeReminder, resolveGrokLiveMessageId,
  resolveGrokReplayPromptIndex, resolveGrokUnansweredReplayPromptIndex,
} from '../history/GrokHistoryStore';
import { getGrokReplayErrorCode, loadGrokReplay } from '../history/GrokReplayReader';
import {
  decodeGrokModelId,
  findGrokModel,
  getGrokAvailableReasoningEfforts,
  type GrokDiscoveredModel,
  normalizeGrokDiscoveredModels,
} from '../models';
import { getGrokStopHookFeedback } from '../normalization/grokStopHook';
import {
  normalizeGrokToolCall,
  normalizeGrokToolName,
  normalizeGrokToolUseResult,
  resolveGrokRawToolName,
} from '../normalization/grokToolNormalization';
import { parseGrokPromptUsage, parseGrokUsage } from '../normalization/grokUsage';
import { shouldAutoApproveGrokPermission } from '../permissionModes';
import { waitForGrokCancelDelivery } from '../runtime/GrokCancelDelivery';
import type { GrokCliBuild, GrokCliBuildDetector } from '../runtime/GrokCliBuild';
import type { GrokModelCatalogCoordinator } from '../runtime/GrokModelCatalogCoordinator';
import { buildGrokRuntimeEnv } from '../runtime/GrokRuntimeEnvironment';
import { GrokSessionNotificationMirrorDeduplicator } from '../runtime/GrokSessionNotificationMirrorDeduplicator';
import { getGrokProviderSettings } from '../settings';
import { parseGrokProviderState } from '../types';
import { GrokBackgroundTasks } from './GrokBackgroundTasks';
import type {
  GrokExecutionNativeConnection,
  GrokExecutionNativeFactory,
} from './GrokExecutionBackend';
import { GrokExecutionInteractionRouter } from './GrokExecutionInteractionRouter';
import type { GrokSessionLeases } from './GrokSessionLeases';
import {
  normalizeGrokModelUpdateMetadata,
  normalizeGrokSessionModelMetadata,
  normalizeGrokSetModelMetadata,
} from './GrokSessionModelMetadata';
import { GrokWakeTurn } from './GrokWakeTurn';

interface GrokExecutionSessionOptions {
  readonly cliBuild?: Pick<GrokCliBuildDetector, 'detect'>;
  readonly sessionLeases?: GrokSessionLeases;
  readonly commandCatalog?: Pick<GrokCommandCatalog, 'setCommandSnapshot'>;
  readonly modelCatalogCoordinator?: Pick<GrokModelCatalogCoordinator, 'mergeLiveModels'>;
  readonly nativeFactory: GrokExecutionNativeFactory;
  readonly resolvePromptIndex?: (
    sessionDirectory: string,
    providerSessionId: string,
    assistantMessageId: string,
  ) => Promise<number | null>;
}

class ExecutionEventQueue implements AsyncIterable<ProviderExecutionEvent> {
  private closed = false;
  private readonly items: ProviderExecutionEvent[] = [];
  private readonly waiters: Array<(result: IteratorResult<ProviderExecutionEvent>) => void> = [];

  constructor(private readonly onReturn: () => void) {}

  push(event: ProviderExecutionEvent): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else this.items.push(event);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.({ done: true, value: undefined });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<ProviderExecutionEvent> {
    return {
      next: async () => {
        const item = this.items.shift();
        if (item) return { done: false, value: item };
        if (this.closed) return { done: true, value: undefined };
        return new Promise(resolve => this.waiters.push(resolve));
      },
      return: async () => {
        this.onReturn();
        this.close();
        return { done: true, value: undefined };
      },
    };
  }
}

class GrokExecutionRunState implements ProviderExecutionRun {
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  private readonly queue: ExecutionEventQueue;
  private terminal = false;
  private settle!: () => void;
  readonly settled = new Promise<void>(resolve => { this.settle = resolve; });

  constructor(
    readonly executionId: string,
    readonly turnId: string,
    private readonly cancelCallback: () => void,
  ) {
    this.queue = new ExecutionEventQueue(cancelCallback);
    this.events = this.queue;
  }

  cancel(): void {
    this.cancelCallback();
  }

  emit(event: ProviderExecutionEvent): void {
    if (!this.terminal) this.queue.push(event);
  }

  finish(event: ProviderExecutionEvent): void {
    if (this.terminal) return;
    this.terminal = true;
    this.queue.push(event);
    this.queue.close();
    this.settle();
  }

  get isTerminal(): boolean {
    return this.terminal;
  }
}

interface PendingInterjection {
  accepted: boolean;
  applied: boolean;
  readonly text: string;
}

interface ActiveExecution {
  acceptingLiveOutput: boolean;
  readonly abortController: AbortController;
  accepted: boolean;
  readonly cancellationGeneration: number;
  readonly normalizer: AcpExecutionEventNormalizer;
  readonly request: ProviderExecutionRequest;
  readonly run: GrokExecutionRunState;
  unifiedPromptId?: string;
  unifiedPromptCancelled?: boolean;
  unifiedPromptSettlement?: Promise<void>;
  unifiedLatestSteerId?: string;
  sequence: number;
  contextUsage: AcpUsageUpdate | null;
  promptUsage: AcpUsage | null;
  promptResponse?: AcpPromptResponse;
  readonly interjections: Map<string, PendingInterjection>;
  observedTurnCompletions: number;
  requiredTurnCompletions: number;
}

interface GrokNativeOwner {
  readonly backgroundTasks: GrokBackgroundTasks;
  readonly build: GrokCliBuild | null;
  closed: boolean;
  closeUnsubscribe: () => void;
  readonly generation: number;
  initialized: boolean;
  loadedSessionConfigurationKey: string | null;
  loadedSessionId: string | null;
  interjectionUnsubscribe: () => void;
  modeUnsubscribe: () => void;
  readonly modelContextKey: string;
  modelsUnsubscribe: () => void;
  readonly native: GrokExecutionNativeConnection;
  notificationUnsubscribe: () => void;
  shutdownFlight: Promise<void> | null;
}

export class GrokExecutionSession
implements
ProviderExecutionSession,
SteerableExecutionSession,
ModeConfigurableExecutionSession,
RewindableExecutionSession {
  readonly providerId = 'grok' as const;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  private withdrawablePromptId?: string;
  private wake: GrokWakeTurn | null = null;
  private wakeAllowed = false;
  private cancellationFlight: Promise<void> | null = null;
  private cancellationGeneration = 0;
  private disposalFlight: Promise<void> | null = null;
  private controlOperations = 0;
  private readonly unregisterLease: () => void;
  private disposed = false;
  private forkCreationFlight: Promise<string> | null = null;
  private nativeGeneration = 0;
  private nativeOwner: GrokNativeOwner | null = null;
  private nativeStartupFlight: Promise<GrokExecutionNativeConnection> | null = null;
  private quarantineGeneration = 0;
  private readonly interactionController: AcpInteractionController;
  private readonly blockedToolCallIds = new Set<string>();
  private readonly interactionRouter: GrokExecutionInteractionRouter;
  private readonly listeners = new Set<(event: ProviderSessionEvent) => void>();
  private readonly mirrorDeduplicator = new GrokSessionNotificationMirrorDeduplicator();
  private nativeConversationContextEstablished: boolean;
  private readonly providerStateDeletes = new Set<string>();
  private providerSessionId: string | undefined;
  private providerState: Readonly<Record<string, unknown>>;
  private forkApplied = false;
  private nativeAlwaysApproveOverride = false;
  private selectedPermissionMode = 'normal';
  private revision = 0;
  private sessionEventSequence = 0;
  private snapshot: ProviderSessionSnapshot;

  constructor(
    private readonly plugin: ProviderHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: GrokExecutionSessionOptions,
  ) {
    this.unregisterLease = options.sessionLeases?.add(this) ?? (() => undefined);
    this.providerSessionId = config.resumeSeed?.providerSessionId;
    const providerState = parseGrokProviderState(config.resumeSeed?.providerState);
    this.providerState = { ...providerState };
    this.nativeConversationContextEstablished = Boolean(providerState.forkSource)
      || Boolean(
        this.providerSessionId
        && providerState.nativeConversationContextEstablished !== false,
      );
    this.snapshot = this.createSnapshot('idle');
    this.interactionController = new AcpInteractionController({
      getTurnId: () => this.active?.run.turnId ?? this.wake?.turnId ?? null,
      interactionPort: config.interactionPort,
      onPermissionDenied: toolCallId => this.blockedToolCallIds.add(toolCallId),
      sessionInstanceId: this.sessionInstanceId,
    });
    this.interactionRouter = new GrokExecutionInteractionRouter(
      config.interactionPort,
      this.sessionInstanceId,
      () => this.active?.run.turnId ?? null,
      () => this.providerSessionId,
    );
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('Grok Build execution session is disposed.');
    if (this.active || this.wake) throw new Error('Grok Build execution session is already executing.');
    if (this.controlOperations > 0) throw new Error('Grok Build is updating the session.');
    this.blockedToolCallIds.clear();
    this.withdrawablePromptId = undefined;
    const run = new GrokExecutionRunState(
      randomUUID(),
      randomUUID(),
      () => { void this.cancelRun(run, 'cancelled'); },
    );
    const active: ActiveExecution = {
      acceptingLiveOutput: false,
      abortController: new AbortController(),
      accepted: false,
      cancellationGeneration: this.cancellationGeneration,
      contextUsage: null,
      interjections: new Map(),
      normalizer: new AcpExecutionEventNormalizer({
        mapUsage: usage => {
          if (active.acceptingLiveOutput) active.contextUsage = usage;
          return buildAcpUsageInfo({ contextWindow: usage });
        },
        isToolBlocked: toolCallId => this.blockedToolCallIds.has(toolCallId),
        scope: {
          executionId: run.executionId,
          kind: 'requested',
          sessionInstanceId: this.sessionInstanceId,
          turnId: run.turnId,
        },
        toolStreamAdapter: createGrokToolStreamAdapter(),
      }),
      request,
      run,
      sequence: 0,
      promptUsage: null,
      observedTurnCompletions: 0,
      requiredTurnCompletions: 0,
    };
    this.active = active;
    this.updateSnapshot('executing');
    this.emitCurrentSnapshot();
    const onAbort = (): void => { void this.cancelRun(run, 'aborted'); };
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) {
      request.signal.removeEventListener('abort', onAbort);
      onAbort();
    } else {
      void this.performExecution(active).finally(() => {
        request.signal.removeEventListener('abort', onAbort);
      });
    }
    return run;
  }

  cancel(): void {
    const run = this.active?.run;
    if (run) void this.cancelRun(run, 'cancelled');
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    const owner = this.nativeOwner;
    const parent = owner?.loadedSessionId;
    if (this.disposed || !owner || owner.closed || !parent || parent !== this.providerSessionId) return [];
    const environment = buildGrokRuntimeEnv(this.plugin.settings, '');
    const vaultPath = this.config.vaultWorkingDirectory;
    return owner.backgroundTasks.list(async childSessionId => {
      if (owner !== this.nativeOwner || owner.closed || parent !== this.providerSessionId) return null;
      const directory = resolveGrokSessionDirectory(null, childSessionId, vaultPath, {
        environment, hostPlatform: process.platform, settings: this.plugin.settings, vaultPath,
      });
      if (!directory) return null;
      const messages = await loadGrokLiveTranscript(directory, childSessionId);
      return owner === this.nativeOwner && !owner.closed && parent === this.providerSessionId ? messages : null;
    });
  }

  blocksIdleRelease(): boolean {
    return !this.disposed && (this.wake !== null || (this.nativeOwner?.backgroundTasks.hasTasks ?? false));
  }

  async stopBackgroundTask(id: string): Promise<boolean> {
    const owner = this.nativeOwner;
    const sessionId = owner?.loadedSessionId;
    if (this.disposed || !owner || owner.closed || !sessionId || sessionId !== this.providerSessionId) return false;
    return owner.backgroundTasks.stop(id, task => {
      const result = task.kind === 'subagent'
        ? owner.native.cancelSubagent?.(sessionId, task.nativeId)
        : owner.native.killTask?.(sessionId, task.nativeId);
      return result ?? Promise.resolve(false);
    });
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.snapshot;
  }

  getStatus(): ProviderSessionStatus {
    return this.snapshot.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): Promise<void> {
    if (this.disposalFlight) return this.disposalFlight;
    this.disposed = true;
    this.unregisterLease();
    this.quarantineGeneration += 1;
    this.disposalFlight = (async () => {
      const active = this.active;
      if (active) await this.cancelRun(active.run, 'session-disposed');
      if (this.cancellationFlight) await this.cancellationFlight;
      await this.shutdownNative();
      this.interactionController.dispose();
      this.interactionRouter.dismissAll('session-disposed');
      this.listeners.clear();
      this.updateSnapshot('disposed');
    })();
    return this.disposalFlight;
  }

  async releaseIdleNativeSession(sessionId: string): Promise<boolean> {
    const owner = this.nativeOwner;
    if (
      this.disposed || this.active || this.wake || this.controlOperations > 0 || this.nativeStartupFlight
      || !owner || owner.loadedSessionId !== sessionId || owner.backgroundTasks.hasTasks
    ) return false;
    await this.shutdownNativeOwner(owner);
    return true;
  }

  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    const active = this.active;
    const native = this.nativeOwner?.initialized ? this.nativeOwner.native : null;
    if (
      !active
      || this.isCancellationRequested(active)
      || !native?.interject
      || !this.providerSessionId
      || request.signal.aborted
    ) return false;
    const blocks = buildPromptBlocks(request);
    const interjectionId = randomUUID();
    const text = blocks.filter(block => block.type === 'text')
      .map(block => block.text)
      .join('\n');
    const pending: PendingInterjection = { accepted: false, applied: false, text };
    active.interjections.set(interjectionId, pending);
    try {
      await native.interject({
        content: blocks,
        interjectionId,
        sessionId: this.providerSessionId,
        text,
      }, request.signal);
      pending.accepted = true;
      if (pending.applied) active.interjections.delete(interjectionId);
      return true;
    } catch (error) {
      active.interjections.delete(interjectionId);
      throw error;
    } finally {
      this.finishCompletedIfReady(active);
    }
  }

  async setMode(mode: string): Promise<boolean> {
    if (this.disposed || this.wake) return false;
    if (
      mode !== 'plan'
      && mode !== 'default'
      && mode !== 'normal'
      && mode !== 'auto'
      && mode !== 'acceptEdits'
      && mode !== 'yolo'
    ) return false;
    this.controlOperations += 1;
    try {
      const native = await this.ensureNative();
      const sessionId = await this.ensureSession(native, undefined);
      const normalized = mode === 'plan' ? 'plan' : 'default';
      await native.setMode({ modeId: normalized, sessionId });
      if (mode !== 'default') {
        this.selectedPermissionMode = mode;
        this.nativeAlwaysApproveOverride = false;
      }
      this.updateSnapshot(this.active ? 'executing' : 'idle');
      this.emitSessionMode(normalized === 'plan' ? 'plan' : this.selectedPermissionMode);
      return true;
    } catch {
      return false;
    } finally {
      this.controlOperations -= 1;
    }
  }

  async previewRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'conversation',
  ): Promise<ChatRewindPreview> {
    return this.performRewind(userMessageId, assistantMessageId, mode, false);
  }

  async rewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'conversation',
    options?: ChatRewindOptions,
  ): Promise<ChatRewindResult> {
    const result = await this.performRewind(userMessageId, assistantMessageId, mode, true, options);
    return {
      ...result,
      sessionStrategy: 'preserve-provider-session',
    };
  }

  private async performExecution(active: ActiveExecution): Promise<void> {
    if (active.request.toolPolicy.kind === 'allow-list') {
      this.updateSnapshot('invalidated', {
        message: 'Exact Grok Build tool allow-list enforcement is unavailable.',
        reason: 'configuration-changed',
        recoverable: false,
      });
      this.emitCurrentSnapshot();
      active.run.finish({
        category: 'configuration',
        message: 'Grok Build does not support reliable exact allow-list enforcement.',
        recoverable: false,
        scope: this.nextScope(active),
        type: 'execution_error',
      });
      active.normalizer.dispose();
      if (this.active === active) this.active = null;
      return;
    }
    let unsubscribeClose: (() => void) | undefined;
    try {
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.isCancellationRequested(active)) return;
      const native = await this.ensureNative(active);
      if (this.isCancellationRequested(active)) return;
      const sessionId = await this.ensureSession(native, active.request, active);
      if (this.isCancellationRequested(active)) return;
      await this.applyConfiguration(native, sessionId, active.request, active);
      if (this.isCancellationRequested(active)) return;
      active.normalizer.reset();
      active.acceptingLiveOutput = true;
      if (this.getNativeOwner(native).build === 'unified') active.unifiedPromptId = randomUUID();
      const instructions = active.request.configuration.systemInstructions;
      this.wakeAllowed = Boolean(active.unifiedPromptId) && this.config.lifecycle === 'persistent'
        && (instructions.kind !== 'explicit' || instructions.purpose === undefined || instructions.purpose === 'main')
        && active.request.toolPolicy.kind === 'provider-default';
      const prompt = buildPromptBlocks(
        active.request,
        !this.nativeConversationContextEstablished,
      );
      reportResolvedTurnPrompt(active.request, getPromptCharacters(prompt));
      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = native.onClose?.(error => {
          reject(new Error('Grok Build transport closed', { cause: error }));
        });
      });
      const promptResponse = native.prompt({
        ...(active.unifiedPromptId ? { _meta: { promptId: active.unifiedPromptId } } : {}),
        prompt,
        sessionId,
      });
      if (active.unifiedPromptId) {
        active.unifiedPromptSettlement = promptResponse.then(response => {
          active.unifiedPromptCancelled = response.stopReason === 'cancelled';
        }, () => {});
      }
      const response = await Promise.race([closed, promptResponse]);
      if (this.isCancellationRequested(active)) return;
      this.accept(active, response);
      active.promptResponse = response;
      active.promptUsage = parseGrokPromptUsage(response) ?? active.promptUsage;
      this.finishCompletedIfReady(active);
      await Promise.race([closed, active.run.settled]);
    } catch (error) {
      if (this.isCancellationRequested(active)) return;
      const category = classifyError(error);
      this.updateSnapshot('invalidated', {
        message: error instanceof Error ? error.message : String(error),
        reason: category === 'provider-session-missing'
          ? 'provider-session-missing'
          : category === 'transport'
            ? 'transport-closed'
            : 'provider-error',
        recoverable: true,
      });
      this.emitCurrentSnapshot();
      active.run.finish({
        category,
        message: error instanceof Error ? error.message : String(error),
        ...(category === 'provider-session-missing' && this.providerSessionId
          ? { missingProviderSessionId: this.providerSessionId }
          : {}),
        recoverable: true,
        scope: this.nextScope(active),
        type: 'execution_error',
      });
      active.normalizer.dispose();
      this.active = null;
    } finally {
      unsubscribeClose?.();
    }
  }

  private async ensureNative(
    active?: ActiveExecution,
  ): Promise<GrokExecutionNativeConnection> {
    const currentOwner = this.nativeOwner;
    if (
      !this.nativeStartupFlight
      && currentOwner?.initialized
      && !currentOwner.closed
      && currentOwner.native.isAlive?.() !== false
    ) return currentOwner.native;
    let startupFlight = this.nativeStartupFlight;
    if (!startupFlight) {
      startupFlight = this.startNative(this.quarantineGeneration);
      this.nativeStartupFlight = startupFlight;
      startupFlight.then(
        () => {
          if (this.nativeStartupFlight === startupFlight) this.nativeStartupFlight = null;
        },
        () => {
          if (this.nativeStartupFlight === startupFlight) this.nativeStartupFlight = null;
        },
      );
    }
    const native = await startupFlight;
    this.throwIfCancellationRequested(active);
    return native;
  }

  private async startNative(
    quarantineGeneration: number,
  ): Promise<GrokExecutionNativeConnection> {
    const previousOwner = this.nativeOwner;
    if (previousOwner) await this.shutdownNativeOwner(previousOwner);
    const host = this.plugin as ProviderHost & {
      getResolvedProviderCliPath?: ProviderHost['getResolvedProviderCliPath'];
    };
    const command = await host.getResolvedProviderCliPath?.('grok') ?? 'grok';
    const build = this.options.cliBuild
      ? await this.options.cliBuild.detect(command, this.config.vaultWorkingDirectory, this.plugin.settings)
      : 'legacy';
    if (quarantineGeneration !== this.quarantineGeneration || this.disposed) {
      throw new Error('Grok Build native startup was cancelled.');
    }
    const generation = ++this.nativeGeneration;
    const native = this.options.nativeFactory.create({
      additionalArguments: getProviderAdditionalArguments(this.plugin.settings, 'grok'),
      command,
      cwd: this.config.vaultWorkingDirectory,
      env: buildGrokRuntimeEnv(this.plugin.settings, command),
      requestPermission: (request, signal) => {
        const active = this.active;
        const policy = active?.request.toolPolicy.kind;
        if (!active && (!this.wake || !this.wakeAllowed)) {
          return Promise.resolve({ outcome: { outcome: 'cancelled' } });
        }
        if (policy === 'passive' || policy === 'read-only') {
          return Promise.resolve({ outcome: { outcome: 'cancelled' } });
        }
        if (active && shouldAutoApproveGrokPermission(
          active.request.configuration.permissionMode,
          request.toolCall.kind,
        )) {
          return Promise.resolve(
            signal?.aborted || this.isCancellationRequested(active)
              ? { outcome: { outcome: 'cancelled' } }
              : mapAcpApprovalDecision('allow', request.options),
          );
        }
        return this.interactionController.requestPermission(
          request,
          signal ?? this.active?.abortController.signal,
        );
      },
      requestExtension: (method, params, signal) => this.interactionRouter.handle(
        method,
        params,
        signal ?? this.active?.abortController.signal,
      ),
      version: this.plugin.manifest?.version ?? '0.0.0',
    });
    const owner: GrokNativeOwner = {
      backgroundTasks: new GrokBackgroundTasks(() => this.emitBackgroundTasksChanged()),
      build,
      closed: false,
      closeUnsubscribe: () => {},
      generation,
      initialized: false,
      loadedSessionConfigurationKey: null,
      loadedSessionId: null,
      interjectionUnsubscribe: () => {},
      modeUnsubscribe: () => {},
      modelContextKey: computeGrokEnvironmentHash(this.plugin.settings),
      modelsUnsubscribe: () => {},
      native,
      notificationUnsubscribe: () => {},
      shutdownFlight: null,
    };
    this.nativeOwner = owner;
    try {
      this.mirrorDeduplicator.reset();
      owner.notificationUnsubscribe = native.onNotification((notification, source) => {
        if (!this.isCurrentNativeOwner(owner) || owner.closed) return;
        if (notification._meta?.isReplay === true) return;
        if (notification.sessionId === this.providerSessionId) {
          owner.backgroundTasks.observe(notification.update, notification.sessionId, owner.loadedSessionId === notification.sessionId);
        }
        this.handleNotification(notification, source);
      });
      owner.closeUnsubscribe = native.onClose?.(() => {
        if (!this.isCurrentNativeOwner(owner)) return;
        owner.closed = true;
        this.finishWake(false);
        owner.backgroundTasks.dispose();
      }) ?? (() => {});
      owner.interjectionUnsubscribe = native.onInterjection?.(notification => {
        if (this.isCurrentNativeOwner(owner)) this.handleInterjection(notification);
      }) ?? (() => {});
      owner.modeUnsubscribe = native.onModeChanged?.(mode => {
        if (!this.isCurrentNativeOwner(owner)) return;
        const permissionMode = this.resolveNativeAlwaysApproveChange(mode === 'yolo');
        if (!permissionMode) return;
        this.updateSnapshot(this.active ? 'executing' : 'idle');
        this.emitSessionMode(permissionMode);
      }) ?? (() => {});
      owner.modelsUnsubscribe = native.onModelsChanged?.(models => {
        if (!this.isCurrentNativeOwner(owner)) return;
        void this.publishModelUpdate(owner, models).catch(() => {
          // Catalog synchronization is best-effort and cannot disrupt the session.
        });
      }) ?? (() => {});
      await native.initialize();
      if (
        quarantineGeneration !== this.quarantineGeneration
        || this.disposed
        || !this.isCurrentNativeOwner(owner)
      ) {
        throw new Error('Grok Build native startup was cancelled.');
      }
      owner.initialized = true;
      const nextState = { ...this.providerState };
      if (build) {
        nextState.nativeBuild = build;
        this.providerStateDeletes.delete('nativeBuild');
      } else if (nextState.nativeBuild !== undefined) {
        delete nextState.nativeBuild;
        this.providerStateDeletes.add('nativeBuild');
      }
      this.providerState = nextState;
      return native;
    } catch (error) {
      try {
        await this.shutdownNativeOwner(owner);
      } catch {
        // Startup cleanup cannot replace the error that initiated quarantine.
      }
      throw error;
    }
  }

  private async ensureSession(
    native: GrokExecutionNativeConnection,
    request: ProviderExecutionRequest | undefined,
    active?: ActiveExecution,
  ): Promise<string> {
    const owner = this.getNativeOwner(native);
    const sessionConfigurationKey = request
      ? buildSessionConfigurationKey(request)
      : null;
    if (this.providerSessionId) {
      if (owner.loadedSessionId === this.providerSessionId) {
        if (
          request
          && owner.loadedSessionConfigurationKey !== sessionConfigurationKey
        ) {
          await this.shutdownNative();
          this.throwIfCancellationRequested(active);
          const replacement = await this.ensureNative(active);
          return this.ensureSession(replacement, request, active);
        }
        return this.providerSessionId;
      }
      const targetSessionId = this.providerSessionId;
      const response = await native.loadSession({
        _meta: buildSessionMeta(request),
        cwd: this.config.vaultWorkingDirectory,
        mcpServers: [],
        sessionId: targetSessionId,
      });
      this.throwIfCancellationRequested(active);
      this.captureProviderSession(
        response.sessionId ?? targetSessionId,
        typeof this.providerState.sessionDirectory === 'string'
          ? this.providerState.sessionDirectory
          : undefined,
      );
      owner.loadedSessionId = this.providerSessionId;
      owner.loadedSessionConfigurationKey = sessionConfigurationKey;
      this.updateSnapshot(this.active ? 'executing' : 'idle');
      this.emitCurrentSnapshot();
      await this.publishSessionModels(response, owner.modelContextKey);
      this.throwIfCancellationRequested(active);
      return this.providerSessionId;
    }
    const state = parseGrokProviderState(this.providerState);
    if (state.forkSource && !this.forkApplied) {
      if (owner.build === null) throw new Error('Could not identify the Grok Build CLI for forking.');
      if (owner.build === 'unified') {
        await this.createUnifiedFork(native, state.forkSource, request, active);
        this.throwIfCancellationRequested(active);
        return this.ensureSession(native, request, active);
      }
      if (!native.fork || !state.forkSourceSessionDirectory) {
        throw new Error('Grok Build fork metadata is incomplete.');
      }
      const targetPromptIndex = await this.options.resolvePromptIndex?.(
        state.forkSourceSessionDirectory,
        state.forkSource.sessionId,
        state.forkSource.resumeAt,
      );
      this.throwIfCancellationRequested(active);
      if (targetPromptIndex === null || targetPromptIndex === undefined) {
        throw new Error('The Grok Build fork checkpoint could not be located.');
      }
      const sessionId = await this.createForkSession(
        native,
        state.forkSource.sessionId,
        {
          newCwd: this.config.vaultWorkingDirectory,
          ...(request?.configuration.model
            ? { newModelId: decodeGrokModelId(request.configuration.model) ?? undefined }
            : {}),
          sourceCwd: resolveGrokSessionCwd(state.forkSourceSessionDirectory)
            ?? this.config.vaultWorkingDirectory,
          sourceSessionId: state.forkSource.sessionId,
          targetPromptIndex: Math.max(0, targetPromptIndex - 1),
        },
      );
      this.throwIfCancellationRequested(active);
      if (this.disposed) throw new GrokExecutionCancellationError();
      owner.loadedSessionId = sessionId;
      owner.loadedSessionConfigurationKey = sessionConfigurationKey;
      return sessionId;
    }
    const response = await native.newSession({
      _meta: buildSessionMeta(request),
      cwd: this.config.vaultWorkingDirectory,
      mcpServers: [],
    });
    this.throwIfCancellationRequested(active);
    this.captureProviderSession(response.sessionId, null);
    this.setNativeConversationContextEstablished(false);
    owner.loadedSessionId = response.sessionId;
    owner.loadedSessionConfigurationKey = sessionConfigurationKey;
    this.updateSnapshot(this.active ? 'executing' : 'idle');
    this.emitCurrentSnapshot();
    await this.publishSessionModels(response, owner.modelContextKey);
    this.throwIfCancellationRequested(active);
    return response.sessionId;
  }

  private async applyConfiguration(
    native: GrokExecutionNativeConnection,
    sessionId: string,
    request: ProviderExecutionRequest,
    active: ActiveExecution,
  ): Promise<void> {
    this.selectedPermissionMode = request.configuration.permissionMode ?? 'normal';
    this.nativeAlwaysApproveOverride = false;
    const rawModel = request.configuration.model
      ? decodeGrokModelId(request.configuration.model)
      : null;
    if (rawModel) {
      // The request can predate model discovery, so validate again after
      // ensureSession has published the live model catalog.
      const reasoningEffort = this.resolveReasoningEffort(
        rawModel,
        request.configuration.reasoning,
      );
      const response = await native.setModel({
        ...(reasoningEffort
          ? { _meta: { reasoningEffort } }
          : {}),
        modelId: rawModel,
        sessionId,
      });
      this.throwIfCancellationRequested(active);
      const model = normalizeGrokSetModelMetadata(rawModel, response._meta);
      if (model) {
        await this.mergeModelMetadataBestEffort(
          [model],
          undefined,
          this.getNativeOwner(native).modelContextKey,
        );
        this.throwIfCancellationRequested(active);
      }
    }
    const requestedMode = resolveGrokNativeMode(request);
    if (requestedMode) {
      await native.setMode({
        modeId: requestedMode,
        sessionId,
      });
      this.throwIfCancellationRequested(active);
    }
  }

  private resolveReasoningEffort(
    rawModelId: string,
    requestedReasoning: string | null | undefined,
  ): string | null {
    const settings = getGrokProviderSettings(this.plugin.settings);
    const model = findGrokModel(settings.currentCatalog?.models ?? [], rawModelId);
    if (model?.reasoningMetadataResolved !== true) return null;
    const advertisedValues = getGrokAvailableReasoningEfforts(model)
      .map(effort => effort.value);
    const requested = requestedReasoning?.trim() ?? '';
    if (!requested) return null;
    if (advertisedValues.includes(requested)) return requested;

    const preferred = settings.preferredReasoningByModel[rawModelId]?.trim() ?? '';
    return advertisedValues.includes(preferred) ? preferred : null;
  }

  private handleNotification(
    notification: AcpSessionNotification,
    source: 'extension' | 'standard',
  ): void {
    const active = this.active;
    if (
      this.disposed
      || notification.sessionId !== this.providerSessionId
      || !this.mirrorDeduplicator.shouldProcess(notification, source)
    ) return;
    if (this.nativeOwner?.build === 'unified' && this.handleWakeNotification(notification)) return;
    if (!active || this.isCancellationRequested(active)) return;
    const stopHookFeedback = getGrokStopHookFeedback(notification.update);
    if (stopHookFeedback !== null) {
      if (active.acceptingLiveOutput) {
        this.accept(active);
        active.run.emit({
          content: stopHookFeedback,
          scope: this.nextScope(active),
          type: 'stop_hook',
        });
      }
      return;
    }
    if (isTurnCompleted(notification.update)) {
      if (active.acceptingLiveOutput) {
        active.promptUsage = parseGrokUsage(
          (notification.update as unknown as { usage?: unknown }).usage,
        ) ?? active.promptUsage;
        active.observedTurnCompletions += 1;
        this.finishCompletedIfReady(active);
      }
      return;
    }
    // Other xAI extension updates carry nothing Claudian displays.
    if (source === 'extension' && !isKnownACPSessionUpdate(notification.update)) return;
    let update = notification.update;
    if (
      update.sessionUpdate === 'agent_message_chunk'
      || update.sessionUpdate === 'user_message_chunk'
    ) {
      const role = update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : 'user';
      const unifiedId = active.unifiedLatestSteerId ?? active.unifiedPromptId;
      const messageId = unifiedId && role === 'assistant'
        ? grokReplyId(unifiedId)
        : resolveGrokLiveMessageId(update, role, notification._meta);
      if (messageId) update = { ...update, messageId };
    }
    const result = active.normalizer.normalize(update);
    if (result.metadata?.type === 'commands') {
      this.options.commandCatalog?.setCommandSnapshot([...result.metadata.commands]);
      return;
    }
    if (result.metadata?.type === 'config_options') {
      const owner = this.nativeOwner;
      if (owner) void this.publishModelsFromConfig(result.metadata.configOptions, owner);
      return;
    }
    if (result.metadata?.type === 'current_mode') {
      this.emitSessionMode(
        result.metadata.currentModeId === 'plan' ? 'plan' : this.selectedPermissionMode,
      );
      return;
    }
    if (!active.acceptingLiveOutput) return;
    this.accept(active);
    for (const event of result.events) {
      active.run.emit({
        ...event,
        scope: this.nextScope(active),
      });
    }
  }

  private handleWakeNotification(notification: AcpSessionNotification): boolean {
    const update = notification.update;
    const promptId = notification._meta?.promptId
      ?? (update as { prompt_id?: unknown }).prompt_id;
    const reminder = readGrokWakeReminder(update);
    if (reminder) {
      if (!this.active && this.wakeAllowed && reminder.id && !this.wake) {
        this.wake = new GrokWakeTurn(
          typeof promptId === 'string' ? promptId : reminder.id,
          reminder.id, reminder.content, notification.sessionId, this.sessionInstanceId,
          event => this.emitSessionEvent(event), createGrokToolStreamAdapter(),
        );
        this.emitBackgroundTasksChanged();
      }
      return true;
    }
    const wake = this.wake;
    if (wake && (promptId === undefined || promptId === wake.promptId)) {
      if (isTurnCompleted(update)) this.finishWake(true);
      else if (isKnownACPSessionUpdate(update)) wake.update(update);
      return true;
    }
    return typeof promptId === 'string' && promptId.startsWith('task-completed-');
  }

  private finishWake(completed: boolean): void {
    const wake = this.wake;
    if (!wake) return;
    this.wake = null;
    this.interactionController.dismissAll('cancelled');
    this.interactionRouter.dismissAll('cancelled');
    wake.finish(completed);
    this.emitBackgroundTasksChanged();
  }

  private accept(active: ActiveExecution, response?: AcpPromptResponse): void {
    if (active.accepted) return;
    active.accepted = true;
    if (!this.nativeConversationContextEstablished) {
      this.setNativeConversationContextEstablished(true);
      this.updateSnapshot(this.isCancellationRequested(active) ? 'cancelling' : 'executing');
      this.emitCurrentSnapshot();
    }
    active.run.emit({
      accepted: true,
      nativeUserMessageId: active.unifiedPromptId ?? response?.userMessageId ?? undefined,
      scope: this.nextScope(active),
      type: 'turn_started',
    });
  }

  private handleInterjection(notification: {
    sessionId: string;
    interjectionId?: string;
  }): void {
    const active = this.active;
    if (
      !active
      || this.isCancellationRequested(active)
      || notification.sessionId !== this.providerSessionId
    ) return;
    const id = notification.interjectionId
      ?? (active.interjections.size === 1
        ? active.interjections.keys().next().value
        : undefined);
    if (!id) return;
    const pending = active.interjections.get(id);
    if (!pending || pending.applied) return;
    pending.applied = true;
    if (active.unifiedPromptId) active.unifiedLatestSteerId = id;
    active.requiredTurnCompletions = Math.max(
      active.requiredTurnCompletions,
      active.observedTurnCompletions + 1,
    );
    active.run.emit({
      content: pending.text,
      ...(active.unifiedPromptId ? { nativeUserMessageId: id } : {}),
      scope: this.nextScope(active),
      type: 'user_message_started',
    });
    if (pending.accepted) active.interjections.delete(id);
    this.finishCompletedIfReady(active);
  }

  private finishCompletedIfReady(active: ActiveExecution): void {
    if (
      this.isCancellationRequested(active)
      || !active.promptResponse
      || active.interjections.size > 0
      || active.observedTurnCompletions < active.requiredTurnCompletions
    ) return;
    const response = active.promptResponse;
    if (active.promptUsage) {
      const model = active.request.configuration.model ?? '';
      const advertisedWindow = findGrokModel(
        getGrokProviderSettings(this.plugin.settings).currentCatalog?.models ?? [],
        model,
      )?.contextWindow;
      const size = active.contextUsage?.size || advertisedWindow;
      const usage = buildAcpUsageInfo({
        contextWindow: size
          ? { size, used: active.promptUsage.totalTokens }
          : null,
        model: decodeGrokModelId(model) ?? undefined,
        promptUsage: active.promptUsage,
      });
      if (usage) {
        active.run.emit({
          scope: this.nextScope(active),
          type: 'usage_updated',
          usage,
        });
      }
    }
    this.updateSnapshot('idle');
    this.emitCurrentSnapshot();
    const unifiedId = active.unifiedLatestSteerId ?? active.unifiedPromptId;
    active.run.finish({
      ...(unifiedId ? { nativeAssistantId: grokReplyId(unifiedId) } : {}),
      providerPayload: response,
      reason: mapStopReason(response.stopReason),
      scope: this.nextScope(active),
      type: 'turn_completed',
    });
    active.normalizer.dispose();
    this.active = null;
  }

  private async cancelRun(run: GrokExecutionRunState, reason: string): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run || run.isTerminal) return;
    if (this.cancellationFlight) return this.cancellationFlight;
    this.cancellationGeneration += 1;
    this.updateSnapshot('cancelling');
    this.emitCurrentSnapshot();
    this.quarantineGeneration += 1;
    active.abortController.abort();
    this.interactionController.dismissAll('cancelled');
    this.interactionRouter.dismissAll('cancelled');
    const native = this.nativeOwner?.native ?? null;
    const mayWithdraw = !this.disposed && active.unifiedPromptId && !active.unifiedLatestSteerId
      && active.interjections.size === 0 && !this.blocksIdleRelease();
    this.cancellationFlight = (async () => {
      await this.joinForkCreation();
      const sessionId = this.providerSessionId;
      if (native && sessionId) native.cancel(sessionId);
      try {
        await waitForGrokCancelDelivery(
          native?.flush ? { flush: () => native.flush!() } : undefined,
          mayWithdraw ? active.unifiedPromptSettlement : undefined,
        );
        if (!this.disposed && mayWithdraw && active.unifiedPromptCancelled && !this.blocksIdleRelease()) {
          this.withdrawablePromptId = active.unifiedPromptId;
          this.accept(active);
        }
        await this.shutdownNative();
      } catch {
        // Teardown failure cannot replace the already-requested cancellation terminal.
      } finally {
        if (!this.disposed) {
          this.updateSnapshot('invalidated', {
            message: 'The cancelled Grok Build process was quarantined and will be replaced.',
            reason: 'cancelled',
            recoverable: true,
          });
          this.emitCurrentSnapshot();
        }
        if (!run.isTerminal) {
          run.finish({
            reason,
            scope: this.nextScope(active),
            type: 'cancelled',
          });
        }
        active.normalizer.dispose();
        if (this.active === active) this.active = null;
      }
    })().finally(() => {
      this.cancellationFlight = null;
    });
    return this.cancellationFlight;
  }

  private isCancellationRequested(active: ActiveExecution): boolean {
    return this.disposed
      || active.cancellationGeneration !== this.cancellationGeneration
      || this.active !== active
      || active.run.isTerminal;
  }

  private throwIfCancellationRequested(active: ActiveExecution | undefined): void {
    if (active && this.isCancellationRequested(active)) {
      throw new GrokExecutionCancellationError();
    }
  }

  private async shutdownNative(): Promise<void> {
    await this.joinForkCreation();
    const startupFlight = this.nativeStartupFlight;
    const owner = this.nativeOwner;
    let shutdownError: Error | null = null;
    if (owner) {
      try {
        await this.shutdownNativeOwner(owner);
      } catch (error) {
        shutdownError = toError(error);
      }
    }
    if (startupFlight) {
      try {
        await startupFlight;
      } catch {
        // The startup caller receives the initiating startup failure.
      }
    }
    const remainingOwner = this.nativeOwner;
    if (remainingOwner) {
      try {
        await this.shutdownNativeOwner(remainingOwner);
      } catch (error) {
        shutdownError ??= toError(error);
      }
    }
    if (shutdownError) throw shutdownError;
  }

  private createForkSession(
    native: GrokExecutionNativeConnection,
    sourceSessionId: string,
    request: Parameters<NonNullable<GrokExecutionNativeConnection['fork']>>[0],
  ): Promise<string> {
    if (this.forkCreationFlight) return this.forkCreationFlight;
    const fork = native.fork?.bind(native);
    if (!fork) return Promise.reject(new Error('Grok Build fork metadata is incomplete.'));

    return this.trackForkCreation((async () => {
      const response = await fork(request);
      if (!response.newSessionId.trim()) {
        throw new Error('Grok Build returned a fork without a child session.');
      }
      this.adoptForkSession(response.newSessionId);
      if (response.parentSessionId !== sourceSessionId) {
        throw new Error('Grok Build returned a fork for an unexpected parent session.');
      }
      return response.newSessionId;
    })());
  }

  private createUnifiedFork(
    native: GrokExecutionNativeConnection,
    source: { sessionId: string; resumeAt: string },
    request?: ProviderExecutionRequest,
    active?: ActiveExecution,
  ): Promise<string> {
    if (this.forkCreationFlight) return this.forkCreationFlight;
    const fork = native.fork?.bind(native);
    const deleteSession = native.deleteSession?.bind(native);
    const close = native.closeSession?.bind(native);
    if (!fork || !deleteSession || !close) {
      return Promise.reject(new Error('Grok Build cannot create a unified fork.'));
    }
    return this.trackForkCreation((async () => {
      const newCwd = this.config.vaultWorkingDirectory;
      const sourceCwd = await this.resolveUnifiedCwd(source.sessionId);
      this.throwIfCancellationRequested(active);
      // The source can be held by another process. A whole copy can be replayed locally.
      const copy = await fork({ newCwd, sourceCwd, sourceSessionId: source.sessionId });
      if (!copy.newSessionId || copy.newSessionId === source.sessionId || copy.parentSessionId !== source.sessionId) {
        throw new Error('Grok Build returned a temporary fork for an unexpected session.');
      }
      try {
        this.throwIfCancellationRequested(active);
        const replay = await loadGrokReplay(native, copy.newSessionId, () => native.loadSession({
          cwd: copy.newCwd, mcpServers: [], sessionId: copy.newSessionId,
        }));
        const checkpoint = replay.complete
          ? resolveGrokReplayPromptIndex(copy.newSessionId, replay.updates, source.resumeAt)
          : null;
        if (checkpoint === null) throw new Error('The Grok Build fork checkpoint could not be located.');
        this.throwIfCancellationRequested(active);
        const model = request?.configuration.model;
        const child = await fork({
          newCwd,
          newModelId: model ? decodeGrokModelId(model) ?? undefined : undefined,
          sourceCwd: copy.newCwd,
          sourceSessionId: copy.newSessionId,
          targetPromptIndex: checkpoint,
        });
        if (!child.newSessionId || child.newSessionId === source.sessionId
          || child.newSessionId === copy.newSessionId || child.parentSessionId !== copy.newSessionId) {
          throw new Error('Grok Build returned a fork for an unexpected session.');
        }
        this.adoptForkSession(child.newSessionId);
        return child.newSessionId;
      } finally {
        await close(copy.newSessionId).catch(() => undefined);
        await deleteSession(copy.newSessionId);
      }
    })());
  }

  private trackForkCreation(flight: Promise<string>): Promise<string> {
    this.forkCreationFlight = flight;
    flight.then(
      () => {
        if (this.forkCreationFlight === flight) this.forkCreationFlight = null;
      },
      () => {
        if (this.forkCreationFlight === flight) this.forkCreationFlight = null;
      },
    );
    return flight;
  }

  private adoptForkSession(providerSessionId: string): void {
    this.forkApplied = true;
    const remainingProviderState = { ...this.providerState };
    delete remainingProviderState.forkSource;
    delete remainingProviderState.forkSourceSessionDirectory;
    this.providerState = remainingProviderState;
    this.providerStateDeletes.add('forkSource');
    this.providerStateDeletes.add('forkSourceSessionDirectory');
    this.captureProviderSession(providerSessionId, null);
    this.updateSnapshot(this.active ? 'executing' : 'idle');
    this.emitCurrentSnapshot();
  }

  private async joinForkCreation(): Promise<void> {
    const flight = this.forkCreationFlight;
    if (!flight) return;
    try {
      await flight;
    } catch {
      // A fork without a valid child identity leaves the original seed retryable.
    }
  }

  private shutdownNativeOwner(owner: GrokNativeOwner): Promise<void> {
    if (this.nativeOwner === owner) {
      this.finishWake(false);
      this.wakeAllowed = false;
      this.nativeOwner = null;
      owner.backgroundTasks.dispose();
      try {
        owner.closeUnsubscribe();
        owner.notificationUnsubscribe();
      } catch {
        // Listener cleanup cannot prevent process shutdown.
      }
      try {
        owner.modeUnsubscribe();
      } catch {
        // Listener cleanup cannot prevent process shutdown.
      }
      try {
        owner.interjectionUnsubscribe();
      } catch {
        // Listener cleanup cannot prevent process shutdown.
      }
      try {
        owner.modelsUnsubscribe();
      } catch {
        // Listener cleanup cannot prevent process shutdown.
      }
    }
    if (!owner.shutdownFlight) {
      owner.shutdownFlight = Promise.resolve().then(() => owner.native.shutdown());
    }
    return owner.shutdownFlight;
  }

  private isCurrentNativeOwner(owner: GrokNativeOwner): boolean {
    return !this.disposed
      && owner.generation === this.nativeGeneration
      && this.nativeOwner === owner;
  }

  private getNativeOwner(
    native: GrokExecutionNativeConnection,
  ): GrokNativeOwner {
    const owner = this.nativeOwner;
    if (!owner || owner.native !== native) {
      throw new Error('Grok Build native connection ownership changed.');
    }
    return owner;
  }

  private async performRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode,
    force: boolean,
    options?: ChatRewindOptions,
  ): Promise<ChatRewindPreview> {
    if (this.active || this.blocksIdleRelease() || this.controlOperations > 0) {
      return { canRewind: false, error: 'Grok Build cannot rewind while work is active.' };
    }
    const automaticWithdrawal = options?.automaticWithdrawal === true;
    if (automaticWithdrawal && (mode !== 'conversation' || this.withdrawablePromptId !== userMessageId)) {
      return { canRewind: false, error: 'Grok Build did not confirm this prompt stopped before a reply.' };
    }
    const sessionId = this.providerSessionId;
    if (!sessionId) return { canRewind: false, error: 'Grok Build rewind metadata is unavailable.' };
    this.controlOperations += 1;
    try {
      return await this.rewindIdleSession(sessionId, userMessageId, assistantMessageId, mode, force, automaticWithdrawal);
    } finally {
      this.controlOperations -= 1;
    }
  }

  private async rewindIdleSession(
    sessionId: string,
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode,
    force: boolean,
    automaticWithdrawal: boolean,
  ): Promise<ChatRewindPreview> {
    const native = await this.ensureNative();
    const owner = this.getNativeOwner(native);
    if (owner.build === null) return { canRewind: false, error: 'Could not identify the Grok Build CLI for rewind.' };
    if (!native.rewind) return { canRewind: false, error: 'Grok Build rewind is unavailable.' };
    const state = parseGrokProviderState(this.providerState);
    let promptIndex: number | null;
    if (owner.build === 'unified') {
      if (mode !== 'conversation') return { canRewind: false, error: 'Grok Build 2.x only rewinds the conversation.' };
      if (owner.loadedSessionId === sessionId) {
        if (!native.closeSession) return { canRewind: false, error: 'Grok Build cannot reload this session for rewind.' };
        await native.closeSession(sessionId);
        owner.loadedSessionId = null;
        owner.loadedSessionConfigurationKey = null;
      }
      const cwd = await this.resolveUnifiedCwd(sessionId);
      const replay = await loadGrokReplay(native, sessionId, () => native.loadSession({ cwd, mcpServers: [], sessionId }));
      owner.loadedSessionId = sessionId;
      if (automaticWithdrawal) {
        const loadedSessionMatches = !replay.response.sessionId || replay.response.sessionId === sessionId;
        promptIndex = replay.complete && loadedSessionMatches && !this.blocksIdleRelease()
          ? resolveGrokUnansweredReplayPromptIndex(replay.updates, userMessageId)
          : null;
      } else {
        promptIndex = replay.complete
          ? resolveGrokReplayPromptIndex(sessionId, replay.updates, userMessageId)
            ?? (assistantMessageId ? resolveGrokReplayPromptIndex(sessionId, replay.updates, assistantMessageId) : null)
          : null;
      }
    } else {
      if (automaticWithdrawal || !assistantMessageId || !state.sessionDirectory || !this.options.resolvePromptIndex) {
        return { canRewind: false, error: 'Grok Build rewind metadata is unavailable.' };
      }
      promptIndex = await this.options.resolvePromptIndex(state.sessionDirectory, sessionId, assistantMessageId);
      if (promptIndex !== null) await this.ensureSession(native, undefined);
    }
    if (promptIndex === null) {
      return { canRewind: false, error: 'The Grok Build prompt could not be located.' };
    }
    const response = await native.rewind({
      force,
      mode: mode === 'code-and-conversation' ? 'all' : 'conversation_only',
      sessionId,
      targetPromptIndex: promptIndex,
    });
    if (force && response.success) {
      this.withdrawablePromptId = undefined;
      if (automaticWithdrawal && promptIndex === 0) this.setNativeConversationContextEstablished(false);
      if (automaticWithdrawal) this.updateSnapshot('idle');
    }
    return {
      canRewind: response.success,
      ...(response.error ? { error: response.error } : {}),
      conflicts: response.conflicts,
      filesChanged: [...response.cleanFiles, ...response.revertedFiles],
    };
  }

  private async resolveUnifiedCwd(sessionId: string): Promise<string> {
    const metadata = await readGrokAgentHostMetadata(sessionId, {
      environment: buildGrokRuntimeEnv(this.plugin.settings, ''),
      hostPlatform: process.platform,
    });
    return metadata?.cwd ?? this.config.vaultWorkingDirectory;
  }

  private captureProviderSession(
    providerSessionId: string,
    persistedSessionDirectory: string | null | undefined,
  ): void {
    this.providerSessionId = providerSessionId;
    const sessionDirectory = resolveGrokSessionDirectory(
      persistedSessionDirectory,
      providerSessionId,
      this.config.vaultWorkingDirectory,
      {
        environment: buildGrokRuntimeEnv(this.plugin.settings, ''),
        hostPlatform: process.platform,
        settings: this.plugin.settings,
        vaultPath: this.config.vaultWorkingDirectory,
      },
    );
    if (sessionDirectory) {
      this.providerState = {
        ...this.providerState,
        sessionDirectory,
      };
    }
  }

  private setNativeConversationContextEstablished(established: boolean): void {
    this.nativeConversationContextEstablished = established;
    this.providerState = {
      ...this.providerState,
      nativeConversationContextEstablished: established,
    };
  }

  private async publishSessionModels(
    response: Pick<
      Awaited<ReturnType<GrokExecutionNativeConnection['newSession']>>,
      '_meta' | 'configOptions' | 'models'
    >,
    sourceContextKey: string,
  ): Promise<void> {
    const { currentModelId, models } = normalizeGrokSessionModelMetadata(response);
    if (models.length > 0) {
      await this.mergeModelMetadataBestEffort(
        models,
        currentModelId ?? undefined,
        sourceContextKey,
      );
    }
  }

  private async publishModelUpdate(
    owner: GrokNativeOwner,
    state: AcpSessionModelState,
  ): Promise<void> {
    if (!this.isCurrentNativeOwner(owner)) return;
    const update = normalizeGrokModelUpdateMetadata(state);
    if (!update || !this.isCurrentNativeOwner(owner)) return;
    await this.mergeModelMetadataBestEffort(
      update.models,
      update.currentModelId ?? undefined,
      owner.modelContextKey,
    );
  }

  private async publishModelsFromConfig(
    options: readonly AcpSessionConfigOption[],
    owner: GrokNativeOwner,
  ): Promise<void> {
    if (!this.isCurrentNativeOwner(owner)) return;
    const modelOption = options.find(option => option.id === 'model' && option.type === 'select');
    if (!modelOption || modelOption.type !== 'select') return;
    const flat = modelOption.options.flatMap(option => (
      'options' in option ? option.options : [option]
    ));
    const models = normalizeGrokDiscoveredModels(flat.map(option => ({
      displayName: option.name,
      rawId: option.value,
      reasoningEfforts: [],
      supportsReasoning: false,
    })));
    if (models.length > 0) {
      await this.mergeModelMetadataBestEffort(
        models,
        modelOption.currentValue,
        owner.modelContextKey,
      );
    }
  }

  private async mergeModelMetadataBestEffort(
    models: GrokDiscoveredModel[],
    defaultModelId: string | undefined,
    sourceContextKey: string,
  ): Promise<void> {
    try {
      await this.options.modelCatalogCoordinator?.mergeLiveModels(
        models,
        defaultModelId,
        sourceContextKey,
      );
    } catch {
      // Catalog synchronization is best-effort and cannot disrupt execution.
    }
  }

  private nextScope(active: ActiveExecution): ProviderRequestedEventScope {
    return {
      executionId: active.run.executionId,
      kind: 'requested',
      sequence: ++active.sequence,
      sessionInstanceId: this.sessionInstanceId,
      turnId: active.run.turnId,
    };
  }

  private updateSnapshot(
    status: ProviderSessionStatus,
    invalidation?: Extract<ProviderSessionSnapshot, { status: 'invalidated' }>['invalidation'],
  ): void {
    this.snapshot = this.createSnapshot(status, invalidation);
  }

  private createSnapshot(
    status: ProviderSessionStatus,
    invalidation?: Extract<ProviderSessionSnapshot, { status: 'invalidated' }>['invalidation'],
  ): ProviderSessionSnapshot {
    const providerState = this.providerState;
    const base = {
      ...(this.providerSessionId ? { providerSessionId: this.providerSessionId } : {}),
      ...(Object.keys(providerState).length > 0 ? { providerState } : {}),
      ...(this.providerStateDeletes.size > 0
        ? { providerStateDeletes: [...this.providerStateDeletes] }
        : {}),
      providerId: this.providerId,
      revision: this.revision++,
    };
    return status === 'invalidated'
      ? { ...base, invalidation: invalidation!, status }
      : { ...base, status };
  }

  private emitCurrentSnapshot(): void {
    const active = this.active;
    if (active && !active.run.isTerminal) {
      active.run.emit({
        scope: this.nextScope(active),
        snapshot: this.snapshot,
        type: 'session_state_changed',
      });
      return;
    }
    const event: ProviderSessionEvent = {
      scope: {
        kind: 'session',
        sequence: ++this.sessionEventSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
      snapshot: this.snapshot,
      type: 'session_state_changed',
    };
    this.emitSessionEvent(event);
  }

  private emitBackgroundTasksChanged(): void {
    if (this.disposed) return;
    this.emitSessionEvent({
      scope: {
        kind: 'session',
        sequence: ++this.sessionEventSequence,
        sessionInstanceId: this.sessionInstanceId,
      },
      type: 'background_tasks_changed',
    });
  }

  /** Grok's extension only reports always-approve changes; restore the chosen mode when it turns off. */
  private resolveNativeAlwaysApproveChange(alwaysApprove: boolean): string | null {
    const selectedMode = this.selectedPermissionMode;
    if (alwaysApprove) {
      this.nativeAlwaysApproveOverride = selectedMode !== 'yolo';
      return 'yolo';
    }
    if (this.nativeAlwaysApproveOverride) {
      this.nativeAlwaysApproveOverride = false;
      return selectedMode;
    }
    return selectedMode === 'yolo' ? 'normal' : null;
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

  private emitSessionEvent(event: ProviderSessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Session listeners cannot interfere with native Grok lifecycle.
      }
    }
  }
}

class GrokExecutionCancellationError extends Error {
  constructor() {
    super('Grok Build execution was cancelled.');
    this.name = 'GrokExecutionCancellationError';
  }
}

function createGrokToolStreamAdapter(): AcpToolStreamAdapter {
  return new AcpToolStreamAdapter({
    normalizeToolInput(rawName, input) {
      return normalizeGrokToolCall({ rawInput: input, title: rawName }).input;
    },
    normalizeToolName(rawName) {
      return normalizeGrokToolName(rawName ?? 'tool');
    },
    normalizeToolUseResult(rawName, _input, rawOutput, rawInput) {
      return normalizeGrokToolUseResult(
        rawName ?? 'tool',
        _input,
        rawOutput,
        rawInput,
      );
    },
    resolveRawToolName(currentRawName, update) {
      return resolveGrokRawToolName(currentRawName, update);
    },
  });
}

function buildPromptBlocks(
  request: ProviderExecutionRequest,
  replayConversationHistory = false,
): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [];
  let text = request.input
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('\n');
  const context = request.context;
  if (context?.currentNote) text = appendCurrentNote(text, context.currentNote.path);
  if (context?.editorSelection && context.editorSelection.mode !== 'none') {
    text = appendEditorContext(text, context.editorSelection);
  }
  if (context?.browserSelection) text = appendBrowserContext(text, context.browserSelection);
  if (context?.canvasSelection) text = appendCanvasContext(text, context.canvasSelection);
  if (context?.contextFiles?.length) text = appendContextFiles(text, [...context.contextFiles]);
  if (replayConversationHistory && request.conversationHistory?.length) {
    const history = [...request.conversationHistory] as ChatMessage[];
    const compiledHistory = compileHistoryContext(
      history,
      DEFAULT_HISTORY_REPLAY_BUDGET,
    );
    reportHistoryReplay(request, compiledHistory.stats);
    text = buildPromptWithHistoryContext(
      compiledHistory.text,
      text,
      text,
      history,
    );
  }
  if (text) blocks.push({ text, type: 'text' });
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({
        data: block.image.data,
        mimeType: block.image.mediaType,
        type: 'image',
      });
    }
  }
  return blocks;
}

function getPromptCharacters(prompt: readonly AcpContentBlock[]): number {
  return prompt
    .filter((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')
    .reduce((total, block) => total + block.text.length, 0);
}

function buildSessionMeta(
  request: ProviderExecutionRequest | undefined,
): Record<string, unknown> {
  if (!request) return {};
  const rawModel = request.configuration.model
    ? decodeGrokModelId(request.configuration.model)
    : null;
  const systemPromptOverride = buildGrokSystemPromptOverride(request);
  const { autoMode, yoloMode } = resolveGrokPermissionMeta(request);
  return {
    ...(rawModel ? { modelId: rawModel } : {}),
    ...(systemPromptOverride ? { systemPromptOverride } : {}),
    autoMode,
    yoloMode,
  };
}

function buildSessionConfigurationKey(
  request: ProviderExecutionRequest,
): string {
  const meta = buildSessionMeta(request);
  return JSON.stringify({
    autoMode: meta.autoMode === true,
    systemPromptOverride: meta.systemPromptOverride ?? null,
    yoloMode: meta.yoloMode === true,
  });
}

function resolveGrokPermissionMeta(
  request: ProviderExecutionRequest,
): { autoMode: boolean; yoloMode: boolean } {
  const yoloMode = request.configuration.permissionMode === 'yolo'
    || request.toolPolicy.kind === 'unrestricted';
  return {
    autoMode: !yoloMode && request.configuration.permissionMode === 'auto',
    yoloMode,
  };
}

const GROK_PASSIVE_TOOL_INSTRUCTION = [
  'Do not use any tools for this request.',
  'Answer only from information supplied directly in the prompt.',
].join(' ');

function buildGrokSystemPromptOverride(
  request: ProviderExecutionRequest,
): string | undefined {
  const explicitInstructions = request.configuration.systemInstructions.kind === 'explicit'
    ? request.configuration.systemInstructions.instructions.trim()
    : '';
  if (request.toolPolicy.kind !== 'passive') {
    return explicitInstructions || undefined;
  }
  return [explicitInstructions, GROK_PASSIVE_TOOL_INSTRUCTION]
    .filter(Boolean)
    .join('\n\n');
}

function resolveGrokNativeMode(
  request: ProviderExecutionRequest,
): 'default' | 'plan' | null {
  const explicitMode = request.configuration.mode;
  if (explicitMode !== undefined) {
    if (explicitMode === 'plan') return 'plan';
    if (explicitMode === 'default' || explicitMode === 'normal') return 'default';
    return null;
  }
  const permissionMode = request.configuration.permissionMode;
  if (permissionMode === 'plan') return 'plan';
  if (
    permissionMode === 'normal'
    || permissionMode === 'auto'
    || permissionMode === 'acceptEdits'
    || permissionMode === 'yolo'
  ) return 'default';
  return null;
}

function isTurnCompleted(update: unknown): boolean {
  return Boolean(
    update
    && typeof update === 'object'
    && (
      (update as Record<string, unknown>).sessionUpdate === 'turn_completed'
      || (update as Record<string, unknown>).type === 'turn_completed'
    ),
  );
}

function mapStopReason(reason: string): 'completed' | 'max-tokens' | 'provider-ended' {
  if (reason === 'max_tokens' || reason === 'max-tokens') return 'max-tokens';
  return reason === 'end_turn' || reason === 'completed' ? 'completed' : 'provider-ended';
}

function classifyError(
  error: unknown,
): 'authentication' | 'configuration' | 'provider-session-missing' | 'transport' | 'unknown' {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  const nativeCode = getGrokReplayErrorCode(error);
  if (nativeCode === 'FS_NOT_FOUND') return 'provider-session-missing';
  if (message.includes('auth')) return 'authentication';
  if (nativeCode === undefined && message.includes('session') && (message.includes('missing') || message.includes('not found'))) {
    return 'provider-session-missing';
  }
  if (message.includes('config') || message.includes('model')) return 'configuration';
  if (message.includes('transport') || message.includes('closed')) return 'transport';
  return 'unknown';
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
