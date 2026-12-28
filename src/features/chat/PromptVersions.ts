import type { ProviderCapabilities } from '@/core/providers/types';
import { type ChatMessage, type ConversationMeta, isCanonicalUserMessage } from '@/core/types';
import { PromptFamilies } from '@/core/types/PromptFamilies';

export function canEditAtCheckpoint(capabilities: ProviderCapabilities): boolean {
  return capabilities.supportsFork && capabilities.forkMode === 'checkpoint';
}

/** Project edit forks without merging unrelated manual forks or native runtimes. */
export class PromptVersions {
  private readonly editedTurns: Set<number>;
  private readonly byId: Map<string, ConversationMeta>;

  constructor(private readonly rows: readonly ConversationMeta[], private readonly current?: string | null) {
    this.editedTurns = new Set(rows.flatMap(row => row.origin?.editTurn ? [row.origin.editTurn] : []));
    this.byId = new Map(rows.map(row => [row.id, row]));
  }

  private path(row: ConversationMeta, through: number): string[] {
    const seen = new Set<string>();
    const edits: string[] = [];
    let limit = through;
    while (!row.pendingEdit && row.origin?.kind === 'fork' && row.origin.editTurn && row.origin.sourceConversationId) {
      if (seen.has(row.id)) break;
      seen.add(row.id);
      const parent = this.byId.get(row.origin.sourceConversationId);
      if (!parent || parent.providerId !== row.providerId) break;
      if (row.origin.editTurn <= limit) {
        edits.push(row.id);
        limit = row.origin.editTurn - 1;
      }
      row = parent;
    }
    return [row.id, ...edits.reverse()];
  }

  private preferred(previous: ConversationMeta | undefined, next: ConversationMeta): ConversationMeta {
    if (!previous) return next;
    if (!!previous.isArchived !== !!next.isArchived) return previous.isArchived ? next : previous;
    if (!!previous.pendingEdit !== !!next.pendingEdit) return previous.pendingEdit ? next : previous;
    if (next.id === this.current) return next;
    if (previous.id === this.current) return previous;
    return next.lastActivityAt > previous.lastActivityAt ? next : previous;
  }

  history(): ConversationMeta[] {
    const families = new PromptFamilies(this.rows);
    const groups = new Map<string, ConversationMeta>();
    for (const row of this.rows) {
      const root = families.root(row.id);
      groups.set(root, this.preferred(groups.get(root), row));
    }
    return [...groups].map(([id, selected]) => {
      const family = families.members(id);
      if (family.length === 1) return selected;
      return {
        ...selected, title: this.byId.get(id)!.title,
        isPinned: family.some(item => item.isPinned),
        lastActivityAt: Math.max(...family.map(item => item.lastActivityAt)),
      };
    });
  }

  activeHistory(): ConversationMeta[] {
    return this.history().filter(item => !item.isArchived);
  }

  /** Truncating either endpoint would detach the version from its original prompt. */
  protectsPrefix(messages: readonly ChatMessage[], index: number): boolean {
    const current = this.current && this.byId.get(this.current);
    if (!current) return false;
    const retained = messages.slice(0, index).filter(isCanonicalUserMessage).length;
    return this.rows.some(row => {
      const origin = row.origin;
      if (origin?.kind !== 'fork' || !origin.editTurn || origin.editTurn <= retained) return false;
      const parent = this.byId.get(origin.sourceConversationId ?? '');
      return !!parent && parent.providerId === row.providerId
        && (current === row || current === parent);
    });
  }

  controls(messages: readonly ChatMessage[], id: string, checkpointFork: boolean) {
    const point = promptPosition(messages, id, checkpointFork);
    if (!point) return null;
    const versions = this.at(point.turn);
    const editable = point.editable;
    return editable || versions.length ? { turn: point.turn, editable, versions } : null;
  }

  at(turn: number): string[] {
    if (!this.editedTurns.has(turn)) return [];
    const current = this.current && this.byId.get(this.current);
    if (!current) return [];
    const prefix = JSON.stringify(this.path(current, turn - 1));
    const versions = new Map<string, ConversationMeta>();
    for (const row of this.rows) {
      if (JSON.stringify(this.path(row, turn - 1)) !== prefix) continue;
      const key = this.path(row, turn).at(-1)!;
      versions.set(key, this.preferred(versions.get(key), row));
    }
    if (versions.size < 2) return [];
    return [...versions.keys()].sort((a, b) => this.byId.get(a)!.createdAt - this.byId.get(b)!.createdAt)
      .map(key => versions.get(key)!.id);
  }
}

function promptPosition(messages: readonly ChatMessage[], id: string, checkpointFork: boolean) {
  const index = messages.findIndex(message => message.id === id);
  if (index < 0 || !isCanonicalUserMessage(messages[index])) return null;
  const turn = messages.slice(0, index).filter(isCanonicalUserMessage).length + 1;
  if (turn === 1) return { turn, editable: true };
  const previous = messages[index - 1];
  if (!checkpointFork || previous.role !== 'assistant' || previous.isInterrupt
    || previous.isAutomaticResponse || !previous.assistantMessageId) return { turn, editable: false };
  return { turn, editable: true, checkpoint: previous.assistantMessageId };
}

export function editPoint(messages: readonly ChatMessage[], id: string, checkpointFork: boolean) {
  const point = promptPosition(messages, id, checkpointFork);
  if (!point?.editable) return null;
  return point.checkpoint ? { turn: point.turn, checkpoint: point.checkpoint } : { turn: point.turn };
}
