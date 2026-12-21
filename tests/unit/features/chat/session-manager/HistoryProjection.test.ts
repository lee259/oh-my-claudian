import type { ConversationMeta } from '@/core/types';
import { projectBranchTree, projectHistory } from '@/features/chat/session-manager/HistoryProjection';

function createConversation(
  id: string,
  overrides: Partial<ConversationMeta> = {},
): ConversationMeta {
  return {
    id,
    providerId: 'claude',
    title: id,
    createdAt: 1,
    lastActivityAt: 1,
    messageCount: 0,
    preview: '',
    ...overrides,
  };
}

describe('HistoryProjection', () => {
  it('filters by session scope and all search terms before sorting', () => {
    const projection = projectHistory({
      conversations: [
        createConversation('archived-plan', {
          isArchived: true,
          title: 'Archived release plan',
          lastActivityAt: 30,
        }),
        createConversation('active-old', {
          title: 'Release notes',
          lastActivityAt: 10,
        }),
        createConversation('active-new', {
          title: 'Release plan',
          lastActivityAt: 20,
        }),
      ],
      sessionScope: 'active',
      searchQuery: 'release plan',
    });

    expect(projection.filteredConversations.map(({ id }) => id)).toEqual(['active-new']);
    expect(projection.hasResults).toBe(true);
    expect(projection.searchTerms).toEqual(['release', 'plan']);
  });

  it('searches linked-note paths and preserves activity ordering', () => {
    const projection = projectHistory({
      conversations: [
        createConversation('older', {
          currentNote: 'Projects/Plan.md',
          lastActivityAt: 10,
        }),
        createConversation('newer', {
          currentNote: 'Projects/Plan.md',
          lastActivityAt: 30,
        }),
        createConversation('other', {
          currentNote: 'Notes/Other.md',
          lastActivityAt: 40,
        }),
      ],
      searchQuery: 'projects plan',
    });

    expect(projection.filteredConversations.map(({ id }) => id)).toEqual(['newer', 'older']);
    expect(projection.visibleConversationTotal).toBe(2);
  });

  it('keeps archived scope and pagination state', () => {
    const projection = projectHistory({
      conversations: [
        createConversation('archived', { isArchived: true, lastActivityAt: 30 }),
        createConversation('active', { lastActivityAt: 20 }),
      ],
      sessionScope: 'archived',
      previousVisibleCount: 50,
      visibleCount: 75,
      pageSize: 20,
    });

    expect(projection.filteredConversations.map(({ id }) => id)).toEqual(['archived']);
    expect(projection.visibleCount).toBe(75);
    expect(projection.pageSize).toBe(20);
  });
});

describe('projectBranchTree', () => {
  const fork = (id: string, sourceConversationId: string, createdAt = 1) =>
    createConversation(id, { createdAt, origin: { kind: 'fork', sourceConversationId } });

  it('finds the whole family from a leaf in creation order without changing history order', () => {
    const conversations = [
      fork('b', 'root', 3), fork('leaf', 'a'), createConversation('root'), fork('a', 'root', 2),
      createConversation('other', { origin: { kind: 'subagent', sourceConversationId: 'root' } }),
    ];
    expect(projectBranchTree(conversations, 'leaf').map(row => [row.id, row.depth, row.childCount]))
      .toEqual([['root', 0, 2], ['a', 1, 1], ['leaf', 2, 0], ['b', 1, 0]]);
    expect(conversations[0].id).toBe('b');
  });

  it('stops at archived and missing parents and skips cycles and lone conversations', () => {
    const rows = [createConversation('root', { isArchived: true }), fork('a', 'root'), fork('b', 'a')];
    expect(projectBranchTree(rows, 'b').map(row => row.id)).toEqual(['a', 'b']);
    expect(projectBranchTree(rows, 'root')).toEqual([]);
    expect(projectBranchTree([fork('a', 'missing')], 'a')).toEqual([]);
    expect(projectBranchTree([fork('a', 'b'), fork('b', 'a')], 'b')).toEqual([]);
  });
});

it('matches project names as well as titles and linked notes', () => {
  const result = projectHistory({
    conversations: [createConversation('report'), createConversation('other')],
    searchQuery: 'planning report', groupNames: new Map([['report', 'Planning']]),
  });
  expect(result.filteredConversations.map(c => c.id)).toEqual(['report']);
});
