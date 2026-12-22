import { mapCodexThreadTranscript } from '@/providers/codex/history/CodexThreadTranscript';
import type { Thread } from '@/providers/codex/runtime/codexAppServerTypes';

function createThread(items: Thread['turns'][number]['items']): Thread {
  return {
    id: 'thread-1',
    preview: '',
    ephemeral: false,
    path: '/tmp/thread-1.jsonl',
    cwd: '/workspace',
    cliVersion: '0.144.5',
    status: { type: 'idle' },
    turns: [{
      id: 'turn-1',
      items,
      status: 'completed',
      error: null,
    }],
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    name: null,
    modelProvider: 'openai',
    source: 'cli',
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
  };
}

describe('mapCodexThreadTranscript', () => {
  it('preserves tool presentation, exitCode, and blocked status from canonical items', () => {
    const messages = mapCodexThreadTranscript(createThread([
      {
        type: 'commandExecution',
        id: 'cmd-read',
        command: 'cat src/main.ts',
        cwd: '/workspace',
        processId: 'p1',
        source: 'shell',
        status: 'completed',
        commandActions: [{ type: 'read', command: 'cat src/main.ts', path: '/workspace/src/main.ts' }],
        aggregatedOutput: 'export {};',
        exitCode: 0,
        durationMs: 12,
      },
      {
        type: 'commandExecution',
        id: 'cmd-declined',
        command: 'rm -rf /tmp/test',
        cwd: '/workspace',
        processId: 'p2',
        source: 'shell',
        status: 'declined',
        commandActions: [],
        aggregatedOutput: '',
        exitCode: 1,
        durationMs: 4,
      },
      {
        type: 'mcpToolCall',
        id: 'mcp-1',
        server: 'github',
        tool: 'search_code',
        status: 'completed',
        arguments: { query: 'claudian' },
        result: { content: [{ type: 'text', text: 'found' }] },
        error: null,
      },
    ]));

    expect(messages).toHaveLength(1);
    expect(messages[0].toolCalls).toEqual([
      expect.objectContaining({
        id: 'cmd-read',
        name: 'Bash',
        presentation: { name: 'Read', summary: 'src/main.ts' },
        status: 'completed',
        exitCode: 0,
      }),
      expect.objectContaining({
        id: 'cmd-declined',
        name: 'Bash',
        status: 'blocked',
        exitCode: 1,
      }),
      expect.objectContaining({
        id: 'mcp-1',
        name: 'mcp__github__search_code',
        presentation: { name: 'github', summary: 'search_code' },
        status: 'completed',
        result: 'found',
      }),
    ]);
  });

  it('updates an existing tool in place instead of duplicating blocks when fileChange updates', () => {
    const messages = mapCodexThreadTranscript(createThread([
      {
        type: 'fileChange',
        id: 'patch-1',
        status: 'inProgress',
        changes: [{ path: '/workspace/src/a.ts', kind: 'update', diff: '' }],
      },
      {
        type: 'fileChange',
        id: 'patch-1',
        status: 'completed',
        changes: [{ path: '/workspace/src/a.ts', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' }],
      },
    ]));

    expect(messages).toHaveLength(1);
    expect(messages[0].toolCalls).toHaveLength(1);
    expect(messages[0].contentBlocks).toEqual([{ type: 'tool_use', toolId: 'patch-1' }]);
    expect(messages[0].toolCalls?.[0]).toMatchObject({
      id: 'patch-1',
      name: 'apply_patch',
      presentation: { name: 'Edit', summary: 'src/a.ts' },
      status: 'completed',
    });
  });
});
