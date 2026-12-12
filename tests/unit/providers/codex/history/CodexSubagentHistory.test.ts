import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { ChatMessage, ToolCallInfo } from '@/core/types';
import { hydrateCodexSubagentHistory } from '@/providers/codex/history/CodexSubagentHistory';

const timestamp = '2026-01-02T12:00:00.000Z';

function parentTool(id: string, agentId: string): ToolCallInfo {
  return {
    id,
    name: 'spawn_agent',
    input: {},
    status: 'completed',
    subagent: {
      id,
      agentId,
      lifecycleSource: 'session',
      completedAt: Date.parse(timestamp),
      description: 'Child',
      isExpanded: false,
      status: 'completed',
      toolCalls: [],
    },
  };
}

it('parses child records once per projection and keeps tool state independent', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-child-history-'));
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
  const first = parentTool('first', 'child');
  const second = parentTool('second', 'child');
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

it('reuses dated directory listings within one hydration and refreshes them on the next', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-child-history-directories-'));
  const dated = path.join(root, '2026', '01', '02');
  const addChild = (id: string) => fs.writeFile(path.join(dated, `rollout-${id}.jsonl`), [
    JSON.stringify({ timestamp, type: 'session_meta', payload: { id } }),
    JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: id } }),
  ].join('\n'));
  const message = (tools: ToolCallInfo[]): ChatMessage => ({
    id: 'parent', role: 'assistant', content: '', timestamp: Date.parse(timestamp), toolCalls: tools,
  });

  try {
    await fs.mkdir(dated, { recursive: true });
    await Promise.all(['first', 'second'].map(addChild));
    const readdir = jest.spyOn(jest.requireActual<typeof fs>('node:fs/promises'), 'readdir');
    try {
      const tools = ['first', 'second', 'later'].map(id => parentTool(id, id));
      await hydrateCodexSubagentHistory([message(tools)], [root], Date.now() + 10_000);
      expect(tools.map(tool => tool.subagent?.result)).toEqual(['first', 'second', undefined]);
      expect(readdir.mock.calls.filter(([directory]) => directory === dated)).toHaveLength(1);

      await addChild('later');
      const later = parentTool('later', 'later');
      await hydrateCodexSubagentHistory([message([later])], [root], Date.now() + 10_000);
      expect(later.subagent?.result).toBe('later');
      expect(readdir.mock.calls.filter(([directory]) => directory === dated)).toHaveLength(2);
    } finally {
      readdir.mockRestore();
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('isolates tool calls and final results for continued child runs at each parent cutoff', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-child-runs-'));
  const start = Date.parse(timestamp);
  const rows: object[] = [{ timestamp, type: 'session_meta', payload: { id: 'child' } }];
  for (const [index, name] of ['first', 'second', 'future'].entries()) {
    const at = new Date(start + index * 1000).toISOString();
    rows.push(
      { timestamp: at, type: 'event_msg', payload: { type: 'task_started', turn_id: name } },
      { timestamp: at, type: 'response_item', payload: {
        type: 'function_call', name: 'view_image', call_id: name, arguments: '{"path":"note.png"}',
      } },
      { timestamp: at, type: 'event_msg', payload: { type: 'task_complete', last_agent_message: name } },
    );
  }
  const first = parentTool('one', 'child');
  const second = parentTool('two', 'child');
  second.subagent!.completedAt = start + 1000;
  try {
    await fs.writeFile(path.join(root, 'child.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    await hydrateCodexSubagentHistory([{
      id: 'parent', role: 'assistant', content: '', timestamp: start, toolCalls: [first, second],
    }], [root], Date.now() + 10_000);
    expect(first.subagent?.toolCalls.map(tool => tool.id)).toEqual(['first']);
    expect(second.subagent?.toolCalls.map(tool => tool.id)).toEqual(['second']);
    expect(second.subagent?.result).toBe('second');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
