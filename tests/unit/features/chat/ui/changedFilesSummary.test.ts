import type { ChatMessage } from '@/core/types';
import { collectChangedFiles, snapshotDiffLines } from '@/features/chat/ui/changedFilesSummary';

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
    const snapshot = snapshotDiffLines(file);
    expect(snapshot).toHaveLength(lines.length + 1);
    expect(snapshot[0]).toEqual(first);
    expect(snapshot[1]).toEqual(lines[0]);
    expect(snapshot.at(-1)).toEqual(lines.at(-1));
    expect(file.latestToolId).toBe('second');
    expect(summary.totalAdded).toBe(lines.length);
  });

  it('orders repeated edits without scanning the accumulated paths for each edit', () => {
    const paths = Array.from({ length: 100 }, (_, i) => 'notes/file-' + i + '.md');
    const edits = [...paths, ...paths.slice().reverse(), paths[50]];
    const messages = edits.map((filePath, i) => assistantMessage('m' + i, [{
      id: 'e' + i, name: 'Edit', input: { file_path: filePath }, status: 'completed',
      diffData: { filePath, diffLines: [{ type: 'insert', text: String(i) }], stats: { added: 1, removed: 0 } },
    }]));

    const indexOf = jest.spyOn(Array.prototype, 'indexOf');
    let summary: ReturnType<typeof collectChangedFiles>;
    let scans: number;
    try {
      summary = collectChangedFiles(messages);
      scans = indexOf.mock.calls.filter(([value]) => typeof value === 'string' && value.startsWith('notes/')).length;
    } finally {
      indexOf.mockRestore();
    }
    expect(scans).toBe(0);
    expect(summary.files.map(file => file.path)).toEqual([paths[50], ...paths.filter(path => path !== paths[50])]);
    expect(summary.files[0]).toMatchObject({ editCount: 3, latestMessageId: 'm200', latestToolId: 'e200' });
    expect(snapshotDiffLines(summary.files[0]).map(line => line.text)).toEqual(['50', '149', '200']);
    expect(summary.totalAdded).toBe(201);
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
          diffChunks: [],
          latestMessageId: 'a2',
          latestToolId: 'e2',
        },
        {
          path: 'notes/Summary.md',
          editCount: 1,
          added: 12,
          removed: 0,
          hasDiffStats: true,
          diffChunks: [],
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
          diffChunks: [],
          latestMessageId: 'a1',
          latestToolId: 'n1',
        },
      ],
      totalAdded: 0,
      totalRemoved: 0,
      hasDiffStats: false,
    });
  });

  it('extracts every file and diff stats from multi-file Codex apply_patch calls', () => {
    const messages: ChatMessage[] = [
      assistantMessage('a1', [
        {
          id: 'p1',
          name: 'apply_patch',
          presentation: { name: 'Edit', summary: 'notes/a.md +1' },
          input: {
            changes: [
              { path: 'notes/a.md', kind: 'update', diff: '@@ -1 +1 @@\n-old a\n+new a' },
              { path: 'notes/b.md', kind: 'add', diff: '@@ -0,0 +1,2 @@\n+line 1\n+line 2' },
            ],
          },
          status: 'completed',
        },
      ]),
    ];

    const result = collectChangedFiles(messages);
    expect(result.files.map(file => file.path)).toEqual(['notes/b.md', 'notes/a.md']);
    expect(result.files[0]).toMatchObject({ path: 'notes/b.md', added: 2, removed: 0, hasDiffStats: true });
    expect(result.files[1]).toMatchObject({ path: 'notes/a.md', added: 1, removed: 1, hasDiffStats: true });
    expect(result.totalAdded).toBe(3);
    expect(result.totalRemoved).toBe(1);
    expect(result.hasDiffStats).toBe(true);
  });

  it('tracks per-file undo receipts independently across a multi-file apply_patch', () => {
    const patchTool = {
      id: 'p1',
      name: 'apply_patch',
      input: {
        patch: [
          '*** Begin Patch',
          '*** Update File: notes/a.md',
          '@@',
          '-old a',
          '+new a',
          '*** Update File: notes/b.md',
          '@@',
          '-old b',
          '+new b',
          '*** End Patch',
        ].join('\n'),
      },
      status: 'completed' as const,
    };
    const receiptB = { path: 'notes/b.md', count: 1 };
    const result = collectChangedFiles([assistantMessage('a1', [patchTool])], {
      resolve: path => path,
      lookup: (path, tool) => (tool === patchTool && path === 'notes/b.md' ? receiptB : null),
      reverted: (tool, path) => tool === patchTool && path === 'notes/a.md',
      restore: async () => true,
    });

    expect(result.files).toEqual([
      expect.objectContaining({ path: 'notes/b.md', undo: receiptB }),
      expect.objectContaining({ path: 'notes/a.md', undo: undefined }),
    ]);
  });
});
