/** Serializes durable writes per conversation while unrelated conversations proceed independently. */
export class ConversationWriteQueue {
  private readonly persistenceQueues = new Map<string, Promise<void>>();

  pending(conversationId: string): boolean {
    return this.persistenceQueues.has(conversationId);
  }

  async flush(conversationId: string): Promise<void> {
    await this.persistenceQueues.get(conversationId);
  }

  enqueue<T>(
    conversationId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.persistenceQueues.get(conversationId)
      ?? Promise.resolve();
    const result = previous
      .catch(() => undefined)
      .then(operation);
    const barrier = result.then(
      () => undefined,
      () => undefined,
    );
    this.persistenceQueues.set(conversationId, barrier);
    void barrier.finally(() => {
      if (this.persistenceQueues.get(conversationId) === barrier) {
        this.persistenceQueues.delete(conversationId);
      }
    });
    return result;
  }
}
