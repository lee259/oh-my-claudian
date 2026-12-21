import type { ConversationMeta } from '../../../core/types';

export interface HistoryProjectionOptions {
  conversations: readonly ConversationMeta[];
  sessionScope?: 'active' | 'archived';
  searchQuery?: string;
  groupNames?: ReadonlyMap<string, string>;
  previousVisibleCount?: number;
  visibleCount?: number;
  pageSize?: number;
}

export interface HistoryProjection {
  filteredConversations: ConversationMeta[];
  visibleCount: number;
  pageSize: number;
  visibleConversationTotal: number;
  searchTerms: string[];
  hasResults: boolean;
}

export function projectHistory(options: HistoryProjectionOptions): HistoryProjection {
  const scopedConversations = options.sessionScope === 'archived'
    ? options.conversations.filter(conversation => conversation.isArchived)
    : options.sessionScope === 'active'
      ? options.conversations.filter(conversation => !conversation.isArchived)
      : [...options.conversations];
  const searchTerms = (options.searchQuery ?? '')
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const filteredConversations = scopedConversations
    .filter((conversation) => {
      if (searchTerms.length === 0) return true;
      const searchableText = [conversation.title, conversation.currentNote ?? '', options.groupNames?.get(conversation.id) ?? '']
        .join('\n')
        .toLocaleLowerCase();
      return searchTerms.every(term => searchableText.includes(term));
    })
    .sort((left, right) => (
      right.lastActivityAt - left.lastActivityAt
      || left.title.localeCompare(right.title, undefined, { sensitivity: 'base', numeric: true })
      || left.id.localeCompare(right.id)
    ));
  const pageSize = Math.max(1, options.pageSize ?? 100);
  const visibleCount = Math.max(
    pageSize,
    options.visibleCount ?? options.previousVisibleCount ?? 0,
  );

  return {
    filteredConversations,
    visibleCount,
    pageSize,
    visibleConversationTotal: filteredConversations.length,
    searchTerms,
    hasResults: filteredConversations.length > 0,
  };
}

export interface BranchRow {
  id: string;
  title: string;
  createdAt: number;
  depth: number;
  childCount: number;
}

/** Resolve only explicit local fork links. A missing or archived parent ends the visible path. */
export function projectBranchTree(conversations: readonly ConversationMeta[], anchorId: string): BranchRow[] {
  const active = new Map<string, ConversationMeta>();
  const children = new Map<string, ConversationMeta[]>();
  for (const conversation of conversations) {
    if (conversation.isArchived || active.has(conversation.id)) continue;
    active.set(conversation.id, conversation);
    const origin = conversation.origin;
    if (origin?.kind !== 'fork' || !origin.sourceConversationId) continue;
    const siblings = children.get(origin.sourceConversationId) ?? [];
    siblings.push(conversation);
    children.set(origin.sourceConversationId, siblings);
  }

  let root = active.get(anchorId);
  if (!root) return [];
  const path = new Set<string>();
  while (root.origin?.kind === 'fork' && root.origin.sourceConversationId) {
    if (path.has(root.id)) return [];
    path.add(root.id);
    const parent = active.get(root.origin.sourceConversationId);
    if (!parent) break;
    root = parent;
  }

  const rows: BranchRow[] = [];
  const stack = [{ conversation: root, depth: 0 }];
  while (stack.length) {
    const { conversation, depth } = stack.pop()!;
    const { id, title, createdAt } = conversation;
    const forks = children.get(id) ?? [];
    rows.push({ id, title, createdAt, depth, childCount: forks.length });
    forks.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    for (const fork of forks) stack.push({ conversation: fork, depth: depth + 1 });
  }
  return rows.length > 1 ? rows : [];
}
