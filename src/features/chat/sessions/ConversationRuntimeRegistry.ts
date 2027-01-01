import { Cleanup } from '@/core/Cleanup';

import type { ConversationRuntime } from './ConversationRuntime';

export interface ConversationRuntimeAttachment {
  readonly runtimeId: string;
  readonly ownerId: string;
}

export type RuntimeAttachmentResult =
  | { readonly kind: 'attached'; readonly handle: ConversationRuntimeAttachment }
  | { readonly kind: 'existing'; readonly handle: ConversationRuntimeAttachment };

interface RetentionOptions {
  limit: number;
  release(id: string, eligible: () => boolean): Promise<boolean>;
  onError(error: unknown): void;
}

/** Reserves one runtime per conversation before asynchronous hydration starts. */
export class ConversationRuntimeRegistry {
  private closed = false;
  private readonly lateDisposalErrors: Error[] = [];
  private readonly retirements = new WeakMap<ConversationRuntime, Promise<void>>();
  private disposal: Promise<void> | null = null;
  private readonly subscriptions = new Map<string, () => void>();

  private readonly detached = new Map<ConversationRuntime, symbol>();
  private readonly evicting = new WeakSet<ConversationRuntime>();
  private trimTimer: number | undefined;
  private trimming: Promise<void> | null = null;

  private readonly byRuntimeId = new Map<string, ConversationRuntime>();
  private readonly attachments = new Map<string, ConversationRuntimeAttachment>();
  private readonly reservations = new Map<string, Promise<ConversationRuntime>>();

  private scheduleTrimAfterDrain = false;

  constructor(
    private readonly disposeRuntime: (runtime: ConversationRuntime) => Promise<void> = runtime => this.closeRuntime(runtime),
    private readonly onChanged: () => void = () => undefined,
    private readonly retention?: RetentionOptions,
  ) {}

  private async closeRuntime(runtime: ConversationRuntime): Promise<void> {
    const cleanup = new Cleanup();
    cleanup.attempt(() => runtime.state.dismissInteractions('session-disposed'));
    cleanup.attempt(() => runtime.services.titleGenerationService?.cancel());
    cleanup.attempt(() => runtime.services.instructionRefineService?.cancel());
    await runtime.hydrationWork?.catch(() => undefined);
    if (!this.evicting.has(runtime)) {
      const stopped = await cleanup.run(() => runtime.stop());
      // Cancellation can fail after the last turn settled. Never snapshot a live turn on failure.
      if (stopped || !runtime.hasWork) {
        await cleanup.run(() => runtime.controllers.conversationController?.save(false));
      }
    }
    await cleanup.run(() => runtime.disposeExecutionCoordinator());
    await Promise.all([
      cleanup.run(() => runtime.disposeComposerDraft()),
      cleanup.run(() => runtime.disposeFollowUps()),
    ]);
    cleanup.attempt(() => runtime.disposeModels());
    cleanup.throwIfFailed('Conversation retirement failed.');
  }

  get(id: string): ConversationRuntime | null {
    for (const runtime of this.byRuntimeId.values()) {
      if (runtime.conversationId === id) return runtime;
    }
    return null;
  }

  getAll(): readonly ConversationRuntime[] {
    return [...this.byRuntimeId.values()];
  }

  /** Adopts existing tab allocation while creation and presentation migrate separately. */
  register(runtime: ConversationRuntime): () => void {
    if (this.closed) throw new Error('Conversation runtime registry is closed.');
    if (this.byRuntimeId.has(runtime.id)) throw new Error('Duplicate conversation runtime ID.');
    this.byRuntimeId.set(runtime.id, runtime);
    const status = () => JSON.stringify([runtime.conversationId, runtime.isRunning, runtime.hasWork, runtime.state.attention]);
    let previous = status();
    let taskCount = runtime.backgroundTaskCount;
    this.subscriptions.set(runtime.id, runtime.subscribe(() => {
      const current = status();
      if (current === previous && taskCount === runtime.backgroundTaskCount) return;
      if (current !== previous && this.detached.has(runtime)) this.scheduleTrim();
      taskCount = runtime.backgroundTaskCount;
      previous = current;
      this.onChanged();
    }));
    const release = () => {
      if (this.byRuntimeId.get(runtime.id) !== runtime) return;
      this.subscriptions.get(runtime.id)?.();
      this.subscriptions.delete(runtime.id);
      this.byRuntimeId.delete(runtime.id);
      this.detached.delete(runtime);
      this.attachments.delete(runtime.id);
      runtime.releaseRegistration = null;
      if (!this.closed) this.onChanged();
    };
    runtime.releaseRegistration = release;
    return release;
  }

  getByRuntimeId(id: string): ConversationRuntime | null { return this.byRuntimeId.get(id) ?? null; }

  /** Reserve the detached runtime before draft or history initialization can yield. */
  claimPresentation(runtime: ConversationRuntime): void {
    this.detached.delete(runtime);
  }

  /** Deletion and plugin unload may race. Both await the same final save and release. */
  retire(runtime: ConversationRuntime): Promise<void> {
    const existing = this.retirements.get(runtime);
    if (existing) return existing;
    runtime.lifecycleState = 'closing';
    this.detached.delete(runtime);
    const pending = Promise.resolve().then(() => this.disposeRuntime(runtime))
      .finally(() => runtime.releaseRegistration?.());
    this.retirements.set(runtime, pending);
    return pending;
  }

  isRunning(conversationId: string): boolean {
    return this.getAll().some(runtime => runtime.conversationId === conversationId && runtime.isRunning);
  }

  hasWork(conversationId: string): boolean {
    return this.getAll().some(runtime => runtime.conversationId === conversationId && runtime.hasWork);
  }

  async stop(conversationId: string): Promise<void> {
    await Promise.all(this.getAll().filter(runtime => runtime.conversationId === conversationId)
      .map(runtime => runtime.stop()));
  }

  getAttachment(runtimeId: string): ConversationRuntimeAttachment | null {
    return this.attachments.get(runtimeId) ?? null;
  }

  attach(runtimeId: string, ownerId: string): RuntimeAttachmentResult {
    if (this.closed) throw new Error('Conversation runtime registry is closed.');
    const runtime = this.byRuntimeId.get(runtimeId);
    if (!runtime) throw new Error('Cannot attach an unknown conversation runtime.');
    if (runtime.lifecycleState === 'closing') {
      throw new Error('Cannot attach a closing conversation runtime.');
    }
    const existing = this.getAttachment(runtimeId);
    if (existing) return { kind: 'existing', handle: existing };
    this.claimPresentation(runtime);
    const handle = Object.freeze({ runtimeId, ownerId });
    this.attachments.set(runtimeId, handle);
    return { kind: 'attached', handle };
  }

  detach(handle: ConversationRuntimeAttachment): boolean {
    if (this.attachments.get(handle.runtimeId) !== handle) return false;
    this.attachments.delete(handle.runtimeId);
    const runtime = this.byRuntimeId.get(handle.runtimeId);
    if (runtime) this.trackDetached(runtime);
    return true;
  }

  /** Includes a presentation abandoned while resolving drafts or history. */
  trackDetached(runtime: ConversationRuntime): void {
    if (this.retention && !this.closed && !this.attachments.has(runtime.id)
      && this.byRuntimeId.get(runtime.id) === runtime && runtime.lifecycleState !== 'closing') {
      this.detached.set(runtime, Symbol());
      this.scheduleTrim();
    }
  }

  /** Let synchronous presentation teardown and tab membership changes finish first. */
  scheduleTrim(): void {
    if (this.closed || !this.retention || this.trimTimer !== undefined
      || this.detached.size <= this.retention.limit) return;
    this.trimTimer = window.setTimeout(() => {
      this.trimTimer = undefined;
      void this.trimDetached();
    }, 0);
  }

  trimDetached(): Promise<void> {
    if (this.closed || !this.retention) return Promise.resolve();
    if (this.trimTimer !== undefined) window.clearTimeout(this.trimTimer);
    this.trimTimer = undefined;
    if (this.trimming) {
      this.scheduleTrimAfterDrain = true;
      return this.trimming;
    }
    const options = this.retention;
    this.trimming = this.trimIdle(options).finally(() => {
      this.trimming = null;
      if (this.scheduleTrimAfterDrain) {
        this.scheduleTrimAfterDrain = false;
        this.scheduleTrim();
      }
    });
    return this.trimming;
  }

  private async trimIdle(options: RetentionOptions): Promise<void> {
    const candidates = [...this.detached].filter(([runtime]) => runtime.canReleaseHistory);
    for (const [runtime, stamp] of candidates.slice(0, Math.max(0, candidates.length - options.limit))) {
      const id = runtime.conversationId;
      if (!id || this.closed) continue;
      const eligible = () => !this.closed && this.detached.get(runtime) === stamp
        && runtime.conversationId === id && runtime.canReleaseHistory;
      if (!eligible()) continue;
      try {
        await Promise.all([runtime.flushComposerDraft(), runtime.flushFollowUps()]);
        if (!eligible()) continue;
        const coordinator = runtime.executionCoordinator;
        if (coordinator && coordinator.state !== 'absent') await coordinator.cool();
        if (!eligible() || !await options.release(id, eligible) || !eligible()) continue;
        // The projection is already committed and released. A second save here would repopulate it.
        this.evicting.add(runtime);
        await this.retire(runtime);
      } catch (error) {
        options.onError(error);
      }
    }
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.closed = true;
    if (this.trimTimer !== undefined) window.clearTimeout(this.trimTimer);
    this.detached.clear();
    this.attachments.clear();
    for (const unsubscribe of this.subscriptions.values()) unsubscribe();
    this.subscriptions.clear();
    this.disposal = (async () => {
      if (this.trimming) await this.trimming;
      const retiring = [...this.byRuntimeId.values()].map(runtime => this.retire(runtime));
      const [results] = await Promise.all([Promise.allSettled(retiring), Promise.allSettled(this.reservations.values())]);
      this.byRuntimeId.clear();
      const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map(result => result.reason instanceof Error ? result.reason : new Error(String(result.reason)));
      errors.push(...this.lateDisposalErrors);
      if (errors.length) throw new AggregateError(errors, 'Conversation runtime cleanup failed.');
    })();
    return this.disposal;
  }

  getOrCreate(id: string, create: () => Promise<ConversationRuntime>): Promise<ConversationRuntime> {
    if (this.closed) return Promise.reject(new Error('Conversation runtime registry is closed.'));
    const runtime = this.get(id);
    if (runtime && this.evicting.has(runtime)) {
      return this.retirements.get(runtime)!.then(() => this.getOrCreate(id, create));
    }
    if (runtime?.lifecycleState === 'closing') return Promise.reject(new Error('Conversation runtime is closing.'));
    if (runtime) {
      this.claimPresentation(runtime);
      return Promise.resolve(runtime);
    }
    const reserved = this.reservations.get(id);
    if (reserved) return reserved;
    const pending = Promise.resolve().then(create).then(async created => {
      if (this.closed) {
        try { await this.retire(created); } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          this.lateDisposalErrors.push(failure);
          throw failure;
        }
        throw new Error('Conversation runtime registry is closed.');
      }
      if (created.conversationId !== id) throw new Error('Runtime conversation does not match its reservation.');
      if (this.byRuntimeId.has(created.id)) throw new Error('Duplicate conversation runtime ID.');
      this.register(created);
      return created;
    }).finally(() => {
      if (this.reservations.get(id) === pending) this.reservations.delete(id);
    });
    this.reservations.set(id, pending);
    return pending;
  }
}
