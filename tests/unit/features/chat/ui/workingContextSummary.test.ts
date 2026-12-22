import type { ChatMessage } from '@/core/types';
import { collectWorkingContextFiles } from '@/features/chat/ui/workingContextSummary';

function assistantMessage(id: string, toolCalls: ChatMessage['toolCalls']): ChatMessage {
  return { id, role: 'assistant', content: '', timestamp: 0, toolCalls };
}

describe('collectWorkingContextFiles', () => {
  it('deduplicates read and edited files and orders edited files before read-only files', () => {
    const messages: ChatMessage[] = [
      assistantMessage('a1', [
        { id: 'r1', name: 'Read', input: { file_path: 'okr/Q1.md' }, status: 'completed' },
        { id: 'r2', name: 'Read', input: { file_path: 'okr/Q2.md' }, status: 'completed' },
        { id: 'r3', name: 'Read', input: { file_path: 'draft.md:10-20' }, status: 'completed' },
        {
          id: 'e1',
          name: 'Edit',
          input: { file_path: 'draft.md' },
          status: 'completed',
          diffData: { filePath: 'draft.md', diffLines: [], stats: { added: 5, removed: 1 } },
        },
        { id: 'r4', name: 'Read', input: { file_path: 'okr/Q1.md' }, status: 'completed' },
        { id: 'pending', name: 'Read', input: { file_path: 'ignored.md' }, status: 'running' },
      ]),
    ];

    expect(collectWorkingContextFiles(messages)).toEqual([
      {
        path: 'draft.md',
        kind: 'edited',
        readCount: 1,
        editCount: 1,
        added: 5,
        removed: 1,
        hasDiffStats: true,
      },
      {
        path: 'okr/Q1.md',
        kind: 'read',
        readCount: 2,
        editCount: 0,
        added: 0,
        removed: 0,
        hasDiffStats: false,
      },
      {
        path: 'okr/Q2.md',
        kind: 'read',
        readCount: 1,
        editCount: 0,
        added: 0,
        removed: 0,
        hasDiffStats: false,
      },
    ]);
  });

  it('expands multi-file apply_patch edits with per-file diff stats', () => {
    const messages: ChatMessage[] = [
      assistantMessage('a1', [
        {
          id: 'p1',
          name: 'apply_patch',
          presentation: { name: 'Edit', summary: 'Morning.md +1' },
          input: {
            changes: [
              { path: 'Morning.md', kind: 'update', diff: '@@ -1 +1,2 @@\n-Coffee\n+Latte\n+Toast' },
              { path: 'Evening.md', kind: 'update', diff: '@@ -1 +1 @@\n-Tea\n+Cocoa' },
            ],
          },
          status: 'completed',
        },
      ]),
    ];

    expect(collectWorkingContextFiles(messages)).toEqual([
      {
        path: 'Evening.md',
        kind: 'edited',
        readCount: 0,
        editCount: 1,
        added: 1,
        removed: 1,
        hasDiffStats: true,
      },
      {
        path: 'Morning.md',
        kind: 'edited',
        readCount: 0,
        editCount: 1,
        added: 2,
        removed: 1,
        hasDiffStats: true,
      },
    ]);
  });
});
