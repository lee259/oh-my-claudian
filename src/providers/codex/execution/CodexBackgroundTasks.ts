import type { ProviderBackgroundTask } from '@/core/execution';

import { mapCodexThreadTranscript } from '../history/CodexThreadTranscript';
import type {
  ItemCompletedNotification,
  ItemStartedNotification,
  ThreadReadResult,
  TurnCompletedNotification,
  TurnStartedNotification,
} from '../runtime/codexAppServerTypes';
import { CodexRpcResponseError, type CodexRpcTransport } from '../runtime/CodexRpcTransport';

const TERMINAL_POLL_MS = 2_000;
const TERMINAL_LIST_TIMEOUT_MS = 5_000;

interface NativeTerminal {
  readonly itemId: string;
  readonly processId: string;
  readonly command: string;
}

interface TerminalLaunch {
  readonly turnId: string;
  readonly processId: string;
  turnFinished: boolean;
}

interface ThreadWork {
  readonly description?: string;
  activeTurnId?: string;
  readonly launches: Map<string, TerminalLaunch>;
  terminals: readonly NativeTerminal[];
}

type StopTarget =
  | { kind: 'terminal'; threadId: string; processId: string }
  | { kind: 'agent'; threadId: string; turnId: string };

interface TaskEntry extends ProviderBackgroundTask {
  readonly target: StopTarget;
}

/** Live work from the app-server process owned by one Codex execution session. */
export class CodexBackgroundTasks {
  private readonly threads = new Map<string, ThreadWork>();
  private readonly stopping = new Set<string>();
  private entries: readonly TaskEntry[] = [];
  private projectionKey = JSON.stringify([false, []]);
  private generation = 0;
  private listSupported = true;
  private refreshRequested = false;
  private refreshing = false;
  private timer: number | ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly sessionId: string,
    private readonly getRootThread: () => string | null,
    private readonly getTransport: () => CodexRpcTransport | null,
    private readonly onChange: () => void,
  ) {}

  get tasks(): readonly ProviderBackgroundTask[] {
    const generation = this.generation;
    const transport = this.getTransport();
    const root = this.getRootThread();
    return this.entries.map(({ id, description, stopping, target }) => ({
      id, description, ...(stopping ? { stopping } : {}),
      ...(target.kind === 'agent' && transport && root ? {
        readTranscript: async () => {
          const isCurrent = () => generation === this.generation && this.getTransport() === transport
            && this.getRootThread() === root;
          if (!isCurrent()) return null;
          const { thread } = await transport.request<ThreadReadResult>(
            'thread/read', { threadId: target.threadId, includeTurns: true }, TERMINAL_LIST_TIMEOUT_MS,
          );
          return isCurrent() && thread.id === target.threadId ? mapCodexThreadTranscript(thread) : null;
        },
      } : {}),
    }));
  }

  get hasTerminalWork(): boolean {
    return [...this.threads.values()].some(thread => thread.launches.size > 0);
  }

  get hasRunningAgent(): boolean {
    return this.entries.some(entry => entry.target.kind === 'agent');
  }

  observe(method: string, params: unknown): void {
    switch (method) {
      case 'item/started':
      case 'item/completed':
        this.observeItem(method, params as ItemStartedNotification | ItemCompletedNotification);
        return;
      case 'turn/started': {
        const { threadId, turn } = params as TurnStartedNotification;
        const child = this.threads.get(threadId);
        if (child?.description) {
          child.activeTurnId = turn.id;
          this.publish();
        }
        return;
      }
      case 'turn/completed': {
        const { threadId, turn } = params as TurnCompletedNotification;
        const thread = this.threads.get(threadId);
        if (!thread) return;
        if (thread.activeTurnId === turn.id) thread.activeTurnId = undefined;
        for (const launch of thread.launches.values()) {
          if (launch.turnId === turn.id) launch.turnFinished = true;
        }
        this.publish();
        if (thread.launches.size) this.requestRefresh();
        return;
      }
      case 'thread/closed': {
        const { threadId } = params as { threadId: string };
        if (this.threads.delete(threadId)) this.publish();
      }
    }
  }

  async stop(id: string): Promise<boolean> {
    const task = this.entries.find(entry => entry.id === id);
    const transport = this.getTransport();
    if (!task || !transport || task.stopping) return false;

    const generation = this.generation;
    const { target } = task;
    this.stopping.add(id);
    this.publish();
    try {
      if (target.kind === 'agent') {
        await transport.request('turn/interrupt', { threadId: target.threadId, turnId: target.turnId });
      } else {
        const result = await transport.request<{ terminated: boolean }>(
          'thread/backgroundTerminals/terminate', { threadId: target.threadId, processId: target.processId },
        );
        if (this.generation !== generation) return false;
        this.requestRefresh();
        if (!result.terminated) {
          this.stopping.delete(id);
          this.publish();
          return false;
        }
      }
      return this.generation === generation;
    } catch (error) {
      if (this.generation !== generation || !this.stopping.delete(id)) return false;
      this.publish();
      throw error;
    }
  }

  reset(): void {
    this.generation += 1;
    this.refreshRequested = false;
    this.refreshing = false;
    this.listSupported = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.threads.clear();
    this.stopping.clear();
    this.publish();
  }

  private observeItem(method: string, { threadId, turnId, item }: ItemStartedNotification | ItemCompletedNotification): void {
    const isRoot = threadId === this.getRootThread();
    const thread = this.threads.get(threadId);
    if (!isRoot && !thread) return;
    if (item.type === 'subAgentActivity' && item.kind === 'started') {
      this.registerChild(item.agentThreadId, item.agentPath);
    } else if (item.type === 'collabAgentToolCall' && method === 'item/completed' && item.tool === 'spawnAgent'
      && item.status === 'completed' && item.senderThreadId === threadId) {
      for (const id of item.receiverThreadIds ?? []) this.registerChild(id, item.prompt?.trim() || id);
    } else if (item.type === 'commandExecution' && this.listSupported) {
      if (method === 'item/started' && typeof item.processId === 'string' && item.processId) {
        const owner = thread ?? { launches: new Map<string, TerminalLaunch>(), terminals: [] };
        owner.launches.set(item.id, { turnId, processId: item.processId, turnFinished: false });
        this.threads.set(threadId, owner);
        this.publish();
      } else if (method === 'item/completed' && thread?.launches.get(item.id)?.turnFinished) {
        this.requestRefresh();
      }
    }
  }

  private registerChild(id: string, description: string): void {
    if (!id || id === this.getRootThread() || this.threads.has(id)) return;
    this.threads.set(id, { description: description || id, launches: new Map(), terminals: [] });
  }

  private requestRefresh(): void {
    if (!this.listSupported) return;
    this.refreshRequested = true;
    if (this.refreshing) return;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
    this.refreshing = true;
    void this.refresh(this.generation);
  }

  private async refresh(generation: number): Promise<void> {
    const transport = this.getTransport();
    if (!transport) {
      this.refreshing = false;
      return;
    }
    do {
      this.refreshRequested = false;
      const owners = [...this.threads].filter(([, work]) => [...work.launches.values()]
        .some(launch => launch.turnFinished));
      for (const [threadId, work] of owners) {
        try {
          const terminals = await listTerminals(transport, threadId);
          if (this.generation !== generation) return;
          if (this.threads.get(threadId) !== work) continue;
          work.terminals = terminals;
          const listed = new Map(terminals.map(terminal => [terminal.itemId, terminal.processId]));
          for (const [itemId, launch] of work.launches) {
            if (launch.turnFinished && listed.get(itemId) !== launch.processId) work.launches.delete(itemId);
          }
        } catch (error) {
          if (this.generation !== generation) return;
          if (error instanceof CodexRpcResponseError && error.code === -32601) {
            this.listSupported = false;
            for (const owner of this.threads.values()) {
              owner.launches.clear();
              owner.terminals = [];
            }
            break;
          }
          // A transient listing failure cannot prove old terminals have exited.
        }
      }
      this.publish();
    } while (this.refreshRequested && this.listSupported);
    this.refreshing = false;
    if ([...this.threads.values()].some(work => [...work.launches.values()].some(launch => launch.turnFinished))) {
      this.timer = window.setTimeout(() => this.requestRefresh(), TERMINAL_POLL_MS);
    }
  }

  private publish(): void {
    const entries: TaskEntry[] = [];
    for (const [threadId, work] of this.threads) {
      if (work.description && work.activeTurnId) {
        this.addEntry(entries, ['agent', threadId, work.activeTurnId], work.description,
          { kind: 'agent', threadId, turnId: work.activeTurnId });
      }
      for (const terminal of work.terminals) {
        const launch = work.launches.get(terminal.itemId);
        if (!launch?.turnFinished || launch.processId !== terminal.processId) continue;
        const description = work.description ? `${terminal.command} · ${work.description}` : terminal.command;
        this.addEntry(entries, ['terminal', threadId, terminal.itemId, terminal.processId], description,
          { kind: 'terminal', threadId, processId: terminal.processId });
      }
    }
    const ids = new Set(entries.map(entry => entry.id));
    for (const id of this.stopping) if (!ids.has(id)) this.stopping.delete(id);
    this.entries = entries;
    const key = JSON.stringify([this.hasTerminalWork, this.tasks]);
    if (key === this.projectionKey) return;
    this.projectionKey = key;
    this.onChange();
  }

  private addEntry(entries: TaskEntry[], key: string[], description: string, target: StopTarget): void {
    const id = JSON.stringify([this.sessionId, this.generation, ...key]);
    entries.push({ id, description, target, stopping: this.stopping.has(id) });
  }
}

async function listTerminals(transport: CodexRpcTransport, threadId: string): Promise<NativeTerminal[]> {
  const terminals: NativeTerminal[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: { data: NativeTerminal[]; nextCursor: string | null } = await transport.request(
      'thread/backgroundTerminals/list', { threadId, ...(cursor ? { cursor } : {}) }, TERMINAL_LIST_TIMEOUT_MS,
    );
    terminals.push(...page.data);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error('Codex repeated a background terminal cursor.');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return terminals;
}
