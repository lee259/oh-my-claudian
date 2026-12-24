import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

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
import { createMetadataProbeHost, type ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { UsageInfo } from '@/core/types';
import {
  type AcpContentBlock,
  AcpExecutionEventNormalizer,
  type AcpSessionConfigOption,
  type AcpSessionNotification,
  type AcpUsageUpdate,
  buildAcpUsageInfo,
  extractAcpSessionThoughtLevelState,
} from '@/providers/acp';
import { appendContextFiles, appendCurrentNote } from '@/utils/context';
import { appendEditorContext } from '@/utils/editor';

import { OmpModelDiscoveryService } from '../metadata/OmpModelDiscoveryService';
import { decodeOmpModelId } from '../models';
import { createOmpToolStreamAdapter } from '../normalization/ompToolNormalization';
import type { OmpApprovalMode } from '../runtime/OmpLaunchSpec';
import {
  DefaultOmpAcpSessionKernel,
  type OmpAcpSessionKernel,
  type OmpAcpSessionKernelOptions,
} from './OmpAcpSessionKernel';
import { formatOmpExecutionError } from './OmpExecutionError';
import { getOmpRoleSelector, type OmpSessionSelection, readOmpSessionSelection } from './OmpSessionSelection';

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

class OmpExecutionRun implements ProviderExecutionRun {
  readonly executionId = randomUUID();
  readonly turnId = randomUUID();
  readonly queue: EventQueue<ProviderExecutionEvent>;
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  terminal = false;
  readonly controller = new AbortController();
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

export interface OmpExecutionSessionOptions {
  readonly createKernel?: (options: OmpAcpSessionKernelOptions) => OmpAcpSessionKernel;
}

export class OmpExecutionSession implements ProviderExecutionSession {
  readonly providerId = 'omp' as const;
  readonly sessionInstanceId = randomUUID();
  private readonly createKernel: (options: OmpAcpSessionKernelOptions) => OmpAcpSessionKernel;
  private readonly listeners = new Set<(event: ProviderSessionEvent) => void>();
  private readonly blockedToolCallIds = new Set<string>();
  private kernel: OmpAcpSessionKernel | null = null;
  private kernelGeneration: symbol | null = null;
  private kernelCleanup: Promise<void> = Promise.resolve();
  private kernelApprovalMode: OmpApprovalMode | null = null;
  private nativeSessionId: string | null;
  private activeRun: OmpExecutionRun | null = null;
  private snapshot: ProviderSessionSnapshot;
  private lastUsage: UsageInfo | null = null;
  private disposed = false;
  private selection: OmpSessionSelection | null;
  private kernelRoleSelector: string | undefined;
  private nativeModelId: string | undefined;
  private readonly roleResolutions = new Set<Promise<unknown>>();
  private readonly isolated: boolean;
  private sessionDirectory: string | null = null;
  private directoryPreparation: Promise<string> | null = null;

  constructor(
    private readonly plugin: ProviderWorkerHost,
    private readonly config: ProviderSessionConfig,
    options: OmpExecutionSessionOptions = {},
  ) {
    this.createKernel = options.createKernel ?? (kernelOptions => new DefaultOmpAcpSessionKernel(kernelOptions));
    this.isolated = config.lifecycle === 'ephemeral' && config.nativePersistence === 'disabled-if-supported';
    this.nativeSessionId = this.isolated ? null : config.resumeSeed?.providerSessionId ?? null;
    this.selection = this.isolated ? null : readOmpSessionSelection(config.resumeSeed?.providerState);
    this.snapshot = this.makeSnapshot('idle');
  }

  execute(request: ProviderExecutionRequest): ProviderExecutionRun {
    if (this.disposed) throw new Error('OMP execution session is disposed');
    if (this.activeRun) throw new Error('OMP execution session already has an active run');
    const run = new OmpExecutionRun(() => this.cancelRun(run));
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
    this.kernelGeneration = null;
    this.activeRun?.controller.abort();
    this.activeRun?.finish({ reason: 'session-disposed', scope: this.activeRun.scope(), type: 'cancelled' });
    this.activeRun = null;
    this.snapshot = this.makeSnapshot('disposed');
    const pendingDirectory = this.directoryPreparation;
    await Promise.allSettled([
      ...this.roleResolutions,
      this.kernelCleanup,
      ...(this.kernel ? [this.kernel.dispose()] : []),
    ]);
    this.kernel = null;
    const preparedDirectory = pendingDirectory ? await pendingDirectory.catch(() => null) : null;
    const directory = this.sessionDirectory ?? preparedDirectory;
    this.sessionDirectory = null;
    this.directoryPreparation = null;
    if (directory) await fs.rm(directory, { force: true, recursive: true }).catch(() => undefined);
    this.listeners.clear();
  }

  private async startRun(run: OmpExecutionRun, request: ProviderExecutionRequest): Promise<void> {
    this.blockedToolCallIds.clear();
    const abort = (): void => this.cancelRun(run);
    request.signal.addEventListener('abort', abort, { once: true });
    try {
      if (request.signal.aborted) this.cancelRun(run);
      if (run.terminal) return;
      const selectedModel = decodeOmpModelId(request.configuration.model ?? '') ?? undefined;
      const role = getOmpRoleSelector(selectedModel ?? null);
      const reasoning = request.configuration.reasoning ?? (role ? 'role-default' : null);
      const selectionChanged = selectedModel !== this.selection?.model;
      const reasoningChanged = reasoning !== this.selection?.reasoning;
      const resuming = this.nativeSessionId !== null;
      let modelToApply = role ? undefined : selectedModel;
      let reasoningToApply = reasoning === 'role-default' ? undefined : reasoning ?? undefined;
      // A new role session resolves natively at startup. Reconfiguration of an
      // existing transcript is explicit; ordinary turns must preserve handoffs.
      if (role && ((resuming && selectionChanged) || (!selectionChanged && reasoningChanged && reasoning === 'role-default'))) {
        const pending = new OmpModelDiscoveryService(createMetadataProbeHost(this.plugin), {
          createKernel: this.createKernel,
        }).resolveRole(role, run.controller.signal, this.config.vaultWorkingDirectory);
        this.roleResolutions.add(pending);
        const release = (): void => { this.roleResolutions.delete(pending); };
        void pending.then(release, release);
        const resolved = await pending;
        if (run.terminal) return;
        if (selectionChanged) modelToApply = resolved.modelId;
        if (reasoning === 'role-default') reasoningToApply = resolved.thinking ?? undefined;
      } else if (role && !selectionChanged && !reasoningChanged) {
        reasoningToApply = undefined;
      }
      const approvalMode = resolveOmpApprovalMode(request.configuration.permissionMode);
      if (this.kernel && (this.kernelApprovalMode !== approvalMode || this.kernelRoleSelector !== role)) {
        const previousKernel = this.kernel;
        this.kernel = null;
        this.kernelGeneration = null;
        this.kernelApprovalMode = null;
        await previousKernel.dispose();
      }
      if (!this.kernel) {
        await this.kernelCleanup;
        if (this.disposed || run.terminal) return;
        if (this.isolated && !this.sessionDirectory) {
          const preparation = fs.mkdtemp(path.join(os.tmpdir(), 'claudian-omp-session-'));
          this.directoryPreparation = preparation;
          const directory = await preparation;
          if (this.directoryPreparation === preparation) this.directoryPreparation = null;
          if (this.disposed || run.terminal) {
            await fs.rm(directory, { force: true, recursive: true }).catch(() => undefined);
            return;
          }
          this.sessionDirectory = directory;
        }
        const generation = Symbol('omp-kernel');
        this.kernelGeneration = generation;
        const kernel = this.createKernel({
          approvalMode,
          modelSelector: role,
          ...(this.sessionDirectory ? { sessionDirectory: this.sessionDirectory } : {}),
          config: this.config,
          getActiveTurnId: () => this.kernelGeneration === generation ? this.activeRun?.turnId ?? null : null,
          onClosed: error => {
            if (this.kernelGeneration !== generation) return;
            const closedKernel = this.kernel;
            this.kernelGeneration = null;
            this.kernel = null;
            this.kernelApprovalMode = null;
            if (closedKernel) {
              this.kernelCleanup = this.kernelCleanup.then(() => closedKernel.dispose()).catch(() => undefined);
            }
            const activeRun = this.activeRun;
            if (activeRun) this.failRun(activeRun, error);
          },
          onNotification: notification => {
            if (this.kernelGeneration !== generation) return;
            const activeRun = this.activeRun;
            if (activeRun) this.handleNotification(activeRun, notification);
          },
          onPermissionDenied: toolCallId => {
            if (this.kernelGeneration === generation) this.blockedToolCallIds.add(toolCallId);
          },
          plugin: this.plugin,
          sessionInstanceId: this.sessionInstanceId,
        });
        if (this.kernelGeneration !== generation) {
          await kernel.dispose();
          return;
        }
        this.kernel = kernel;
        this.kernelApprovalMode = approvalMode;
        this.kernelRoleSelector = role;
        await kernel.connect();
      }
      if (run.terminal) return;
      const native = await this.kernel.openSession(this.nativeSessionId ?? undefined);
      if (run.terminal) return;
      this.nativeSessionId = native.sessionId;
      this.nativeModelId = readNativeModelId(native.configOptions) ?? this.nativeModelId;
      await this.applyConfiguration(native, modelToApply, reasoningToApply);
      if (run.terminal) return;
      if (modelToApply) this.nativeModelId = modelToApply;
      this.selection = selectedModel ? { model: selectedModel, reasoning } : null;
      this.snapshot = this.makeSnapshot('executing');
      this.emitSnapshot(run);
      const normalizer = new AcpExecutionEventNormalizer({
        mapUsage: usage => buildOmpUsageInfo(
          usage,
          this.nativeModelId ?? selectedModel,
        ),
        isToolBlocked: toolCallId => this.blockedToolCallIds.has(toolCallId),
        scope: {
          executionId: run.executionId,
          kind: 'requested',
          sessionInstanceId: this.sessionInstanceId,
          turnId: run.turnId,
        },
        toolStreamAdapter: createOmpToolStreamAdapter(),
      });
      this.normalizers.set(run, normalizer);
      if (!this.lastUsage || (this.nativeModelId && this.lastUsage.model !== this.nativeModelId)) {
        const initialUsage = this.lastUsage
          ? { ...this.lastUsage, model: this.nativeModelId }
          : buildInitialOmpUsageInfo(this.nativeModelId ?? selectedModel);
        this.lastUsage = initialUsage;
        run.queue.push({
          scope: run.scope(),
          type: 'usage_updated',
          usage: initialUsage,
        });
      }
      const prompt = buildOmpPrompt(request);
      reportResolvedTurnPrompt(request, getTextCharacters(prompt));
      const response = await this.kernel.prompt({
        prompt,
        sessionId: native.sessionId,
      });
      if (run.terminal) return;
      run.queue.push({ accepted: true, nativeUserMessageId: response.userMessageId ?? undefined, scope: run.scope(), type: 'turn_started' });
      this.snapshot = this.makeSnapshot('idle');
      this.emitSnapshot(run);
      run.finish({ reason: 'completed', scope: run.scope(), type: 'turn_completed' });
      this.activeRun = null;
    } catch (error) {
      this.failRun(run, error);
    } finally {
      request.signal.removeEventListener('abort', abort);
    }
  }

  private readonly normalizers = new WeakMap<OmpExecutionRun, AcpExecutionEventNormalizer>();

  private async applyConfiguration(
    native: Awaited<ReturnType<OmpAcpSessionKernel['openSession']>>,
    modelId?: string,
    reasoning?: string,
  ): Promise<void> {
    if (!this.kernel) return;
    if (modelId) await this.kernel.setModel({ modelId, sessionId: native.sessionId });

    const thinking = extractAcpSessionThoughtLevelState({ configOptions: native.configOptions });
    if (
      reasoning
      && thinking.configId
      && thinking.availableLevels.some(level => level.id === reasoning)
    ) {
      await this.kernel.setConfigOption({
        configId: thinking.configId,
        sessionId: native.sessionId,
        type: 'select',
        value: reasoning,
      });
    }

  }

  private handleNotification(run: OmpExecutionRun, notification: AcpSessionNotification): void {
    if (run.terminal || notification.sessionId !== this.nativeSessionId) return;
    if (notification.update.sessionUpdate === 'config_option_update') {
      const model = readNativeModelId(notification.update.configOptions);
      if (model && model !== this.nativeModelId) {
        this.nativeModelId = model;
        if (this.lastUsage) {
          this.lastUsage = { ...this.lastUsage, model };
          run.queue.push({ type: 'usage_updated', usage: this.lastUsage, scope: run.scope() });
        }
      }
    }
    const result = this.normalizers.get(run)?.normalize(notification.update);
    for (const event of result?.events ?? []) {
      if (event.type === 'usage_updated') {
        this.lastUsage = event.usage;
      }
      run.queue.push({ ...event, scope: run.scope() });
    }
  }

  private cancelRun(run: OmpExecutionRun): void {
    if (this.activeRun !== run || run.terminal) return;
    run.controller.abort();
    if (this.nativeSessionId) this.kernel?.cancel(this.nativeSessionId);
    run.finish({ reason: 'cancelled', scope: run.scope(), type: 'cancelled' });
    this.activeRun = null;
  }

  private failRun(run: OmpExecutionRun, error: unknown): void {
    if (run.terminal) return;
    const message = formatOmpExecutionError(error);
    void this.plugin.diagnosticLog?.write({
      event: 'execution-error',
      message,
      source: 'omp',
    }).catch(() => undefined);
    this.snapshot = {
      ...this.makeSnapshot('invalidated'),
      invalidation: { message, reason: 'provider-error', recoverable: true },
      status: 'invalidated',
    };
    run.finish({ category: 'provider', message, recoverable: true, scope: run.scope(), type: 'execution_error' });
    this.activeRun = null;
  }

  private emitSnapshot(run: OmpExecutionRun): void {
    run.queue.push({ scope: run.scope(), snapshot: this.snapshot, type: 'session_state_changed' });
  }

  private makeSnapshot(status: ProviderSessionStatus): ProviderSessionSnapshot {
    const base = {
      providerId: this.providerId,
      providerSessionId: this.nativeSessionId ?? undefined,
      ...(this.selection ? { providerState: { ompSelection: this.selection } } : {}),
      revision: Date.now(),
    };
    if (status === 'invalidated') {
      return { ...base, invalidation: { reason: 'provider-error', recoverable: true }, status };
    }
    return { ...base, status };
  }
}

const OMP_SLASH_COMMAND_PATTERN = /^\/[A-Za-z][\w:.-]*(?:\s|$)/u;

export function buildOmpPrompt(request: ProviderExecutionRequest): AcpContentBlock[] {
  let text = request.input.filter(block => block.type === 'text').map(block => block.text).join('\n');
  // OMP parses everything after a slash command as its argument, so appended
  // note/file context would corrupt commands such as `/effort high`.
  const isSlashCommand = OMP_SLASH_COMMAND_PATTERN.test(text);
  if (!isSlashCommand && request.context?.currentNote?.path) {
    text = appendCurrentNote(text, request.context.currentNote.path);
  }
  if (!isSlashCommand && request.context?.editorSelection) {
    text = appendEditorContext(text, request.context.editorSelection);
  }
  if (!isSlashCommand && request.context?.contextFiles?.length) {
    text = appendContextFiles(text, [...request.context.contextFiles]);
  }
  if (!isSlashCommand && request.context?.externalContextPaths?.length) {
    text = appendContextFiles(text, [...request.context.externalContextPaths]);
  }
  const blocks: AcpContentBlock[] = [{ type: 'text', text }];
  for (const block of request.input) {
    if (block.type === 'image' && block.image.data) {
      blocks.push({ type: 'image', data: block.image.data, mimeType: block.image.mediaType });
    }
  }
  return blocks;
}


function getTextCharacters(prompt: readonly AcpContentBlock[]): number {
  return prompt
    .filter((block): block is Extract<AcpContentBlock, { type: 'text' }> => block.type === 'text')
    .reduce((total, block) => total + block.text.length, 0);
}

export function buildOmpUsageInfo(usage: AcpUsageUpdate, model?: string) {
  return buildAcpUsageInfo({
    contextWindow: usage,
    model,
    promptUsage: null,
  });
}

export function buildInitialOmpUsageInfo(model?: string): UsageInfo {
  return {
    contextUsageIsProvisional: true,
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

function resolveOmpApprovalMode(value: unknown): OmpApprovalMode {
  if (value === 'write' || value === 'yolo') return value;
  return 'always-ask';
}

function readNativeModelId(options?: readonly AcpSessionConfigOption[] | null): string | undefined {
  const model = options?.find(option => option.id === 'model');
  return model?.type === 'select' && typeof model.currentValue === 'string' && model.currentValue.trim()
    ? model.currentValue.trim() : undefined;
}
