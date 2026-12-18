import { randomUUID } from 'node:crypto';

import type {
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderExecutionRun,
  ProviderExecutionSession,
  ProviderRequestedEventScope,
  ProviderSessionConfig,
  ProviderSessionEvent,
  ProviderSessionSnapshot,
  ProviderSessionStatus,
} from '@/core/execution';
import { reportResolvedTurnPrompt } from '@/core/execution';
import { buildHostCliEnvironment } from '@/core/providers/cli/HostCliLifecycleAdapter';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import { TOOL_EDIT, TOOL_WRITE } from '@/core/tools/toolNames';
import type { ChatMessage, SlashCommand, UsageInfo } from '@/core/types';
import type { SDKToolUseResult } from '@/core/types/diff';
import { t } from '@/i18n/i18n';
import {
  type AcpContentBlock,
  AcpExecutionEventNormalizer,
  type AcpRequestPermissionRequest,
  type AcpSessionNotification,
  type AcpUsage,
  type AcpUsageUpdate,
  buildAcpUsageInfo,
  extractAcpDiffToolUseResult,
} from '@/providers/acp';
import { normalizeAcpAvailableCommands } from '@/providers/acp/AcpSessionUpdateNormalizer';

import { loadHermesSessionMessages } from '../history/HermesHistoryStore';
import { captureHermesWriteDiff, HERMES_WRITE_DIFF_HISTORY_KEY, type HermesWriteDiffEntry, readHermesWriteDiffEntries } from '../history/HermesWriteDiffHistory';
import { decodeHermesModelId } from '../models';
import { buildHermesPrompt } from '../prompt/HermesPrompt';
export { buildHermesPrompt } from '../prompt/HermesPrompt';
import {
  DefaultHermesAcpSessionKernel,
  type HermesAcpSessionKernel,
  type HermesAcpSessionKernelOptions,
} from './HermesAcpSessionKernel';

class EventQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private closed = false;
  private values: T[] = [];
  private waiters: Array<(result: IteratorResult<T>) => void> = [];

  constructor(private readonly onReturn: () => void) {}

  [Symbol.asyncIterator](): AsyncIterator<T> { return this; }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ done: false, value });
    if (this.closed) return Promise.resolve({ done: true, value: undefined });
    return new Promise(resolve => this.waiters.push(resolve));
  }

  return(): Promise<IteratorResult<T>> {
    if (!this.closed) this.onReturn();
    return Promise.resolve({ done: true, value: undefined });
  }

  push(value: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value });
    else this.values.push(value);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter({ done: true, value: undefined });
  }
}

class HermesExecutionRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly startedAt = Date.now();
  readonly queue: EventQueue<ProviderExecutionEvent>;
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  terminal = false;
  accepted = false;
  readonly pendingTools = new Map<string, { kind: 'main' }>();
  readonly unresolvedTools = new Map<string, { name: 'read_file' | 'write_file' | 'patch' | 'terminal'; value: string }>();
  readonly writeDiffs = new Map<string, SDKToolUseResult>();
  readonly writeCandidates = new Map<string, { path: string; initialDiff?: SDKToolUseResult; rejected?: boolean }>();
  readonly approvedWriteDiffs: Array<{ path: string; diff: SDKToolUseResult }> = [];
  private sequence = 0;

  constructor(private readonly cancelRun: () => void) {
    this.queue = new EventQueue(() => this.cancel());
    this.events = this.queue;
  }

  cancel(): void { if (!this.terminal) this.cancelRun(); }

  scope(): ProviderRequestedEventScope {
    return {
      executionId: this.executionId,
      kind: 'requested',
      sequence: ++this.sequence,
      sessionInstanceId: this.sessionInstanceId,
      turnId: this.turnId,
    };
  }

  get sessionInstanceId(): string { return this._sessionInstanceId; }
  setSessionInstanceId(value: string): void { this._sessionInstanceId = value; }
  finish(event: ProviderExecutionEvent): void {
    if (this.terminal) return;
    this.terminal = true;
    this.queue.push(event);
    this.queue.close();
  }

  private _sessionInstanceId = '';
}

export interface HermesExecutionSessionOptions {
  readonly createKernel?: (options: HermesAcpSessionKernelOptions) => HermesAcpSessionKernel;
  readonly commandCatalog?: { setCommandSnapshot(commands: SlashCommand[]): void };
  readonly loadNativeHistory?: typeof loadHermesSessionMessages;
}

export class HermesExecutionSession implements ProviderExecutionSession {
  readonly providerId = 'hermes' as const;
  readonly sessionInstanceId = randomUUID();
  private readonly createKernel: (options: HermesAcpSessionKernelOptions) => HermesAcpSessionKernel;
  private readonly listeners = new Set<(event: ProviderSessionEvent) => void>();
  private kernel: HermesAcpSessionKernel | null = null;
  private nativeSessionId: string | null;
  private nativeSession: Awaited<ReturnType<HermesAcpSessionKernel['openSession']>> | null = null;
  private appliedModel: string | null = null;
  private appliedMode: string | null = null;
  private activeRun: HermesExecutionRun | null = null;
  private snapshot: ProviderSessionSnapshot;
  private snapshotRevision = 0;
  private writeDiffHistory?: { sessionId: string; entries: HermesWriteDiffEntry[] };
  private lastUsage: UsageInfo | null = null;
  private disposed = false;
  private openingSession = false;
  private pendingCommands = new Map<string, SlashCommand[]>();

  constructor(
    private readonly plugin: ProviderWorkerHost,
    private readonly config: ProviderSessionConfig,
    private readonly options: HermesExecutionSessionOptions = {},
  ) {
    this.createKernel = options.createKernel ?? (kernelOptions => new DefaultHermesAcpSessionKernel(kernelOptions));
    const forkSessionId = config.resumeSeed?.providerState?.sessionId;
    this.nativeSessionId = config.resumeSeed?.providerSessionId
      ?? (typeof forkSessionId === 'string' && forkSessionId.trim() ? forkSessionId : null);
    if (this.nativeSessionId) {
      const entries = readHermesWriteDiffEntries(config.resumeSeed?.providerState, this.nativeSessionId);
      if (entries.length) this.writeDiffHistory = { sessionId: this.nativeSessionId, entries };
    }
    this.snapshot = this.makeSnapshot('idle');
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('Hermes execution session is disposed');
    if (this.activeRun) throw new Error('Hermes execution session already has an active run');
    const run = new HermesExecutionRun(() => this.cancelRun(run));
    run.setSessionInstanceId(this.sessionInstanceId);
    this.activeRun = run;
    void this.startRun(run, request);
    return run;
  }

  cancel(): void { this.activeRun?.cancel(); }

  getSnapshot(): ProviderSessionSnapshot { return this.snapshot; }
  getStatus(): ProviderSessionStatus { return this.snapshot.status; }

  onEvent(listener: (event: ProviderSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeRun) this.closePendingTools(this.activeRun, true);
    this.activeRun?.finish({ reason: 'session-disposed', scope: this.activeRun.scope(), type: 'cancelled' });
    this.activeRun = null;
    this.snapshot = this.makeSnapshot('disposed');
    await this.kernel?.dispose();
    this.kernel = null;
    this.nativeSession = null;
    this.appliedModel = null;
    this.appliedMode = null;
    this.listeners.clear();
  }

  private async startRun(run: HermesExecutionRun, request: ProviderExecutionRequest): Promise<void> {
    try {
      if (request.toolPolicy && request.toolPolicy.kind !== 'provider-default') {
        this.rejectRun(run, t('settings.hermes.toolPolicyUnsupported'));
        return;
      }
      if (request.configuration.systemInstructions?.kind === 'explicit') {
        this.rejectRun(run, t('settings.hermes.customSystemPromptUnsupported'));
        return;
      }
      const inputText = request.input.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
      if (/^\/compact(?:\s|$)/iu.test(inputText) && !request.input.some(block => block.type === 'image' && block.image.data)) {
        this.rejectRun(run, t('settings.hermes.compactUnsupported'));
        return;
      }
      if (/^\/(?:reset|model|steer|queue)(?:\s|$)/iu.test(inputText) && !request.input.some(block => block.type === 'image' && block.image.data)) {
        this.rejectRun(run, t('settings.hermes.nativeControlUnsupported'));
        return;
      }
      let kernel = this.kernel;
      if (!kernel) {
        kernel = this.createKernel({
          config: this.config,
          getActiveTurnId: () => this.activeRun?.turnId ?? null,
          onApprovedEditPreview: request => {
            if (this.kernel === kernel && this.activeRun) this.captureApprovedWrite(this.activeRun, request);
          },
          onClosed: error => {
            const activeRun = this.activeRun;
            if (this.kernel !== kernel) return;
            if (activeRun) this.failRun(activeRun, error);
            else {
              this.kernel = null;
              this.nativeSession = null;
              this.appliedModel = null;
              this.appliedMode = null;
              void kernel?.dispose().catch(() => undefined);
            }
          },
          onNotification: notification => {
            const activeRun = this.activeRun;
            if (this.kernel === kernel && activeRun) {
              if (notification.update.sessionUpdate === 'available_commands_update') {
                const commands = normalizeAcpAvailableCommands(notification.update.availableCommands);
                if (this.openingSession) this.pendingCommands.set(notification.sessionId, commands);
                else if (notification.sessionId === this.nativeSessionId) this.options.commandCatalog?.setCommandSnapshot(commands);
              }
              this.handleNotification(activeRun, notification);
            }
          },
          plugin: this.plugin,
          sessionInstanceId: this.sessionInstanceId,
        });
        this.kernel = kernel;
        await kernel.connect();
      }
      if (run.terminal || this.disposed) return;
      let native = this.nativeSession;
      if (!native) {
        this.openingSession = true;
        this.pendingCommands.clear();
        try { native = await kernel.openSession(this.nativeSessionId ?? undefined); }
        finally { this.openingSession = false; }
        if (run.terminal || this.disposed) return;
        this.nativeSessionId = native.sessionId;
        this.nativeSession = native;
        this.appliedModel = native.models?.currentModelId ?? null;
        const commands = this.pendingCommands.get(native.sessionId);
        this.pendingCommands.clear();
        if (commands) this.options.commandCatalog?.setCommandSnapshot(commands);
      }
      await this.applyConfiguration(kernel, native, request, run);
      if (run.terminal || this.disposed) return;
      this.snapshot = this.makeSnapshot('executing');
      this.emitSnapshot(run);
      const normalizer = new AcpExecutionEventNormalizer({
        mapUsage: usage => buildHermesUsageInfo(
          usage,
          decodeHermesModelId(request.configuration.model ?? '') ?? undefined,
        ),
        scope: {
          executionId: run.executionId,
          kind: 'requested',
          sessionInstanceId: this.sessionInstanceId,
          turnId: run.turnId,
        },
      });
      this.normalizers.set(run, normalizer);
      const selectedModel = decodeHermesModelId(request.configuration.model ?? '')
          ?? undefined;
      if (this.lastUsage && selectedModel && this.lastUsage.model && this.lastUsage.model !== selectedModel) {
        const contextWindow = 200_000;
        this.lastUsage = { ...this.lastUsage, model: selectedModel, contextWindow, contextWindowIsAuthoritative: false,
          percentage: Math.min(100, Math.max(0, this.lastUsage.contextTokens / contextWindow * 100)) };
        run.queue.push({ scope: run.scope(), type: 'usage_updated', usage: this.lastUsage });
      }
      if (!this.lastUsage) {
        const initialUsage = buildInitialHermesUsageInfo(selectedModel);
        this.lastUsage = initialUsage;
        run.queue.push({
          scope: run.scope(),
          type: 'usage_updated',
          usage: initialUsage,
        });
      }
      const prompt = buildHermesPrompt(request);
      reportResolvedTurnPrompt(request, getTextCharacters(prompt));
      const response = await kernel.prompt({
        prompt,
        sessionId: native.sessionId,
      });
      if (run.terminal) return;
      if (response.stopReason === 'refusal' && !run.accepted) {
        throw new Error(t('settings.hermes.emptyRefusal'));
      }
      this.closePendingTools(run, response.stopReason === 'cancelled');
      if (response.stopReason === 'cancelled') {
        this.snapshot = this.makeSnapshot('idle');
        this.emitSnapshot(run);
        run.finish({ reason: 'cancelled', scope: run.scope(), type: 'cancelled' });
        this.activeRun = null;
        return;
      }
      await this.recoverToolResults(run, request, native.sessionId);
      if (run.terminal || this.disposed) return;
      if (response.usage) {
        const usage = buildHermesPromptUsageInfo(
          response.usage,
          decodeHermesModelId(request.configuration.model ?? '') ?? undefined,
          this.lastUsage?.contextWindow,
        );
        if (usage) {
          this.lastUsage = usage;
          run.queue.push({ scope: run.scope(), type: 'usage_updated', usage });
        }
      }
      this.acceptRun(run, response.userMessageId ?? undefined);
      this.snapshot = this.makeSnapshot('idle');
      this.emitSnapshot(run);
      run.finish({ reason: 'completed', scope: run.scope(), type: 'turn_completed' });
      this.activeRun = null;
    } catch (error) {
      this.failRun(run, error);
    }
  }

  private readonly normalizers = new WeakMap<HermesExecutionRun, AcpExecutionEventNormalizer>();

  private async applyConfiguration(
    kernel: HermesAcpSessionKernel,
    native: Awaited<ReturnType<HermesAcpSessionKernel['openSession']>>,
    request: ProviderExecutionRequest,
    run: HermesExecutionRun,
  ): Promise<void> {
    const modelId = request.configuration.model
      ? decodeHermesModelId(request.configuration.model)
      : null;
    if (!modelId) throw new Error('Select an enabled Hermes model before sending a message.');
    if (this.appliedModel !== modelId) {
      await kernel.setModel({ modelId, sessionId: native.sessionId });
      if (run.terminal || this.disposed || this.kernel !== kernel) return;
      this.appliedModel = modelId;
    }
    if (run.terminal || this.disposed) return;
    const requestedMode = request.configuration.permissionMode;
    const modeId = requestedMode === 'accept_edits' || requestedMode === 'dont_ask' ? requestedMode : 'default';
    if (this.appliedMode !== modeId) {
      await kernel.setMode({ modeId, sessionId: native.sessionId });
      if (run.terminal || this.disposed || this.kernel !== kernel) return;
      this.appliedMode = modeId;
    }
  }

  private handleNotification(run: HermesExecutionRun, notification: AcpSessionNotification): void {
    if (run.terminal || notification.sessionId !== this.nativeSessionId) return;
    // Session loading can replay old messages before this turn has been sent.
    const normalizer = this.normalizers.get(run);
    if (!normalizer) return;
    if ((notification.update.sessionUpdate === 'tool_call' || notification.update.sessionUpdate === 'tool_call_update')
      && notification.update.content) {
      const diff = extractAcpDiffToolUseResult(notification.update.content);
      if (diff) run.writeDiffs.set(notification.update.toolCallId, diff);
    }
    if (notification.update.sessionUpdate === 'tool_call'
      || notification.update.sessionUpdate === 'agent_message_chunk'
      || notification.update.sessionUpdate === 'agent_thought_chunk') this.acceptRun(run);
    // Hermes emits model text and reasoning in the next iteration, after its tool
    // batch has returned. Some versions omit the corresponding ACP completion.
    if (notification.update.sessionUpdate === 'agent_message_chunk'
      || notification.update.sessionUpdate === 'agent_thought_chunk') this.closePendingTools(run);
    const result = normalizer.normalize(notification.update);
    for (const event of result?.events ?? []) {
      if (event.type === 'tool_started' && event.toolScope.kind === 'main') {
        run.pendingTools.set(event.toolCallId, event.toolScope);
        if (event.name.startsWith('read: ')) run.unresolvedTools.set(event.toolCallId, { name: 'read_file', value: event.name.slice('read: '.length) });
        if (event.name.startsWith('write: ') && notification.update.sessionUpdate === 'tool_call' && notification.update.kind === 'edit'
          && (event.input.path === undefined || event.input.path === event.name.slice('write: '.length))) {
          run.unresolvedTools.set(event.toolCallId, { name: 'write_file', value: event.name.slice('write: '.length) });
        }
        if (event.name.startsWith('patch (replace): ') && notification.update.sessionUpdate === 'tool_call' && notification.update.kind === 'edit'
          && (event.input.path === undefined || event.input.path === event.name.slice('patch (replace): '.length))) {
          run.unresolvedTools.set(event.toolCallId, { name: 'patch', value: event.name.slice('patch (replace): '.length) });
        }
        if (event.name.startsWith('terminal: ')) {
          const command = event.name.slice('terminal: '.length);
          if (command.length <= 80 && !command.endsWith('...')) run.unresolvedTools.set(event.toolCallId, { name: 'terminal', value: command });
        }
      }
      if (event.type === 'tool_completed') {
        run.pendingTools.delete(event.toolCallId);
        run.unresolvedTools.delete(event.toolCallId);
        const candidate = run.writeCandidates.get(event.toolCallId);
        if (candidate && (event.isError || event.isBlocked)) candidate.rejected = true;
      }
      if (event.type === 'usage_updated') {
        this.lastUsage = event.usage;
      }
      if (event.type === 'tool_started' && event.name.startsWith('write: ') && notification.update.sessionUpdate === 'tool_call'
        && notification.update.kind === 'edit' && !!event.name.slice('write: '.length).trim() && event.name.slice('write: '.length).trim() !== '?'
        && (event.input.path === undefined || event.input.path === event.name.slice('write: '.length))) {
        const filePath = event.name.slice('write: '.length);
        const preview = run.writeDiffs.get(event.toolCallId);
        if (event.toolScope.kind === 'main') {
          run.writeCandidates.set(event.toolCallId, { path: filePath, initialDiff: preview && { ...preview, oldText: preview.oldText ?? '' } });
        }
        run.queue.push({ ...event, name: TOOL_WRITE, input: { file_path: filePath },
          providerPayload: { ...event.providerPayload, rawName: 'write_file', rawInput: event.input }, scope: run.scope() });
      } else if (event.type === 'tool_started' && event.name.startsWith('patch (replace): ') && notification.update.sessionUpdate === 'tool_call'
        && notification.update.kind === 'edit' && !!event.name.slice('patch (replace): '.length).trim()
        && event.name.slice('patch (replace): '.length).trim() !== '?'
        && (event.input.path === undefined || event.input.path === event.name.slice('patch (replace): '.length))
        && (event.input.mode === undefined || event.input.mode === 'replace')) {
        const filePath = event.name.slice('patch (replace): '.length);
        run.queue.push({ ...event, name: TOOL_EDIT, input: { file_path: filePath },
          providerPayload: { ...event.providerPayload, rawName: 'patch', rawInput: event.input }, scope: run.scope() });
      } else run.queue.push({ ...event, scope: run.scope() });
    }
  }

  private acceptRun(run: HermesExecutionRun, nativeUserMessageId?: string): void {
    if (run.accepted && !nativeUserMessageId) return;
    run.accepted = true;
    run.queue.push({ accepted: true, nativeUserMessageId, scope: run.scope(), type: 'turn_started' });
  }

  private captureApprovedWrite(run: HermesExecutionRun, request: AcpRequestPermissionRequest): void {
    if (run.terminal || !this.normalizers.has(run) || request.sessionId !== this.nativeSessionId || request.toolCall.kind !== 'edit') return;
    const raw = request.toolCall.rawInput;
    if (!raw || typeof raw !== 'object' || !('tool' in raw) || raw.tool !== 'write_file' || !('arguments' in raw)) return;
    const args = raw.arguments;
    if (!args || typeof args !== 'object' || !('path' in args) || typeof args.path !== 'string' || !('content' in args) || typeof args.content !== 'string') return;
    const diff = extractAcpDiffToolUseResult(request.toolCall.content);
    if (diff && diff.newText === args.content) run.approvedWriteDiffs.push({ path: args.path, diff: { ...diff, oldText: diff.oldText ?? '' } });
  }

  private async recoverToolResults(run: HermesExecutionRun, request: ProviderExecutionRequest, sessionId: string): Promise<void> {
    if (!run.unresolvedTools.size && (!run.writeCandidates.size || (!run.writeDiffs.size && !run.approvedWriteDiffs.length))) return;
    try {
      const history = await (this.options.loadNativeHistory ?? loadHermesSessionMessages)(sessionId, {
        environment: buildHostCliEnvironment(this.plugin, 'hermes'), hostPlatform: process.platform,
        vaultPath: this.config.vaultWorkingDirectory,
      });
      if (run.terminal || this.disposed || this.activeRun !== run) return;
      const lastUserIndex = history.findLastIndex(message => message.role === 'user');
      const user = history[lastUserIndex];
      const promptBlocks = buildHermesPrompt(request);
      const prompt = promptBlocks[0];
      const imageCount = promptBlocks.filter(block => block.type === 'image').length;
      const text = prompt?.type === 'text' ? prompt.text : null;
      const expectedText = text === null ? null : [text, ...Array<string>(imageCount).fill('[screenshot]')].join('\n');
      if (!user || !Number.isFinite(user.timestamp) || user.timestamp < run.startedAt || expectedText === null || user.content !== expectedText) return;
      const nativeMessages = history.slice(lastUserIndex + 1);
      const writeDiffs = this.recordWriteDiffs(run, sessionId, nativeMessages);
      const nativeTools = nativeMessages.flatMap(message => message.toolCalls ?? [])
        .filter(tool => (tool.name === 'read_file' || tool.name === 'write_file' || tool.name === TOOL_WRITE || tool.name === 'patch' || tool.name === TOOL_EDIT || tool.name === 'terminal')
          && typeof tool.result === 'string' && (tool.status === 'completed' || tool.status === 'error' || tool.status === 'blocked'));
      for (const [toolCallId, unresolved] of run.unresolvedTools) {
        if ([...run.unresolvedTools.values()].filter(value => value.name === unresolved.name && value.value === unresolved.value).length !== 1) continue;
        const matches = nativeTools.filter(tool => (tool.name === unresolved.name || (unresolved.name === 'write_file' && tool.name === TOOL_WRITE)
          || (unresolved.name === 'patch' && tool.name === TOOL_EDIT))
          && (unresolved.name === 'terminal' ? tool.input.command : tool.input.path ?? tool.input.file_path) === unresolved.value
          && (unresolved.name !== 'patch' || tool.input.mode === undefined || tool.input.mode === 'replace'));
        if (matches.length !== 1) continue;
        const match = matches[0];
        const diff = writeDiffs.get(toolCallId) ?? run.writeDiffs.get(toolCallId);
        run.queue.push({ content: match.result!, isError: match.status === 'error', ...(match.status === 'blocked' ? { isBlocked: true } : {}), scope: run.scope(),
          ...(diff?.filePath === unresolved.value ? { toolUseResult: diff } : {}),
          toolCallId, toolScope: { kind: 'main' }, type: 'tool_completed' });
      }
    } catch { /* Missing native records leave the original unknown result intact. */ }
  }

  private recordWriteDiffs(run: HermesExecutionRun, sessionId: string, messages: ChatMessage[]): Map<string, SDKToolUseResult> {
    const observed = new Map<string, SDKToolUseResult>();
    const entries: HermesWriteDiffEntry[] = [];
    const nativeWrites = messages.flatMap(message => (message.toolCalls ?? [])
      .filter(tool => tool.name === TOOL_WRITE && tool.providerPayload?.rawName === 'write_file')
      .map(tool => ({ message, tool })));
    for (const [toolCallId, candidate] of run.writeCandidates) {
      if (candidate.rejected || [...run.writeCandidates.values()].filter(write => write.path === candidate.path).length !== 1) continue;
      const matches = nativeWrites.filter(({ tool }) => tool.input.file_path === candidate.path);
      if (matches.length !== 1) continue;
      const { message, tool } = matches[0];
      const approvals = run.approvedWriteDiffs.filter(write => write.path === candidate.path);
      const candidates = [run.writeDiffs.get(toolCallId), ...(approvals.length === 1 ? [approvals[0].diff] : []), candidate.initialDiff];
      for (const diff of candidates) {
        if (!diff) continue;
        const entry = captureHermesWriteDiff(message, tool, diff, this.config.vaultWorkingDirectory);
        if (!entry) continue;
        entries.push(entry);
        observed.set(toolCallId, { ...diff, ...entry.diff, filePath: candidate.path });
        break;
      }
    }
    if (entries.length) {
      const previous = this.writeDiffHistory?.sessionId === sessionId ? this.writeDiffHistory.entries : [];
      const retained = previous.filter(entry => !entries.some(next => entry.messageId === next.messageId && entry.toolId === next.toolId));
      this.writeDiffHistory = { sessionId, entries: [...retained, ...entries] };
    }
    return observed;
  }

  private closePendingTools(run: HermesExecutionRun, interrupted = false): void {
    for (const [toolCallId, toolScope] of run.pendingTools) {
      run.queue.push({ type: 'tool_completed', toolCallId, toolScope, scope: run.scope(),
        ...(interrupted ? { isError: true } : { outcomeUnknown: true }),
        content: t(interrupted ? 'settings.hermes.toolInterrupted' : 'settings.hermes.toolResultMissing') });
    }
    run.pendingTools.clear();
  }

  private cancelRun(run: HermesExecutionRun): void {
    if (this.activeRun !== run || run.terminal) return;
    const kernel = this.kernel;
    this.kernel = null;
    this.nativeSession = null;
    this.appliedModel = null;
    this.appliedMode = null;
    if (this.nativeSessionId) kernel?.cancel(this.nativeSessionId);
    void kernel?.dispose().catch(() => undefined);
    this.closePendingTools(run, true);
    this.snapshot = this.makeSnapshot('idle');
    this.emitSnapshot(run);
    run.finish({ reason: 'cancelled', scope: run.scope(), type: 'cancelled' });
    this.activeRun = null;
  }

  private rejectRun(run: HermesExecutionRun, message: string): void {
    run.finish({ category: 'provider', message, recoverable: true, scope: run.scope(), type: 'execution_error' });
    if (this.activeRun === run) this.activeRun = null;
  }

  private failRun(run: HermesExecutionRun, error: unknown): void {
    if (run.terminal) return;
    const failedKernel = this.kernel;
    this.kernel = null;
    this.nativeSession = null;
    this.appliedModel = null;
    this.appliedMode = null;
    void failedKernel?.dispose().catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    this.snapshot = {
      ...this.makeSnapshot('invalidated'),
      invalidation: { message, reason: 'provider-error', recoverable: true },
      status: 'invalidated',
    };
    this.closePendingTools(run, true);
    run.finish({ category: 'provider', message, recoverable: true, scope: run.scope(), type: 'execution_error' });
    this.activeRun = null;
  }

  private emitSnapshot(run: HermesExecutionRun): void {
    run.queue.push({ scope: run.scope(), snapshot: this.snapshot, type: 'session_state_changed' });
  }

  private makeSnapshot(status: ProviderSessionStatus): ProviderSessionSnapshot {
    const writeDiffState = this.writeDiffHistory?.sessionId === this.nativeSessionId
      ? { providerState: { [HERMES_WRITE_DIFF_HISTORY_KEY]: this.writeDiffHistory } }
      : this.nativeSessionId && (this.writeDiffHistory || this.config.resumeSeed?.providerState?.[HERMES_WRITE_DIFF_HISTORY_KEY] !== undefined)
        ? { providerStateDeletes: [HERMES_WRITE_DIFF_HISTORY_KEY] } : {};
    this.snapshotRevision = Math.max(Date.now(), this.snapshotRevision + 1);
    const base = {
      ...writeDiffState,
      providerId: this.providerId,
      providerSessionId: this.nativeSessionId ?? undefined,
      revision: this.snapshotRevision,
    };
    if (status === 'invalidated') {
      return { ...base, invalidation: { reason: 'provider-error', recoverable: true }, status };
    }
    return { ...base, status };
  }
}

function getTextCharacters(prompt: readonly AcpContentBlock[]): number {
  return prompt
    .filter((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')
    .reduce((total, block) => total + block.text.length, 0);
}

export function buildHermesUsageInfo(usage: AcpUsageUpdate, model?: string) {
  return buildAcpUsageInfo({
    contextWindow: usage,
    model,
    promptUsage: null,
  });
}

export function buildHermesPromptUsageInfo(
  usage: AcpUsage,
  model?: string,
  fallbackContextWindow = 200_000,
): UsageInfo | null {
  return buildAcpUsageInfo({
    fallbackContextWindow,
    model,
    promptUsage: usage,
  });
}

export function buildInitialHermesUsageInfo(model?: string): UsageInfo {
  return {
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    contextTokens: 0,
    contextWindow: 200_000,
    contextWindowIsAuthoritative: false,
    inputTokens: 0,
    ...(model ? { model } : {}),
    percentage: 0,
  };
}
