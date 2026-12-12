import { TOOL_SUBAGENT } from '@/core/tools/toolNames';
import type { ChatMessage, ToolCallInfo } from '@/core/types';
import { hydrateOpencodeV2Subagents } from '@/providers/opencode/history/OpencodeSubagentHistory';

function spawn(id: string, prompt: string): ToolCallInfo {
  return {
    id, name: TOOL_SUBAGENT, input: { prompt }, status: 'completed',
    providerPayload: { rawOutput: { metadata: { sessionID: 'child' } } },
  };
}

function turn(prompt: string, result: string): ChatMessage[] {
  return [
    { id: prompt, role: 'user', content: prompt, timestamp: 1 },
    { id: result, role: 'assistant', content: result, timestamp: 2,
      toolCalls: [{ id: result, name: 'Read', status: 'completed', input: {} }] },
  ];
}

async function replay(calls: ToolCallInfo[], child: ChatMessage[]) {
  await hydrateOpencodeV2Subagents([{
    id: 'parent', role: 'assistant', timestamp: 0, content: '', toolCalls: calls,
  }], async () => child);
}

it('reserves a later prompt when a cancelled launch left no child turn', async () => {
  const cancelled = { ...spawn('a', 'Never started'), status: 'error' as const };
  const next = spawn('b', 'Review');
  await replay([cancelled, next], turn('Review', 'Done'));
  expect(cancelled.subagent).toBeUndefined();
  expect(next.subagent?.result).toBe('Done');
  expect(next.subagent?.toolCalls.map(tool => tool.id)).toEqual(['Done']);
});

it('preserves ordered fallback and repeated prompts when all child turns are recorded', async () => {
  const calls = [spawn('a', ''), spawn('b', 'Continue'), spawn('c', 'Continue')];
  await replay(calls, [...turn('Wrapped', 'One'), ...turn('Continue', 'Two'), ...turn('Continue', 'Three')]);
  expect(calls.map(call => call.subagent?.result)).toEqual(['One', 'Two', 'Three']);
});

it('keeps a failed launch from taking the only turn of a successful retry', async () => {
  const failed = { ...spawn('a', 'Review'), status: 'error' as const };
  const retry = spawn('b', 'Review');
  await replay([failed, retry], turn('Review', 'Retried'));
  expect(failed.subagent).toBeUndefined();
  expect(retry.subagent?.result).toBe('Retried');
});

it('does not consume the next exact match for a spawn with an absent prompt', async () => {
  const calls = [spawn('a', ''), spawn('b', 'Review')];
  await replay(calls, turn('Review', 'Correct'));
  expect(calls[0].subagent).toBeUndefined();
  expect(calls[1].subagent?.result).toBe('Correct');
});
