import type { ChatMessage } from '@/core/types';
import { collectChangedFiles } from '@/features/chat/ui/changedFilesSummary';

function assistantMessage(id: string, toolCalls: ChatMessage['toolCalls']): ChatMessage {
  return {
    id,
    role: 'assistant',
    content: '',
    timestamp: 0,
    toolCalls,
  };
}

describe('collectChangedFiles', () => {
  it('returns an empty collection when no file edits completed', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'Review notes', timestamp: 0 },
      assistantMessage('a1', [
        { id: 't1', name: 'Read', input: { file_path: 'notes/a.md' }, status: 'completed' },
        { id: 't2', name: 'Edit', input: { file_path: 'notes/a.md' }, status: 'running' },
        { id: 't3', name: 'Write', input: { file_path: 'notes/b.md' }, status: 'error' },
      ]),
    ];

    expect(collectChangedFiles(messages)).toEqual({
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
      hasDiffStats: false,
    });
  });

  it('keeps all lines when a later edit exceeds the JS argument limit', () => {
    const filePath = 'notes/export.md';
    const first = { type: 'delete' as const, text: 'before' };
    const lines = Array.from({ length: 150_000 }, (_, i) => ({
      type: 'insert' as const, text: String(i),
    }));
    const summary = collectChangedFiles([assistantMessage('a', [
      { id: 'first', name: 'Edit', input: { file_path: filePath }, status: 'completed',
        diffData: { filePath, diffLines: [first], stats: { added: 0, removed: 1 } } },
      { id: 'second', name: 'Write', input: { file_path: filePath }, status: 'completed',
        diffData: { filePath, diffLines: lines, stats: { added: lines.length, removed: 0 } } },
    ])]);
    expect(summary.files).toHaveLength(1);
    const [file] = summary.files;
    expect(file.diffLines).toHaveLength(lines.length + 1);
    expect(file.diffLines[0]).toEqual(first);
    expect(file.diffLines[1]).toEqual(lines[0]);
    expect(file.diffLines.at(-1)).toEqual(lines.at(-1));
    expect(file.latestToolId).toBe('second');
    expect(summary.totalAdded).toBe(lines.length);
  });

  it('aggregates repeated edits to the same file and orders most recent edits first', () => {
    const messages: ChatMessage[] = [
      assistantMessage('a1', [
        {
          id: 'e1',
          name: 'Edit',
          input: { file_path: 'notes/Draft.md' },
          status: 'completed',
          diffData: { filePath: 'notes/Draft.md', diffLines: [], stats: { added: 5, removed: 1 } },
        },
        {
          id: 'w1',
          name: 'Write',
          input: { file_path: 'notes/Summary.md' },
          status: 'completed',
          diffData: { filePath: 'notes/Summary.md', diffLines: [], stats: { added: 12, removed: 0 } },
        },
      ]),
      assistantMessage('a2', [
        {
          id: 'e2',
          name: 'Edit',
          input: { file_path: 'notes/Draft.md:42' },
          status: 'completed',
          diffData: { filePath: 'notes/Draft.md', diffLines: [], stats: { added: 1, removed: 2 } },
        },
      ]),
    ];

    expect(collectChangedFiles(messages)).toEqual({
      files: [
        {
          path: 'notes/Draft.md',
          editCount: 2,
          added: 6,
          removed: 3,
          hasDiffStats: true,
          diffLines: [],
          latestMessageId: 'a2',
          latestToolId: 'e2',
        },
        {
          path: 'notes/Summary.md',
          editCount: 1,
          added: 12,
          removed: 0,
          hasDiffStats: true,
          diffLines: [],
          latestMessageId: 'a1',
          latestToolId: 'w1',
        },
      ],
      totalAdded: 18,
      totalRemoved: 3,
      hasDiffStats: true,
    });
  });

  it('supports notebook edits and edits without diffData', () => {
    const messages: ChatMessage[] = [
      assistantMessage('a1', [
        {
          id: 'n1',
          name: 'NotebookEdit',
          input: { notebook_path: 'analysis/report.ipynb' },
          status: 'completed',
        },
      ]),
    ];

    expect(collectChangedFiles(messages)).toEqual({
      files: [
        {
          path: 'analysis/report.ipynb',
          editCount: 1,
          added: 0,
          removed: 0,
          hasDiffStats: false,
          diffLines: [],
          latestMessageId: 'a1',
          latestToolId: 'n1',
        },
      ],
      totalAdded: 0,
      totalRemoved: 0,
      hasDiffStats: false,
    });
  });
});
