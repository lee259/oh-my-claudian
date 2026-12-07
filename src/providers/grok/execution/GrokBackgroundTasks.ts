import type { ProviderBackgroundTask } from '@/core/execution';
import type { ChatMessage } from '@/core/types';

type Task = Omit<ProviderBackgroundTask, 'stopping'> & {
  readonly nativeId: string;
  readonly kind: 'task' | 'subagent';
  readonly attemptId?: string;
  readonly childSessionId?: string;
};

/** Projects live work for the root session of one Grok process. */
export class GrokBackgroundTasks {
  private tasks = new Map<string, Task>();
  private readonly agents = new Map<string, Task>();
  private readonly stopping = new Set<string>();
  private disposed = false;

  constructor(private readonly changed: () => void) {}

  get hasTasks(): boolean {
    return this.tasks.size > 0 || this.agents.size > 0;
  }

  list(readChild?: (sessionId: string) => Promise<ChatMessage[] | null>): readonly ProviderBackgroundTask[] {
    return [...this.tasks.values(), ...this.agents.values()].map(({ childSessionId, ...task }) => ({
      id: task.id,
      description: task.description,
      ...(task.agentType ? { agentType: task.agentType } : {}),
      ...(childSessionId && readChild ? {
        readTranscript: () => this.disposed ? Promise.resolve(null) : readChild(childSessionId),
      } : {}),
      ...(this.stopping.has(task.id) ? { stopping: true } : {}),
    }));
  }

  observe(update: unknown, sessionId: string, live: boolean): void {
    if (this.disposed || !isRecord(update)) return;
    if (update.sessionUpdate === 'background_tasks' && Array.isArray(update.tasks)) {
      this.replaceTasks(update.tasks);
      return;
    }
    if (!live) return;
    if (update.sessionUpdate === 'task_backgrounded') {
      const nativeId = readText(update.task_id);
      if (!nativeId) return;
      const task = toShellTask(nativeId, update);
      if (JSON.stringify(this.tasks.get(nativeId)) !== JSON.stringify(task)) {
        this.tasks.set(nativeId, task);
        this.changed();
      }
      return;
    }
    if (update.sessionUpdate === 'task_completed') {
      const nativeId = isRecord(update.task_snapshot) && readText(update.task_snapshot.task_id);
      const task = nativeId ? this.tasks.get(nativeId) : undefined;
      if (task) {
        this.tasks.delete(task.nativeId);
        this.stopping.delete(task.id);
        this.changed();
      }
      return;
    }
    const nativeId = readText(update.subagent_id);
    if (!nativeId) return;
    const previous = this.agents.get(nativeId);
    const attemptId = readText(update.attempt_id);
    if (update.sessionUpdate === 'subagent_spawned' && update.parent_session_id === sessionId) {
      const agent: Task = {
        id: JSON.stringify(['subagent', nativeId, attemptId]),
        description: readText(update.description) ?? nativeId,
        agentType: readText(update.subagent_type),
        kind: 'subagent',
        nativeId,
        attemptId,
        childSessionId: update.child_session_id !== sessionId ? readText(update.child_session_id) : undefined,
      };
      if (JSON.stringify(previous) === JSON.stringify(agent)) return;
      if (previous && previous.id !== agent.id) this.stopping.delete(previous.id);
      this.agents.set(nativeId, agent);
    } else if (update.sessionUpdate === 'subagent_finished' && previous && previous.attemptId === attemptId) {
      this.agents.delete(nativeId);
      this.stopping.delete(previous.id);
    } else {
      return;
    }
    this.changed();
  }

  async stop(id: string, stopNative: (task: Task) => Promise<boolean>): Promise<boolean> {
    const task = [...this.tasks.values(), ...this.agents.values()].find(task => task.id === id);
    if (this.disposed || !task || this.stopping.has(id)) return false;
    this.stopping.add(id);
    this.changed();

    try {
      if (await stopNative(task)) return !this.disposed;
      this.clearStopping(id);
      return false;
    } catch (error) {
      if (!this.clearStopping(id)) return false;
      throw error;
    }
  }

  dispose(): void {
    const hadTasks = this.hasTasks;
    this.disposed = true;
    this.tasks.clear();
    this.agents.clear();
    this.stopping.clear();
    if (hadTasks) this.changed();
  }

  private replaceTasks(snapshot: unknown[]): void {
    const next = new Map<string, Task>();
    for (const item of snapshot) {
      if (!isRecord(item) || item.status !== 'running') continue;
      const nativeId = readText(item.task_id);
      if (!nativeId) continue;
      next.set(nativeId, toShellTask(nativeId, item));
    }
    if (JSON.stringify([...this.tasks.values()]) === JSON.stringify([...next.values()])) return;
    for (const [nativeId, task] of this.tasks) {
      if (!next.has(nativeId)) this.stopping.delete(task.id);
    }
    this.tasks = next;
    this.changed();
  }

  private clearStopping(id: string): boolean {
    if (!this.stopping.delete(id)) return false;
    this.changed();
    return true;
  }
}

function toShellTask(nativeId: string, data: Record<string, unknown>): Task {
  return {
    id: JSON.stringify(['task', nativeId]),
    description: readText(data.description) ?? readText(data.display_command) ?? readText(data.command) ?? nativeId,
    kind: 'task',
    nativeId,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}
