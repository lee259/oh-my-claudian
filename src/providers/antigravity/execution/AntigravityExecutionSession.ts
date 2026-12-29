import { randomUUID } from 'node:crypto';

import { OBSIDIAN_WORKSPACE_MCP_SERVER_NAME } from '@/core/obsidian/ObsidianWorkspaceTool';
import type { ObsidianWorkspaceToolBridge } from '@/core/obsidian/ObsidianWorkspaceToolBridge';
import { ObsidianWorkspaceToolSession } from '@/core/obsidian/ObsidianWorkspaceToolSession';
import { runProcessProbe } from '@/core/process/ProcessProbe';
import { buildSystemPrompt } from '@/core/prompt/mainAgent';
import { t } from '@/i18n/i18n';
import {
  type ACPContentBlock,
  type ACPCreateElicitationRequest,
  type ACPCreateElicitationResponse,
  ACPInteractionController,
  type ACPMCPServer,
  ACPNativeOwnerSlot,
  type AcpNormalizedUpdate,
  type ACPPromptResponse,
  ACPRequestedTurn,
  type ACPRequestPermissionRequest,
  type ACPRequestPermissionResponse,
  type ACPResumeSessionResponse,
  type ACPSessionConfigOption,
  type ACPSessionModelState,
  type ACPSessionNotification,
  type AcpSubprocessLaunchSpec,
  buildACPUsageInfo,
  mapACPApprovalDecision,
  normalizeACPAvailableCommands,
} from '@/providers/acp';

import {
  type BackgroundTurnCompletionDropCause,
  type BackgroundTurnCompletionDropReport,
  type ChatRewindMode,
  type ChatRewindOptions,
  type ChatRewindResult,
  type ProviderBackgroundTask,
  type ProviderExecutionRequest,
  type ProviderExecutionRun,
  type ProviderExecutionSession,
  type ProviderSessionConfig,
  type ProviderSessionEvent,
  type ProviderSessionInvalidation,
  type ProviderSessionSnapshot,
  type ProviderSessionStatus,
  reportHistoryReplay,
  RequestedRunChannel,
  type RewindableExecutionSession,
  SessionSnapshotState,
  type SteerableExecutionSession,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import type { ChatMessage, SlashCommand } from '../../../core/types';
import { appendBrowserContext } from '../../../utils/browser';
import { appendCanvasContext } from '../../../utils/canvas';
import { appendContextFiles, appendCurrentNote } from '../../../utils/context';
import { appendEditorContext } from '../../../utils/editor';
import {
  buildPromptWithHistoryContext,
  compileHistoryContext,
  DEFAULT_HISTORY_REPLAY_BUDGET,
} from '../../../utils/session';
import { isAntigravityAccessFailure } from '../AntigravityErrors';
import { supportsAntigravityCheckpoints, supportsAntigravityUsageCommand } from '../capabilities';
import { filterAntigravityCommands } from '../commands/AntigravityCommandCatalog';
import { hasAntigravityCheckpoint, readWorkflowOutput } from '../history/AntigravityCommandOutput';
import { resolveAntigravityStoreRoot } from '../history/AntigravityHistoryPaths';
import { readAntigravityTranscriptEnd } from '../history/AntigravityHistoryStore';
import {
  ANTIGRAVITY_MODE_CONFIG_ID,
  ANTIGRAVITY_MODEL_CONFIG_ID,
  ANTIGRAVITY_REASONING_CONFIG_ID,
  type AntigravityModel,
  decodeAntigravityModelId,
  readAntigravityConfigValue,
  readAntigravitySessionModels,
  readAntigravityThinkingLevels,
} from '../models';
import {
  antigravityPermissionWarning,
  createAntigravityToolStreamAdapter,
  normalizeAntigravityToolName,
  presentAntigravityUpdate,
} from '../normalization/antigravityToolNormalization';
import {
  resolveAntigravityNativeMode,
  shouldAutoApproveAntigravityPermission,
} from '../permissionModes';
import { ANTIGRAVITY_INLINE_EDIT_TOOLS, prepareAntigravityAgentFile } from '../runtime/AntigravityAgentFiles';
import { resolveAntigravityLaunchSpec } from '../runtime/AntigravityExecutionContext';
import { deleteAntigravitySession } from '../runtime/AntigravitySessionCleanup';
import { parseAntigravityProviderState } from '../types';
import { AntigravityBackgroundTaskTracker } from './AntigravityBackgroundTaskTracker';
import { ANTIGRAVITY_REPLY_OUTPUT_KINDS, AntigravityBackgroundTurn } from './AntigravityBackgroundTurn';
import {
  ANTIGRAVITY_ACP_ARGS,
  AntigravityNativeConnection,
} from './AntigravityNativeConnection';
import { AntigravityQuestionRouter } from './AntigravityQuestionRouter';
import { resolveAntigravityRewind } from './AntigravityRewind';

export interface AntigravityLiveModelSink {
  mergeLiveModels(models: AntigravityModel[], defaultModelId: string | null): Promise<unknown>;
}

export interface AntigravityExecutionSessionOptions {
  readonly forkSession?: (sessionId: string, step: string) => Promise<string>;
  readonly buildDefaultPrompt?: (vaultPath: string) => string;
  readonly obsidianWorkspaceToolBridge?: ObsidianWorkspaceToolBridge;
  readonly modelSink?: AntigravityLiveModelSink;
  /** Receives every reply branch that stopped short of a reviewable completion. */
  readonly onBackgroundTurnCompletionDropped?: (
    report: BackgroundTurnCompletionDropReport,
  ) => void;
}

/** What agy does on its own between runs. */
type LateWork =
  | { readonly phase: 'idle' }
  /**
   * agy is replying on its own. The turn keeps the updates it receives until the reply settles, even after a new run
   * starts: agy finishes that reply before it answers the new prompt.
   */
  | { readonly phase: 'replying'; readonly turn: AntigravityBackgroundTurn }
  /**
   * After a Stop, until agy starts a new call: the cancel ended every call agy had started (background tasks and
   * subagents included), and agy reports those after the cancelled prompt settles, possibly once the next run has
   * begun. An update for a call the current run has not seen therefore belongs to the stopped turn and is dropped.
   */
  | { readonly phase: 'stopped' };

/** What decides agy's approvals: the run's tool policy and permission mode. */
interface ApprovalPolicy {
  readonly permissionMode: ProviderExecutionRequest['configuration']['permissionMode'];
  readonly toolPolicy: ProviderExecutionRequest['toolPolicy'];
}

interface PendingSteer {
  applied: boolean;
  readonly text: string;
}

/** One `session/prompt` request; a rejected steer's slot is reused by a new record. */
interface PromptRecord {
  readonly response: Promise<ACPPromptResponse>;
  /** Superseded prompts settle when agy hands their turn to the next one. */
  settled: boolean;
}

interface ActiveExecution {
  lastModelStep?: number;
  awaitingCompactReply?: boolean;
  checkpoint?: { priorUsage: ACPRequestedTurn['contextUsage'] };
  promptId?: string;
  replyStep?: string;
  readonly abortController: AbortController;
  /** Set once the run starts native work; cancelling before any prompt then retires the process. */
  nativeTouched: boolean;
  providerFailure: string | null;
  obsidianWorkspaceToolConnection?: {
    readonly endpoint: string;
    readonly token: string;
  } | null;
  /** Prompts sent for this run; only the latest one's response ends it (earlier ones hand off). */
  latestPrompt: number;
  readonly prompts: Map<number, PromptRecord>;
  readonly request: ProviderExecutionRequest;
  readonly run: RequestedRunChannel;
  readonly steers: PendingSteer[];
  /** Tool calls this run has streamed; see `presentAntigravityUpdate`. */
  readonly toolCallIds: Set<string>;
  readonly turn: ACPRequestedTurn;
}

/** The session ready for prompting in this process. */
interface LoadedNativeSession {
  readonly models: ACPSessionModelState | null | undefined;
  readonly sessionId: string;
  /** Main-agent prompt in effect; undefined for auxiliary sessions, whose prompt is their custom agent body. */
  readonly systemPromptAppend: string | undefined;
}

/** Only for session/new: the agent the new session is created under; undefined `agentName` is agy's default agent. */
interface NativeCreation {
  readonly agentName: string | undefined;
}

interface NativeOwner {
  supportsUsageCommand: boolean;
  nextPromptStep?: number;
  /** Latest filtered `available_commands_update` per native session; it can precede session capture. */
  readonly commandsBySession: Map<string, SlashCommand[]>;
  configOptions: ACPSessionConfigOption[];
  initialized: boolean;
  loaded: LoadedNativeSession | null;
  /** Agent selected by this process (`--agent`), checked only when creating a native session. */
  readonly creationAgentName?: string;
  readonly native: AntigravityNativeConnection;
  unsubscribe: () => void;
}

const CANCEL_SETTLE_TIMEOUT_MS = 2_000;
const CANCELLED_PERMISSION: ACPRequestPermissionResponse = { outcome: { outcome: 'cancelled' } };

const PASSIVE_TOOL_INSTRUCTION = [
  'Do not use any tools for this request.',
  'Answer only from information supplied directly in the prompt.',
].join(' ');

export class AntigravityExecutionSession implements ProviderExecutionSession, SteerableExecutionSession, RewindableExecutionSession {
  private rewinding = false;
  readonly providerId = 'antigravity' as const;
  readonly sessionInstanceId = randomUUID();

  private active: ActiveExecution | null = null;
  /** Main-agent sessions only: what agy does on its own between runs. */
  private lateWork: LateWork = { phase: 'idle' };
  /** The policy of the latest run whose prompt reached agy: agy runs under that run's configuration. */
  private latestPolicy: ApprovalPolicy | null = null;
  private cancellationFlight: Promise<void> | null = null;
  private disposalFlight: Promise<void> | null = null;
  private disposed = false;
  private nativeConversationContextEstablished: boolean;
  private readonly nativeSlot = new ACPNativeOwnerSlot<NativeOwner>(async (owner, wasCurrent) => {
    if (wasCurrent) {
      owner.unsubscribe();
      this.#closeBackground('interrupted');
      if (this.backgroundTasks.clearAll()) this.state.emit({ type: 'background_tasks_changed' });
    }
    await owner.native.shutdown();
  });
  private readonly backgroundTasks = new AntigravityBackgroundTaskTracker();
  private providerSessionId: string | undefined;
  /**
   * Native sessions this session created and must not leave behind, by id, each with the launch spec whose store
   * holds it: settings can change before disposal. Null when agy keeps them.
   */
  private readonly discardedSessions: Map<string, AcpSubprocessLaunchSpec> | null;
  private readonly interactionController: ACPInteractionController;
  private readonly questionRouter: AntigravityQuestionRouter;
  private readonly obsidianWorkspaceToolSession: ObsidianWorkspaceToolSession;
  private readonly state: SessionSnapshotState;

  constructor(
    private readonly host: ProviderRuntimeHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: AntigravityExecutionSessionOptions = {},
  ) {
    const providerState = parseAntigravityProviderState(config.resumeSeed?.providerState);
    this.providerSessionId = config.resumeSeed?.providerSessionId ?? providerState.forkSessionId;
    this.discardedSessions = config.nativePersistence === 'disabled-if-supported'
      || (config.nativePersistence === 'provider-default' && config.lifecycle === 'ephemeral')
      ? new Map() : null;
    this.state = new SessionSnapshotState({
      providerId: this.providerId,
      providerState: { ...providerState },
      readProviderSessionId: () => this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
    });
    this.nativeConversationContextEstablished = Boolean(
      this.providerSessionId && providerState.nativeConversationContextEstablished !== false,
    );
    this.interactionController = new ACPInteractionController({
      describePermissionOption: antigravityPermissionWarning,
      getTurnId: () => this.#interactionTurnId(),
      interactionPort: config.interactionPort,
      presentPermission: request => {
        const name = normalizeAntigravityToolName(readNativeToolName(request) ?? request.toolCall.title ?? 'tool', request.toolCall.rawInput);
        return { description: request.toolCall.title || name, toolName: name };
      },
      sessionInstanceId: this.sessionInstanceId,
    });
    this.questionRouter = new AntigravityQuestionRouter(
      config.interactionPort,
      this.sessionInstanceId,
      () => this.#interactionTurnId(),
      () => this.providerSessionId,
    );
    this.obsidianWorkspaceToolSession = new ObsidianWorkspaceToolSession(
      options.obsidianWorkspaceToolBridge,
      // agy 1.5.26+ otherwise reads the schema file before dispatching through call_mcp_tool.
      { 'antigravity/alwaysLoad': true },
    );
  }

  async previewRewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'conversation',
  ): Promise<ChatRewindResult> {
    return this.#rewind(userMessageId, assistantMessageId, mode, false);
  }

  async rewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode = 'conversation',
    options?: ChatRewindOptions,
  ): Promise<ChatRewindResult> {
    if (options?.automaticWithdrawal) return { canRewind: false, error: t('chat.rewind.targetMissing') };
    return this.#rewind(userMessageId, assistantMessageId, mode, true);
  }

  async #rewind(
    userMessageId: string,
    assistantMessageId: string | undefined,
    mode: ChatRewindMode,
    confirmed: boolean,
  ): Promise<ChatRewindResult> {
    if (mode !== 'conversation') return { canRewind: false, error: t('chat.rewind.conversationOnly') };
    const busy = { canRewind: false, error: t('chat.rewind.busy') };
    const missing = { canRewind: false, error: t('chat.rewind.targetMissing') };
    const sessionId = this.providerSessionId;
    const state = parseAntigravityProviderState(this.state.providerState);
    if (!sessionId || !state.checkpointForks) return missing;
    const idle = () => !this.disposed && !this.active && !this.cancellationFlight
      && !this.#backgroundTurn() && this.providerSessionId === sessionId;
    if (this.rewinding || !idle()) return busy;
    this.rewinding = true;
    try {
      const launch = await resolveAntigravityLaunchSpec(this.host, ['--version'], this.config.vaultWorkingDirectory);
      const root = resolveAntigravityStoreRoot(launch.env);
      if (!root || !supportsAntigravityCheckpoints(await runProcessProbe(launch, 2000))) return missing;
      const resolve = () => resolveAntigravityRewind(
        root, sessionId, state.inheritedHistory ?? [], userMessageId, assistantMessageId,
      );
      const target = await resolve();
      if (!target) return missing;
      if (!idle()) return busy;
      if (!confirmed) return { canRewind: true };

      let child: string | undefined;
      if (target.kind === 'fork') {
        if (!this.options.forkSession) return missing;
        child = await this.options.forkSession(sessionId, target.step);
        const current = await resolve();
        if (current?.kind !== 'fork' || current.digest !== target.digest) return missing;
        if (!idle()) return busy;
      }

      // Keep the source intact until the replacement is ready. Retire only our own loaded process.
      const owner = this.nativeSlot.current;
      if (owner?.loaded?.sessionId === sessionId) await owner.native.closeSession(sessionId);
      if (!idle()) return busy;
      await this.nativeSlot.shutdown();
      if (!idle()) return busy;
      this.latestPolicy = null;
      this.lateWork = { phase: 'idle' };
      if (target.kind === 'fresh') {
        return { canRewind: true, sessionStrategy: 'checkpoint-resume', resumeAtMessageId: null };
      }
      this.providerSessionId = child;
      this.state.setProviderStateValue('inheritedHistory', target.inheritedHistory);
      this.state.setProviderStateValue('forkSessionId', child);
      this.state.deleteProviderStateValue('historySessionId');
      this.#setNativeConversationContextEstablished(true);
      this.#updateSnapshot('idle');
      return { canRewind: true, sessionStrategy: 'preserve-provider-session' };
    } finally {
      this.rewinding = false;
    }
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.rewinding) throw new Error(t('chat.rewind.busy'));
    if (this.disposed) throw new Error('Antigravity execution session is disposed.');
    if (this.active) throw new Error('Antigravity execution session is already executing.');
    const run = new RequestedRunChannel({
      onCancel: source => { void this.#cancelRun(run, source === 'abort-signal' ? 'aborted' : 'cancelled'); },
      sessionInstanceId: this.sessionInstanceId,
    });
    const active: ActiveExecution = {
      abortController: new AbortController(),
      latestPrompt: 0,
      nativeTouched: false,
      providerFailure: null,
      prompts: new Map(),
      request,
      run,
      steers: [],
      toolCallIds: new Set(),
      turn: new ACPRequestedTurn({
        nativeUserMessageId: () => active.promptId,
        onAccept: () => {
          const wasUnpromptedFork = this.state.providerState.forkSessionId !== undefined;
          if (wasUnpromptedFork) this.state.deleteProviderStateValue('forkSessionId');
          if (this.nativeConversationContextEstablished && !wasUnpromptedFork) return;
          this.#setNativeConversationContextEstablished(true);
          this.#updateSnapshot('executing');
          this.#emitCurrentSnapshot();
        },
        run,
        toolStreamAdapter: createAntigravityToolStreamAdapter(toolCallId => this.questionRouter.takeAnswers(toolCallId)),
      }),
    };
    this.active = active;
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    run.attachAbortSignal(request.signal);
    if (!run.isCancellationRequested) void this.#performExecution(active);
    return run;
  }

  /** Cancels the active run, or else stops what agy is doing on its own between runs. */
  cancel(): void {
    if (this.active) {
      this.active.run.cancel();
      return;
    }
    const sessionId = this.providerSessionId;
    if (this.lateWork.phase !== 'replying' || !sessionId) return;
    // agy's cancel stops its own reply and the background tasks and subagents behind it.
    this.nativeSlot.current?.native.cancel(sessionId);
    this.#closeBackground('interrupted', 'stopped');
    if (this.backgroundTasks.clearAll()) this.state.emit({ type: 'background_tasks_changed' });
  }

  getBackgroundTasks(): readonly ProviderBackgroundTask[] {
    return this.disposed ? [] : this.backgroundTasks.list();
  }

  getCommandSnapshot(): readonly SlashCommand[] | undefined {
    const sessionId = this.providerSessionId;
    const commands = sessionId ? this.nativeSlot.current?.commandsBySession.get(sessionId) : undefined;
    return commands?.map(command => ({ ...command }));
  }

  getSnapshot(): ProviderSessionSnapshot {
    return this.state.getSnapshot();
  }

  /** Releasing the idle session would end agy's process, and the work it is still doing with it. */
  blocksIdleRelease(): boolean {
    return this.rewinding || this.lateWork.phase === 'replying' || this.backgroundTasks.hasDaemonTasks();
  }

  getStatus(): ProviderSessionStatus {
    return this.state.status;
  }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    return this.state.onEvent(listener);
  }

  dispose(): Promise<void> {
    if (this.disposalFlight) return this.disposalFlight;
    this.disposed = true;
    this.disposalFlight = (async () => {
      try {
        const active = this.active;
        if (active) await this.#cancelRun(active.run, 'session-disposed');
        if (this.cancellationFlight) await this.cancellationFlight;
        await this.nativeSlot.shutdown();
      } finally {
        this.backgroundTasks.clearAll();
        this.obsidianWorkspaceToolSession.dispose();
        this.interactionController.dispose();
        this.questionRouter.dismissAll('session-disposed');
        this.state.clearListeners();
        this.#updateSnapshot('disposed');
        await Promise.all([...this.discardedSessions ?? []].map(([sessionId, launch]) => deleteAntigravitySession(launch, sessionId)));
      }
    })();
    return this.disposalFlight;
  }

  /**
   * agy steers by accepting another prompt during a running turn: the earlier prompt request
   * resolves at once and the turn continues under the new one. The steer is accepted when that
   * earlier prompt settles, or when the turn it joined completes; it was definitely not handed
   * off only if agy rejects it while the earlier prompt is still running.
   */
  async steer(request: ProviderExecutionRequest): Promise<boolean> {
    const active = this.active;
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    if (
      !active || this.#isCancellationRequested(active) || request.signal.aborted
      || active.latestPrompt === 0 || !owner?.initialized || owner.loaded?.sessionId !== sessionId || !sessionId
    ) return false;
    const previous = active.prompts.get(active.latestPrompt)!;
    const steer: PendingSteer = { applied: false, text: getInputText(request) };
    active.steers.push(steer);
    const index = this.#sendPrompt(active, owner.native, sessionId, buildPromptBlocks(request, owner));
    const ownPrompt = active.prompts.get(index)!.response;
    // agy echoes no steer; it answers the prompt it takes over once the steer joins the turn.
    const pending = new Promise<never>(() => {});
    const handedOff = previous.response.then(
      response => (response.stopReason === 'cancelled' ? pending : 'handoff' as const),
      () => pending,
    );
    try {
      const ownRejection = ownPrompt.then(() => pending);
      const outcome = await Promise.race([handedOff, ownRejection, this.#waitForLatestPrompt(active)]);
      if (outcome === 'handoff') {
        this.#applySteer(active, steer);
        return true;
      }
      if (outcome.stopReason === 'cancelled' && !steer.applied) {
        throw new Error('The Antigravity turn was cancelled before the steer was confirmed.');
      }
      return true;
    } catch (error) {
      const rejectedBeforeHandoff = !steer.applied && !previous.settled
        && await ownPrompt.then(() => false, () => true);
      if (!rejectedBeforeHandoff) throw error;
      active.steers.splice(active.steers.indexOf(steer), 1);
      return false;
    }
  }

  async #performExecution(active: ActiveExecution): Promise<void> {
    if (active.request.toolPolicy.kind === 'allow-list') {
      this.#failUnrecoverable(active, 'Antigravity does not support exact tool allow-lists.');
      return;
    }
    let unsubscribeClose: (() => void) | undefined;
    try {
      active.obsidianWorkspaceToolConnection = await this.obsidianWorkspaceToolSession.activateForTurn(
        active.request.toolPolicy,
      );
      if (this.cancellationFlight) await this.cancellationFlight;
      if (this.#isCancellationRequested(active)) return;
      active.nativeTouched = true;
      const owner = await this.#ensureSession(active);
      if (this.#isCancellationRequested(active)) return;
      await this.#applyConfiguration(owner, active);
      if (this.#isCancellationRequested(active)) return;
      // agy finishes its own reply before it answers a prompt; holding the prompt until that reply settles keeps a
      // fast answer from joining the reply's turn. A pending approval in the reply holds it too, as it holds agy.
      const late = this.#backgroundTurn();
      if (late) {
        await whenAborted(AbortSignal.any([late.signal, active.abortController.signal]));
        if (this.#isCancellationRequested(active)) return;
      }
      const sessionId = this.providerSessionId!;
      const compact = parseCompactCommand(getInputText(active.request));
      if (compact && !this.nativeConversationContextEstablished && active.request.conversationHistory?.length) {
        throw new Error('Send a normal message to restore the native conversation before using /compact.');
      }
      if (this.state.providerState.checkpointForks) {
        const root = resolveAntigravityStoreRoot(owner.native.launch.env);
        const state = parseAntigravityProviderState(this.state.providerState);
        // A warm owner can be ahead of the transcript on disk. Consume its last confirmed boundary once.
        const end = owner.nextPromptStep ?? (root && this.nativeConversationContextEstablished
          ? await readAntigravityTranscriptEnd(root, sessionId).catch(() => null) : null);
        owner.nextPromptStep = undefined;
        const index = !this.nativeConversationContextEstablished ? 0
          : end ?? (state.forkSessionId === sessionId ? state.inheritedHistory?.at(-1)?.endStep : undefined);
        if (index !== undefined) active.promptId = `${sessionId}:${index}:user`;
        if (this.#isCancellationRequested(active)) return;
      }
      active.turn.beginLiveOutput();
      const closed = new Promise<never>((_resolve, reject) => {
        unsubscribeClose = owner.native.onClose(error => reject(new Error('Antigravity transport closed', { cause: error })));
      });
      const blocks = compact
        ? [{ text: `/compact${compact.instructions ? ` ${compact.instructions}` : ''}`, type: 'text' as const }]
        : buildPromptBlocks(active.request, owner, !this.nativeConversationContextEstablished);
      // agy's own reply to an earlier run keeps that run's policy until this prompt reaches agy.
      this.latestPolicy = approvalPolicyOf(active.request);
      active.awaitingCompactReply = compact !== null;
      const promptIndex = this.#sendPrompt(active, owner.native, sessionId, blocks);
      // Consumers treat the first user boundary as the turn's own input; only later ones mark steers.
      active.run.emit({ content: getInputText(active.request), type: 'user_message_started' });
      const response = await Promise.race([closed, this.#waitForLatestPrompt(active)]);
      if (this.#isCancellationRequested(active)) return;
      // Without a subsequent model step, only successful completion confirms an explicit /compact.
      const compacted = compact !== null && response.stopReason === 'end_turn' && active.latestPrompt === promptIndex;
      if (compacted && !active.checkpoint) active.run.emit({ type: 'context_compacted' });
      // Completion confirms steers whose handoff it raced, so they still need their boundary.
      if (response.stopReason !== 'cancelled') {
        for (const steer of active.steers) this.#applySteer(active, steer);
      }
      this.#finishCompleted(active, response, compacted);
    } catch (error) {
      if (this.#isCancellationRequested(active)) return;
      this.#failRecoverable(active, error);
    } finally {
      unsubscribeClose?.();
      this.obsidianWorkspaceToolSession.deactivateTurn();
      // Answers whose tool result never arrived have no consumer once the run ends; a later run owns its own.
      if (!this.active || this.active === active) this.questionRouter.clearAnswers();
      if (this.backgroundTasks.clearTurnScoped()) this.state.emit({ type: 'background_tasks_changed' });
    }
  }

  #sendPrompt(
    active: ActiveExecution,
    native: AntigravityNativeConnection,
    sessionId: string,
    prompt: ACPContentBlock[],
  ): number {
    const index = active.latestPrompt + 1;
    active.latestPrompt = index;
    const response = native.prompt({ prompt, sessionId });
    const record: PromptRecord = { response, settled: false };
    const markSettled = () => { record.settled = true; };
    response.then(markSettled, markSettled);
    active.prompts.set(index, record);
    return index;
  }

  /**
   * Resolves with the response of whichever prompt is latest when it settles. A steer prompt rejected while the
   * prompt it would take over is still running was never handed off, so completion follows that prompt again.
   */
  async #waitForLatestPrompt(active: ActiveExecution): Promise<ACPPromptResponse> {
    for (;;) {
      const index = active.latestPrompt;
      try {
        const response = await active.prompts.get(index)!.response;
        if (index === active.latestPrompt) return response;
      } catch (error) {
        if (index !== active.latestPrompt) continue;
        const previous = Math.max(0, ...[...active.prompts.keys()].filter(key => key < index));
        if (previous === 0 || active.prompts.get(previous)!.settled) throw error;
        active.prompts.delete(index);
        active.latestPrompt = previous;
      }
    }
  }

  /** Without `creation`, any live process can resume an existing session; creation needs the matching agent. */
  async #ensureNative(active: ActiveExecution, creation?: NativeCreation): Promise<NativeOwner> {
    const started = await this.nativeSlot.ensure(
      owner => owner.initialized && owner.native.isAlive() && (!creation || owner.creationAgentName === creation.agentName),
      () => this.#startNative(active, creation?.agentName),
    );
    this.#throwIfCancellationRequested(active);
    return started;
  }

  async #startNative(active: ActiveExecution, creationAgentName: string | undefined): Promise<NativeOwner> {
    const previous = this.nativeSlot.current;
    if (previous) await this.nativeSlot.detach(previous);
    const args = [
      ...ANTIGRAVITY_ACP_ARGS,
      ...(creationAgentName ? ['--agent', creationAgentName] : []),
    ];
    const launch = await resolveAntigravityLaunchSpec(
      this.host,
      args,
      this.config.vaultWorkingDirectory,
    );
    // A run cancelled during CLI lookup must not spawn a process that cancellation then waits on.
    this.#throwIfCancellationRequested(active);
    const native = new AntigravityNativeConnection({
      createElicitation: request => this.#handleElicitation(request),
      launch,
      requestPermission: request => this.#handlePermission(request),
      version: this.host.clientVersion ?? '0.0.0',
    });
    const owner: NativeOwner = {
      commandsBySession: new Map(),
      configOptions: [],
      initialized: false,
      supportsUsageCommand: false,
      loaded: null,
      creationAgentName,
      native,
      unsubscribe: () => {},
    };
    this.nativeSlot.install(owner);
    try {
      const unsubscribeNotifications = native.onNotification(notification => {
        if (this.#isCurrentOwner(owner)) this.#handleNotification(owner, notification);
      });
      // agy can exit between runs, ending its own reply with it.
      const unsubscribeClose = native.onClose(() => {
        if (!this.#isCurrentOwner(owner)) return;
        this.#closeBackground('interrupted');
      });
      owner.unsubscribe = () => {
        unsubscribeNotifications();
        unsubscribeClose();
      };
      const initialized = await native.initialize();
      if (this.disposed || !this.#isCurrentOwner(owner)) throw new AntigravityExecutionCancellationError();
      if (supportsAntigravityCheckpoints(initialized?.agentInfo?.version)) {
        this.state.setProviderStateValue('checkpointForks', true);
      } else if ('checkpointForks' in this.state.providerState) {
        this.state.deleteProviderStateValue('checkpointForks');
      }
      owner.supportsUsageCommand = supportsAntigravityUsageCommand(initialized?.agentInfo?.version);
      owner.initialized = true;
      return owner;
    } catch (error) {
      await this.nativeSlot.detach(owner).catch(() => undefined);
      throw error;
    }
  }

  async #ensureSession(active: ActiveExecution): Promise<NativeOwner> {
    const instructions = active.request.configuration.systemInstructions;
    const isAuxiliary = instructions.kind === 'explicit'
      && (
        instructions.purpose === 'title'
        || instructions.purpose === 'instruction'
        || instructions.purpose === 'inline-edit'
      );
    const isMain = !isAuxiliary;
    const prompt = instructions.kind === 'explicit'
      ? instructions.instructions
      : instructions.kind === 'provider-default'
        ? (
          this.options.buildDefaultPrompt?.(this.config.vaultWorkingDirectory)
          ?? buildSystemPrompt({ vaultPath: this.config.vaultWorkingDirectory })
        )
        : '';
    const effectivePrompt = active.request.toolPolicy.kind === 'passive'
      ? `${prompt}\n\n${PASSIVE_TOOL_INSTRUCTION}` : prompt;
    // Main chat runs on agy's default agent; its prompt is a resume-only append, which agy does not store and each
    // resume replaces, so every resume delivers the current text. Auxiliary sessions keep tool-restricted custom agents.
    const systemPromptAppend = isMain && effectivePrompt.trim()
      ? effectivePrompt
      : undefined;
    let owner: NativeOwner;
    if (this.providerSessionId) {
      // The saved session owns its agent. Restoration must not require or inspect any agent file.
      owner = await this.#ensureNative(active);
      const loaded = owner.loaded;
      if (loaded?.sessionId === this.providerSessionId && loaded.systemPromptAppend === systemPromptAppend) return owner;
    } else if (isMain) {
      owner = await this.#ensureNative(active, { agentName: undefined });
    } else {
      const purpose = instructions.kind === 'explicit' ? instructions.purpose : undefined;
      const name = `claudian-${purpose ?? 'auxiliary'}`;
      const tools = purpose === 'inline-edit' ? ANTIGRAVITY_INLINE_EDIT_TOOLS : [];
      await prepareAntigravityAgentFile(this.config.vaultWorkingDirectory, name, effectivePrompt, tools);
      this.#throwIfCancellationRequested(active);
      owner = await this.#ensureNative(active, { agentName: name });
    }
    const bridge = active.obsidianWorkspaceToolConnection;
    const mcpServers: ACPMCPServer[] = isMain && bridge
      ? [{
        headers: [{ name: 'Authorization', value: `Bearer ${bridge.token}` }],
        name: OBSIDIAN_WORKSPACE_MCP_SERVER_NAME,
        type: 'http',
        url: bridge.endpoint,
      }]
      : [];
    this.#throwIfCancellationRequested(active);
    const request = { cwd: owner.native.launch.cwd, mcpServers };
    const created = this.providerSessionId ? undefined : await owner.native.newSession(request);
    if (created) {
      this.discardedSessions?.set(created.sessionId, owner.native.launch);
      // Publish the recoverable locator before MCP readiness, including when cancellation won the race.
      this.#captureSessionId(created.sessionId);
      this.#setNativeConversationContextEstablished(false);
      this.#emitCurrentSnapshot();
      this.#throwIfCancellationRequested(active);
    }
    // Creation already loads an auxiliary agent's body and tools. Only a main append or custom MCP setup needs a resume.
    let response: ACPResumeSessionResponse | undefined = created;
    if (!response || systemPromptAppend !== undefined || mcpServers.length > 0) {
      try {
        response = await owner.native.resumeSession({
          ...request,
          sessionId: this.providerSessionId!,
          ...(systemPromptAppend === undefined ? {} : { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } }),
        });
      } catch (error) {
        if (created) throw new AntigravitySessionPreparationError(error);
        throw error;
      }
    }
    this.#throwIfCancellationRequested(active);
    this.#captureSessionId(response.sessionId ?? this.providerSessionId!);
    owner.loaded = { sessionId: this.providerSessionId!, systemPromptAppend, models: response.models };
    this.#adoptConfigOptions(owner, response.configOptions, response.models);
    this.#updateSnapshot(this.active ? 'executing' : 'idle');
    this.#emitCurrentSnapshot();
    return owner;
  }

  #captureSessionId(sessionId: string): void {
    this.providerSessionId = sessionId;
    if ('historySessionId' in this.state.providerState) this.state.deleteProviderStateValue('historySessionId');
  }

  async #applyConfiguration(owner: NativeOwner, active: ActiveExecution): Promise<void> {
    const sessionId = this.providerSessionId!;
    const { configuration } = active.request;
    const rawModel = configuration.model ? decodeAntigravityModelId(configuration.model) : null;
    const reasoning = configuration.reasoning?.trim();
    if (rawModel && rawModel !== readAntigravityConfigValue(owner.configOptions, ANTIGRAVITY_MODEL_CONFIG_ID)) {
      const { models } = readAntigravitySessionModels(owner.configOptions, owner.loaded?.models);
      const selected = models.find(model => model.rawId === rawModel);
      if (models.length > 0 && !selected) {
        throw new Error(`Antigravity model "${rawModel}" is not available in this session.`);
      }
      const variant = reasoning && selected?.reasoningEfforts.some(effort => effort.value === reasoning);
      await this.#setConfigOption(
        owner,
        active,
        sessionId,
        ANTIGRAVITY_MODEL_CONFIG_ID,
        variant ? `${rawModel}-${reasoning}` : rawModel,
      );
    }
    // agy offers no thinking level for fixed-effort models (GPT-OSS runs at medium).
    const efforts = readAntigravityThinkingLevels(owner.configOptions);
    if (reasoning && efforts.length > 0) {
      if (!efforts.some(effort => effort.value === reasoning)) {
        throw new Error(`Antigravity does not support thinking level "${reasoning}".`);
      }
      await this.#setConfigOption(owner, active, sessionId, ANTIGRAVITY_REASONING_CONFIG_ID, reasoning);
    }
    await this.#setConfigOption(
      owner, active, sessionId, ANTIGRAVITY_MODE_CONFIG_ID, resolveAntigravityNativeMode(configuration.permissionMode),
    );
  }

  async #setConfigOption(
    owner: NativeOwner,
    active: ActiveExecution,
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    if (readAntigravityConfigValue(owner.configOptions, configId) === value) return;
    const response = await owner.native.setConfigOption({
      configId,
      sessionId,
      type: 'select',
      value,
    });
    this.#throwIfCancellationRequested(active);
    this.#adoptConfigOptions(owner, response.configOptions);
  }

  /** Only session/new and resume responses carry the full model list (`sessionModels`), so only they report it. */
  #adoptConfigOptions(
    owner: NativeOwner,
    configOptions: ACPSessionConfigOption[] | null | undefined,
    sessionModels?: ACPSessionModelState | null,
  ): void {
    if (!configOptions?.length) return;
    owner.configOptions = configOptions;
    if (!sessionModels) return;
    const { currentModelId, models } = readAntigravitySessionModels(configOptions, sessionModels);
    if (models.length > 0) {
      void this.options.modelSink?.mergeLiveModels(models, currentModelId).catch(() => undefined);
    }
  }

  #handlePermission(request: ACPRequestPermissionRequest): Promise<ACPRequestPermissionResponse> {
    if (request.sessionId !== this.providerSessionId) return Promise.resolve(CANCELLED_PERMISSION);
    const background = this.#backgroundFor(request.sessionId);
    if (background) {
      // Fail closed: approvals between runs follow the configuration agy last ran under.
      if (!this.latestPolicy) return Promise.resolve(CANCELLED_PERMISSION);
      return background.holdForRequest(
        this.#decidePermission(request, this.latestPolicy, background.signal),
      ).then(response => {
        if (!grantsPermission(request, response)) background.toolDenied(request.toolCall.toolCallId);
        return response;
      });
    }
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return Promise.resolve(CANCELLED_PERMISSION);
    return this.#decidePermission(request, approvalPolicyOf(active.request), active.abortController.signal);
  }

  #decidePermission(
    request: ACPRequestPermissionRequest,
    { permissionMode, toolPolicy }: ApprovalPolicy,
    signal: AbortSignal,
  ): Promise<ACPRequestPermissionResponse> {
    const policy = toolPolicy.kind;
    if (policy === 'passive') return Promise.resolve(CANCELLED_PERMISSION);
    if (policy === 'read-only') {
      return Promise.resolve(readNativeToolName(request) === 'run_command'
        ? mapACPApprovalDecision('allow', request.options) : CANCELLED_PERMISSION);
    }
    if (policy === 'unrestricted' || shouldAutoApproveAntigravityPermission(permissionMode)) {
      return Promise.resolve(mapACPApprovalDecision('allow', request.options));
    }
    return this.interactionController.requestPermission(request, signal);
  }

  #handleElicitation(request: ACPCreateElicitationRequest): Promise<ACPCreateElicitationResponse> {
    const background = this.#backgroundFor(request.sessionId);
    if (background) return background.holdForRequest(this.questionRouter.handle(request, background.signal));
    const active = this.active;
    if (!active || this.#isCancellationRequested(active)) return Promise.resolve({ action: 'cancel' });
    return this.questionRouter.handle(request, active.abortController.signal);
  }

  #handleNotification(owner: NativeOwner, notification: ACPSessionNotification): void {
    if (notification.update.sessionUpdate === 'available_commands_update') {
      owner.commandsBySession.set(
        notification.sessionId,
        filterAntigravityCommands(normalizeACPAvailableCommands(notification.update.availableCommands)),
      );
      return;
    }
    if (notification.sessionId !== this.providerSessionId) return;
    let update = notification.update as ACPSessionNotification['update'] & { name?: unknown };
    // agy can end a subagent call without cancelling its permission request.
    if (update.sessionUpdate === 'tool_call_update' && (update.status === 'failed' || update.status === 'completed')) {
      this.interactionController.dismissToolCall(notification.sessionId, update.toolCallId);
    }
    switch (update.sessionUpdate) {
      // Claudian emits its own user boundaries and owns conversation titles.
      case 'user_message_chunk':
      case 'session_info_update':
        return;
      default:
        break;
    }
    if (this.lateWork.phase === 'stopped') {
      if (update.sessionUpdate === 'tool_call_update' && !this.active?.toolCallIds.has(update.toolCallId)) return;
      // Only a call a live run accepts is new; one announced while the Stop was under way is among those it ended.
      const active = this.active;
      if (update.sessionUpdate === 'tool_call' && active && !this.#isCancellationRequested(active)) {
        this.lateWork = { phase: 'idle' };
      }
    }
    if (update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
      && update.name === 'run_workflow' && !update.content?.length && update.rawOutput == null) {
      const root = resolveAntigravityStoreRoot(owner.native.launch.env);
      const text = root && readWorkflowOutput(root, notification.sessionId, update.toolCallId);
      if (text) update = { ...update, content: [{ type: 'content', content: { type: 'text', text } }] };
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const storeRoot = resolveAntigravityStoreRoot(owner.native.launch.env) ?? undefined;
      if (this.backgroundTasks.handleUpdate(update, storeRoot)) {
        this.state.emit({ type: 'background_tasks_changed' });
      }
    }
    const background = this.#backgroundFor(
      notification.sessionId,
      ANTIGRAVITY_REPLY_OUTPUT_KINDS.has(update.sessionUpdate),
    );
    let metadata: AcpNormalizedUpdate | undefined;
    if (background) {
      metadata = background.handleUpdate(update);
    } else {
      const active = this.active;
      if (!active || this.#isCancellationRequested(active)) return;
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content;
        if (content.type === 'text' && isAntigravityAccessFailure(content.text)) {
          active.providerFailure = content.text;
          return;
        }
      }
      if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
        const match = /^step-(\d+)$/.exec(update.messageId ?? '');
        const step = match ? Number(match[1]) : -1;
        const previous = active.lastModelStep ?? -1;
        // agy 1.5.25 omits messageId. Check the native log once at the first reply after /compact.
        const unnumberedReply = !update.messageId && active.awaitingCompactReply && active.latestPrompt === 1;
        active.awaitingCompactReply = false;
        if (unnumberedReply || (Number.isSafeInteger(step) && step > previous)) {
          if (!unnumberedReply) active.lastModelStep = step;
          const root = resolveAntigravityStoreRoot(owner.native.launch.env);
          const before = unnumberedReply ? Number.MAX_SAFE_INTEGER : step;
          if (root && hasAntigravityCheckpoint(root, notification.sessionId, previous, before)) {
            active.turn.accept();
            active.checkpoint = { priorUsage: active.turn.contextUsage };
            active.run.emit({ type: 'context_compacted' });
          }
        }
      }
      // agy assigns ids to model calls. Keep one ACP reply and publish its final step on completion.
      if (this.state.providerState.checkpointForks && (update.sessionUpdate === 'agent_message_chunk'
        || update.sessionUpdate === 'agent_thought_chunk')) {
        if (update.sessionUpdate === 'agent_message_chunk') active.replyStep = update.messageId ?? undefined;
        update = { ...update, messageId: undefined };
      }
      metadata = active.turn.handleUpdate(presentAntigravityUpdate(active.toolCallIds, update));
    }
    if (metadata?.type === 'config_options') this.#adoptConfigOptions(owner, metadata.configOptions);
  }

  #applySteer(active: ActiveExecution, steer: PendingSteer): void {
    if (steer.applied) return;
    steer.applied = true;
    active.run.emit({ content: steer.text, type: 'user_message_started' });
  }

  /**
   * The open background turn, or, when `open` is set, a new one for main-agent work agy starts while no run is active.
   * Auxiliary sessions never have one: their policies depend on Claudian denying what agy asks outside a run.
   */
  #backgroundFor(sessionId: string, open = true): AntigravityBackgroundTurn | null {
    const current = this.#backgroundTurn();
    if (current) return current;
    if (!open) return null;
    if (this.active) {
      this.#reportCompletionDrop('run-active');
      return null;
    }
    if (this.disposed) {
      this.#reportCompletionDrop('session-disposed');
      return null;
    }
    if (sessionId !== this.providerSessionId) {
      this.#reportCompletionDrop('foreign-session');
      return null;
    }
    if (this.nativeSlot.current?.loaded?.systemPromptAppend === undefined) {
      this.#reportCompletionDrop('auxiliary-session');
      return null;
    }
    this.nativeSlot.current.nextPromptStep = undefined;
    const background = new AntigravityBackgroundTurn({
      notify: event => this.state.notify(event),
      onSettled: () => this.#closeBackground('completed'),
      onCompletionDropped: cause => this.#reportCompletionDrop(cause),
      providerSessionId: this.providerSessionId,
      sessionInstanceId: this.sessionInstanceId,
      takeAnswers: toolCallId => this.questionRouter.takeAnswers(toolCallId),
    });
    this.lateWork = { phase: 'replying', turn: background };
    // The requested run deactivated its per-turn Obsidian workspace authorization when it ended. agy's own reply
    // may still call those tools, so authorize the latest run's policy until this background turn closes.
    void this.obsidianWorkspaceToolSession.activateForTurn(
      this.latestPolicy?.toolPolicy ?? { kind: 'passive' },
    ).then(() => {
      if (this.#backgroundTurn() === background || this.active) return;
      this.obsidianWorkspaceToolSession.deactivateTurn();
    }).catch(() => undefined);
    this.#updateSnapshot('executing');
    this.#emitCurrentSnapshot();
    return background;
  }

  #closeBackground(
    reason: 'completed' | 'interrupted',
    next: 'idle' | 'stopped' = 'idle',
  ): void {
    const background = this.#backgroundTurn();
    if (!background) return;
    this.lateWork = { phase: next };
    background.close(reason);
    // A run holding its prompt for this reply keeps the session executing.
    if (this.active || this.disposed) return;
    if (!this.active) this.obsidianWorkspaceToolSession.deactivateTurn();
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
  }

  #backgroundTurn(): AntigravityBackgroundTurn | null {
    return this.lateWork.phase === 'replying' ? this.lateWork.turn : null;
  }

  #reportCompletionDrop(cause: BackgroundTurnCompletionDropCause): void {
    const turn = this.#backgroundTurn();
    this.options.onBackgroundTurnCompletionDropped?.({
      cause,
      providerId: this.providerId,
      sessionInstanceId: this.sessionInstanceId,
      ...(turn ? { turnId: turn.turnId } : {}),
    });
  }

  #interactionTurnId(): string | null {
    return this.#backgroundTurn()?.turnId ?? this.active?.run.turnId ?? null;
  }

  #finishCompleted(active: ActiveExecution, response: ACPPromptResponse, compacted: boolean): void {
    if (active.providerFailure) {
      this.#failRecoverable(active, new Error(active.providerFailure));
      return;
    }
    const owner = this.nativeSlot.current;
    if (owner && active.replyStep && response.stopReason === 'end_turn' && !compacted) {
      const step = /^step-(\d+)$/.exec(active.replyStep);
      if (step && Number.isSafeInteger(Number(step[1]) + 1)) owner.nextPromptStep = Number(step[1]) + 1;
    }
    // A successful response proves acceptance even when agy streamed no output for it.
    active.turn.accept();
    // The response sums every model call in the turn; agy's latest usage_update measures the context. A
    // compaction's report measures the summarizing call over the old context, so it stays unmeasured until the
    // next call. Distinguish this gap from a measured empty context.
    const contextUsage = active.turn.contextUsage;
    const stale = active.checkpoint ? contextUsage === active.checkpoint.priorUsage : compacted;
    if (response.usage || stale) {
      const model = active.request.configuration.model
        ? decodeAntigravityModelId(active.request.configuration.model) ?? undefined
        : undefined;
      const usage = buildACPUsageInfo({
        contextWindow: { size: contextUsage?.size ?? 0, used: stale ? 0 : contextUsage?.used ?? 0 },
        model,
        promptUsage: response.usage,
      });
      if (usage && stale) usage.contextPendingAfterCompaction = true;
      if (usage) active.run.emit({ type: 'usage_updated', usage });
    }
    this.#updateSnapshot('idle');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      ...(active.replyStep && response.stopReason === 'end_turn' ? { nativeAssistantId: active.replyStep } : {}),
      providerPayload: response,
      reason: response.stopReason === 'max_tokens' ? 'max-tokens' : response.stopReason === 'end_turn' ? 'completed' : 'provider-ended',
      type: 'turn_completed',
    });
  }

  #failUnrecoverable(active: ActiveExecution, message: string): void {
    this.#updateSnapshot('invalidated', { message, reason: 'configuration-changed', recoverable: false });
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, { category: 'configuration', message, recoverable: false, type: 'execution_error' });
  }

  #failRecoverable(active: ActiveExecution, error: unknown): void {
    const message = describeError(error);
    const category = classifyError(error);
    this.#updateSnapshot('invalidated', {
      message,
      reason: category === 'provider-session-missing'
        ? 'provider-session-missing'
        : category === 'transport' ? 'transport-closed' : 'provider-error',
      recoverable: true,
    });
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    this.#endRun(active, {
      category,
      message,
      recoverable: true,
      type: 'execution_error',
    });
  }

  async #cancelRun(run: RequestedRunChannel, reason: string): Promise<void> {
    const active = this.active;
    if (!active || active.run !== run || run.isTerminal) return;
    if (this.cancellationFlight) return this.cancellationFlight;
    this.#updateSnapshot('cancelling');
    this.#emitCurrentSnapshot();
    active.abortController.abort();
    // agy's cancel also stops what it was doing between prompts.
    this.#closeBackground('interrupted');
    this.interactionController.dismissAll('cancelled');
    this.questionRouter.dismissAll('cancelled');
    const owner = this.nativeSlot.current;
    const sessionId = this.providerSessionId;
    this.cancellationFlight = (async () => {
      try {
        const latest = active.prompts.get(active.latestPrompt)?.response;
        if (owner && sessionId && latest) {
          // agy reports the calls its cancel ended after the prompt settles; they belong to this turn.
          this.lateWork = { phase: 'stopped' };
          owner.native.cancel(sessionId);
          // agy settles a cancelled prompt at once; a process that does not is replaced.
          const settled = await settleWithin(latest, CANCEL_SETTLE_TIMEOUT_MS);
          if (!settled) await this.nativeSlot.shutdown();
          // An answered prompt reached agy, even one cancelled before any output (agy echoes no prompt).
          else if (await latest.then(() => true, () => false)) active.turn.accept();
        } else if (active.nativeTouched) {
          // Startup, resume or configuration was interrupted; its native outcome is unknown.
          await this.nativeSlot.shutdown();
        }
      } catch {
        // Teardown failure cannot replace the already-requested cancellation terminal.
      } finally {
        if (!this.disposed) {
          this.#updateSnapshot('idle');
          this.#emitCurrentSnapshot();
        }
        this.#endRun(active, { reason, type: 'cancelled' });
      }
    })().finally(() => { this.cancellationFlight = null; });
    return this.cancellationFlight;
  }

  /** The one way a run ends: its terminal event, its turn's disposal, and release of the session slot. */
  #endRun(active: ActiveExecution, terminal: Parameters<RequestedRunChannel['finish']>[0]): void {
    active.run.finish(terminal);
    active.turn.dispose();
    if (this.active === active) this.active = null;
  }

  #isCancellationRequested(active: ActiveExecution): boolean {
    return this.disposed || active.run.isCancellationRequested || this.active !== active || active.run.isTerminal;
  }

  #throwIfCancellationRequested(active: ActiveExecution): void {
    if (this.#isCancellationRequested(active)) throw new AntigravityExecutionCancellationError();
  }

  #isCurrentOwner(owner: NativeOwner): boolean {
    return !this.disposed && this.nativeSlot.isCurrent(owner);
  }

  #setNativeConversationContextEstablished(established: boolean): void {
    this.nativeConversationContextEstablished = established;
    this.state.setProviderStateValue('nativeConversationContextEstablished', established);
  }

  #updateSnapshot(status: ProviderSessionStatus, invalidation?: ProviderSessionInvalidation): void {
    if (status === 'invalidated') this.state.invalidate(invalidation!);
    else this.state.setStatus(status);
  }

  #emitCurrentSnapshot(): void {
    const active = this.active;
    const event = { snapshot: this.state.getSnapshot(), type: 'session_state_changed' as const };
    if (active && !active.run.isTerminal) {
      active.run.emit(event);
      return;
    }
    this.state.emit(event);
  }
}

class AntigravitySessionPreparationError extends Error {
  constructor(cause: unknown) {
    super(`Could not prepare the new Antigravity session: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

class AntigravityExecutionCancellationError extends Error {
  constructor() {
    super('Antigravity execution was cancelled.');
    this.name = 'AntigravityExecutionCancellationError';
  }
}

function readNativeToolName(request: ACPRequestPermissionRequest): string | undefined {
  const name = (request.toolCall as { name?: unknown }).name;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return signal.aborted
    ? Promise.resolve()
    : new Promise(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); });
}

function approvalPolicyOf(request: ProviderExecutionRequest): ApprovalPolicy {
  return { permissionMode: request.configuration.permissionMode, toolPolicy: request.toolPolicy };
}

function grantsPermission(
  request: ACPRequestPermissionRequest,
  response: ACPRequestPermissionResponse,
): boolean {
  const { outcome } = response;
  return outcome.outcome === 'selected'
    && request.options.some(option => option.optionId === outcome.optionId && option.kind.startsWith('allow'));
}

function getInputText(request: ProviderExecutionRequest): string {
  return request.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function buildPromptBlocks(
  request: ProviderExecutionRequest,
  owner: NativeOwner,
  replayConversationHistory = false,
): ACPContentBlock[] {
  const blocks: ACPContentBlock[] = [];
  let text = getInputText(request);
  // agy treats /usage with appended note context or replayed history as a model prompt.
  if (owner.supportsUsageCommand && text.trim() === '/usage') {
    return [{ type: 'text', text: '/usage' }];
  }
  const context = request.context;
  if (context?.currentNote) text = appendCurrentNote(text, context.currentNote.path);
  if (context?.editorSelection && context.editorSelection.mode !== 'none') {
    text = appendEditorContext(text, context.editorSelection);
  }
  if (context?.browserSelection) text = appendBrowserContext(text, context.browserSelection);
  if (context?.canvasSelection) text = appendCanvasContext(text, context.canvasSelection);
  if (context?.contextFiles?.length) text = appendContextFiles(text, [...context.contextFiles]);
  if (context?.externalContextPaths?.length) text = appendContextFiles(text, [...context.externalContextPaths]);
  if (replayConversationHistory && request.conversationHistory?.length) {
    const history = [...request.conversationHistory] as ChatMessage[];
    const compiled = compileHistoryContext(history, DEFAULT_HISTORY_REPLAY_BUDGET);
    reportHistoryReplay(request, compiled.stats);
    text = buildPromptWithHistoryContext(compiled.text, text, text, history);
  }
  if (text) blocks.push({ text, type: 'text' });
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({ data: block.image.data, mimeType: block.image.mediaType, type: 'image' });
    }
  }
  return blocks;
}

function parseCompactCommand(rawText: string): { instructions: string } | null {
  const match = /^\/compact(?:\s+([\s\S]*))?$/iu.exec(rawText.trim());
  return match ? { instructions: match[1]?.trim() ?? '' } : null;
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: number | undefined;
  const timeout = new Promise<false>(resolve => { timer = window.setTimeout(() => resolve(false), timeoutMs); });
  try {
    return await Promise.race([promise.then(() => true, () => true), timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/eligibility|not eligible|not currently available in your location/i.test(message)) {
    return `${message}\nAntigravity is not available for this account's location.`;
  }
  if (/license|#3501/i.test(message)) {
    return `${message}\nSign in with an account that has access to Antigravity.`;
  }
  return /auth|sign[ -]?in|log[ -]?in|credential/i.test(message)
    ? `${message}\nSign in by running \`agy acp --login\` in a terminal.`
    : message;
}

function classifyError(
  error: unknown,
): 'authentication' | 'configuration' | 'provider-session-missing' | 'transport' | 'unknown' {
  if (error instanceof AntigravitySessionPreparationError) return 'unknown';
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  if (/auth|sign[ -]?in|log[ -]?in|credential|license|#3501|eligibility|not eligible|location/.test(message)) return 'authentication';
  if (message.includes('failed to read session')
    || (message.includes('session') && (message.includes('not found') || message.includes('missing')))) {
    return 'provider-session-missing';
  }
  if (message.includes('transport') || message.includes('closed')) return 'transport';
  if (message.includes('model') || message.includes('thinking level') || message.includes('config')) return 'configuration';
  return 'unknown';
}
