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

it('reads each child prompt once when a reused session requires positional fallback', async () => {
  const calls = Array.from({ length: 500 }, (_, index) => spawn(String(index), `Request ${index}`));
  let reads = 0;
  const child = calls.flatMap((_, index) => {
    const [user, assistant] = turn(`Recorded ${index}`, `Result ${index}`);
    const content = user.content;
    Object.defineProperty(user, 'content', { get: () => { reads++; return content; } });
    return [user, assistant];
  });
  await replay(calls, child);
  expect(calls.map(call => call.subagent?.result)).toEqual(calls.map((_, index) => `Result ${index}`));
  expect(reads).toBeLessThanOrEqual(calls.length);
});

it('skips stale prompt positions after a forward match and a positional fallback', async () => {
  const calls = [spawn('a', 'Next'), spawn('b', 'Missing'), spawn('c', 'Repeat')];
  await replay(calls, [
    ...turn('Repeat', 'Skipped'), ...turn('Next', 'First'),
    ...turn('Repeat', 'Fallback'), ...turn('Repeat', 'Last'),
  ]);
  expect(calls.map(call => call.subagent?.result)).toEqual(['First', 'Fallback', 'Last']);
});

it('does not index later prompts for a single matching launch', async () => {
  const call = spawn('a', 'First');
  const later = turn('Later', 'Unused');
  const read = jest.fn(() => 'Later');
  Object.defineProperty(later[0], 'content', { get: read });
  await replay([call], [...turn('First', 'Correct'), ...later]);
  expect(call.subagent?.result).toBe('Correct');
  expect(read).not.toHaveBeenCalled();
});
