import { parseAntigravityTranscript } from '@/providers/antigravity/history/AntigravityHistoryStore';

function report(sender: string, content: string) {
  return { type: 'SYSTEM_MESSAGE', content: `<SYSTEM_MESSAGE>\n[Message] sender=${sender} content=${content}\n</SYSTEM_MESSAGE>` };
}

function launch(id: string) {
  return { type: 'GENERIC', status: 'DONE', content: `Created the following subagent: {"conversationId":"${id}"}` };
}

it('links the latest report to each launch by sender while preserving notifications', () => {
  const messages = parseAntigravityTranscript([
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent' }, { name: 'invoke_subagent' }] },
    launch('first'), launch('second'),
    report('second', 'Done B'), report('first', 'Progress'), report('first', 'Done A'),
    report('other', 'Unrelated'),
  ], 'parent');
  expect(messages[0].toolCalls?.map(call => call.result)).toEqual(['Done A', 'Done B']);
  expect(messages.flatMap(message => message.contentBlocks ?? [])
    .filter(block => block.type === 'task_notification')).toHaveLength(4);
});

it('ignores launch-shaped output from other tools and reports preceding a launch', () => {
  const messages = parseAntigravityTranscript([
    report('first', 'Old'),
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'invoke_subagent' }, { name: 'read_file' }] },
    launch('first'), launch('second'), report('second', 'Unrelated'),
  ], 'parent');
  const calls = messages.flatMap(message => message.toolCalls ?? []);
  expect(calls[0].result).toBeUndefined();
  expect(calls[1].result).toContain('Created the following subagent');
});
