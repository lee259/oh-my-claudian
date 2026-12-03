import type { ProviderBackgroundTask } from '@/core/execution';

import { mapOpencodeV2Messages } from '../history/OpencodeHistoryStore';
import { isRecord, type OpencodeHttpClient } from '../http/OpencodeHttpClient';
import { readOpencodeHttpMessages } from '../http/OpencodeHttpHistory';

type LiveJob = ProviderBackgroundTask & { readonly nativeId: string; readonly childSessionId?: string };

/** Live jobs belong to a single native session tree and server process. */
export class OpencodeBackgroundTasks {
  private jobs: readonly LiveJob[] = [];
  private readonly stopping = new Set<string>();
  private refreshing = false;
  private refreshRequested = false;
  private disposed = false;

  constructor(
    private readonly client: OpencodeHttpClient,
    private readonly rootSessionId: string,
    private readonly serverStartedAt: number,
    private readonly changed: () => void,
  ) {}

  get blocksIdleRelease(): boolean {
    return !this.disposed && (this.refreshing || this.jobs.length > 0);
  }

  list(): readonly ProviderBackgroundTask[] {
    return this.jobs.map(({ id, description, agentType, childSessionId }) => ({
      id, description,
      ...(agentType ? { agentType } : {}),
      ...(childSessionId ? {
        readTranscript: async () => {
          if (this.disposed) return null;
          const messages = await readOpencodeHttpMessages(this.client, childSessionId);
          return this.disposed ? null : mapOpencodeV2Messages(messages, childSessionId);
        },
      } : {}),
      ...(this.stopping.has(id) ? { stopping: true } : {}),
    }));
  }

  refresh(): void {
    if (this.disposed) return;
    this.refreshRequested = true;
    if (!this.refreshing) void this.readLatest();
  }

  async stop(taskId: string): Promise<boolean> {
    const job = this.jobs.find(job => job.id === taskId);
    if (this.disposed || !job || this.stopping.has(taskId)) return false;
    this.stopping.add(taskId);
    this.changed();
    try {
      await this.client.request(`/api/experimental/job/${encodeURIComponent(job.nativeId)}/cancel`, { method: 'POST' });
      this.refresh();
      return !this.disposed;
    } catch (error) {
      if (this.disposed || !this.stopping.delete(taskId)) return false;
      this.changed();
      throw error;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.jobs = [];
    this.stopping.clear();
  }

  private async readLatest(): Promise<void> {
    const previous = this.jobs;
    this.refreshing = true;
    const query = new URLSearchParams({ sessionID: this.rootSessionId, descendants: 'true', status: 'running' });
    do {
      this.refreshRequested = false;
      try {
        const response = await this.client.request<{ data?: unknown }>(`/api/experimental/job?${query}`, { timeoutMs: 5_000 });
        if (!this.disposed && !this.refreshRequested && Array.isArray(response?.data)) {
          this.jobs = response.data.flatMap(value => this.parse(value));
          for (const id of this.stopping) {
            if (!this.jobs.some(job => job.id === id)) this.stopping.delete(id);
          }
        }
      } catch {
        // Older servers may lack the route. Failed reads leave the last live snapshot intact.
      }
    } while (!this.disposed && this.refreshRequested);
    this.refreshing = false;
    // An empty snapshot also releases the idle guard held while the request was in flight.
    if (!this.disposed && (!this.jobs.length || JSON.stringify(previous) !== JSON.stringify(this.jobs))) this.changed();
  }

  private parse(value: unknown): LiveJob[] {
    if (!isRecord(value) || !isRecord(value.time) || typeof value.id !== 'string'
      || !value.id || typeof value.sessionID !== 'string' || value.status !== 'running'
      || (value.kind !== 'shell' && value.kind !== 'subagent')) return [];
    const started = value.time.started;
    // OpenCode persists jobs that were running when the previous server exited.
    if (typeof started !== 'number' || !Number.isFinite(started) || started < this.serverStartedAt) return [];
    const description = [value.description, value.command, value.title]
      .find((text): text is string => typeof text === 'string' && Boolean(text.trim()));
    return [{
      id: `${value.id}:${started}`,
      nativeId: value.id,
      description: description ?? value.id,
      ...(value.kind === 'subagent' && typeof value.agent === 'string' ? { agentType: value.agent } : {}),
      ...(value.kind === 'subagent' && typeof value.childSessionID === 'string'
        && value.childSessionID !== this.rootSessionId && value.childSessionID !== value.sessionID
        ? { childSessionId: value.childSessionID } : {}),
    }];
  }
}
