import type { ComposerDraftStorage } from '@/core/bootstrap/ComposerDraftStorage';

import type { FollowUpItem, FollowUpQueue } from '../state/FollowUpQueue';
import { restoreFollowUps, snapshotFollowUps } from './FollowUpQueueSnapshot';

/** Owns a conversation's durable queue independently of its tab presentation. */
export class RuntimeFollowUpPersistence {
  private conversationId: string | null = null;
  private revision = 0;
  private loading = false;
  private readFailed = false;
  private ready = Promise.resolve();
  private latestWrite = Promise.resolve();
  private retryWrite = false;
  private observedItems: readonly FollowUpItem[];
  private readonly unsubscribe: () => void;

  constructor(
    private readonly queue: FollowUpQueue,
    private readonly storage: Pick<ComposerDraftStorage, 'readFollowUps' | 'writeFollowUps'>,
    private readonly onError: (error: unknown) => void,
  ) {
    this.observedItems = queue.items;
    this.unsubscribe = queue.subscribe(() => {
      if (this.observedItems === queue.items) return;
      this.observedItems = queue.items;
      if (!this.loading && !this.readFailed) this.save();
    });
  }

  bind(conversationId: string | null): Promise<void> {
    if (conversationId === this.conversationId) return this.ready;
    const previous = this.conversationId;
    this.conversationId = conversationId;
    const revision = ++this.revision;
    this.retryWrite = false;
    this.readFailed = false;
    this.loading = true;
    if (previous) {
      const observers = this.queue.items
        .filter(item => item.status === 'queued')
        .map(item => item.message.onDelivery);
      observers.push(this.queue.editingMessage?.onDelivery);
      this.queue.restore([]);
      for (const observer of observers) observer?.(false);
    }
    if (!conversationId) {
      this.loading = false;
      this.ready = Promise.resolve();
      return this.ready;
    }
    this.ready = this.latestWrite.catch(() => undefined).then(async () => {
      try {
        const restored = restoreFollowUps(await this.storage.readFollowUps(conversationId));
        if (revision !== this.revision) return;
        const local = this.queue.items;
        if (restored.length) {
          const restoredIds = new Set(restored.map(item => item.id));
          this.queue.restore([...restored, ...local.filter(item => !restoredIds.has(item.id))]);
        }
        this.loading = false;
        if (local.length) this.save();
      } catch (error) {
        if (revision !== this.revision) return;
        this.loading = false;
        this.readFailed = true;
        this.onError(error);
        throw error;
      }
    });
    void this.ready.catch(() => undefined);
    return this.ready;
  }

  async flush(): Promise<void> {
    await this.ready;
    if (this.retryWrite) this.save();
    await this.latestWrite;
  }

  async dispose(): Promise<void> {
    this.unsubscribe();
    if (this.readFailed) return;
    await this.flush();
  }

  private save(): void {
    const id = this.conversationId;
    if (!id) return;
    const revision = this.revision;
    const snapshot = snapshotFollowUps(this.queue.items);
    this.retryWrite = false;
    const write = this.latestWrite.catch(() => undefined).then(() => this.storage.writeFollowUps(id, snapshot));
    this.latestWrite = write;
    void write.catch(error => {
      if (this.revision === revision && this.latestWrite === write) {
        this.retryWrite = true;
        this.onError(error);
      }
    });
  }
}
