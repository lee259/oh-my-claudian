import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ChatMessage, ToolCallInfo } from '@/core/types';
import { hydrateCodexSubagentHistory } from '@/providers/codex/history/CodexSubagentHistory';

it('parses child records once per projection and keeps tool state independent', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-child-history-'));
  const timestamp = '2026-01-02T12:00:00.000Z';
  const includedTool = JSON.stringify({
    timestamp,
    type: 'response_item',
    payload: { type: 'function_call', name: 'view_image', call_id: 'included', arguments: '{"path":"note.png"}' },
  });
  const rows = [
    JSON.stringify({ timestamp, type: 'session_meta', payload: { id: 'child' } }),
    '{partial',
    includedTool,
    JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Done' } }),
    JSON.stringify({
      timestamp: '2026-01-02T12:01:00.000Z',
      type: 'response_item',
      payload: { type: 'function_call', name: 'view_image', call_id: 'too-late' },
    }),
  ];
  const parentTool = (id: string): ToolCallInfo => ({
    id,
    name: 'spawn_agent',
    input: {},
    status: 'completed',
    subagent: {
      id,
      agentId: 'child',
      lifecycleSource: 'session',
      completedAt: Date.parse(timestamp),
      description: 'Child',
      isExpanded: false,
      status: 'completed',
      toolCalls: [],
    },
  });
  const first = parentTool('first');
  const second = parentTool('second');
  const messages: ChatMessage[] = [{
    id: 'parent', role: 'assistant', content: '', timestamp: Date.parse(timestamp), toolCalls: [first, second],
  }];

  try {
    await fs.writeFile(path.join(root, 'child.jsonl'), rows.join('\n'));
    const parse = jest.spyOn(JSON, 'parse');
    try {
      await hydrateCodexSubagentHistory(messages, [root], Date.now() + 10_000);
      expect(first.subagent?.result).toBe('Done');
      expect(first.subagent?.toolCalls.map(tool => tool.id)).toEqual(['included']);
      expect(second.subagent?.toolCalls).toEqual(first.subagent?.toolCalls);
      expect(second.subagent?.toolCalls[0]).not.toBe(first.subagent?.toolCalls[0]);
      expect(parse.mock.calls.filter(([line]) => line === includedTool)).toHaveLength(2);
    } finally {
      parse.mockRestore();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
