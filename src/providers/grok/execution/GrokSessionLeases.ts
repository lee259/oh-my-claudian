export interface GrokSessionLeaseHolder {
  releaseIdleNativeSession(sessionId: string): Promise<boolean>;
}

/** Unified permits one process to hold a session. Active chats keep their leases. */
export class GrokSessionLeases {
  private readonly holders = new Set<GrokSessionLeaseHolder>();

  add(holder: GrokSessionLeaseHolder): () => void {
    this.holders.add(holder);
    return () => { this.holders.delete(holder); };
  }

  async release(sessionId: string): Promise<boolean> {
    const outcomes = await Promise.all([...this.holders].map(holder =>
      holder.releaseIdleNativeSession(sessionId).catch(() => false),
    ));
    return outcomes.includes(true);
  }
}
