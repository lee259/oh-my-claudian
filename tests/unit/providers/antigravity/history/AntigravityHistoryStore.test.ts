import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { loadAntigravityHistory, parseAntigravityTranscript } from '@/providers/antigravity/history/AntigravityHistoryStore';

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

it('recovers only a finished child with a matching parent and report outside fork history', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-child-'));
  const write = async (id: string, steps: object[]) => {
    const dir = path.join(root, 'brain', id, '.system_generated', 'logs');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'transcript_full.jsonl'),
      steps.map((step, step_index) => JSON.stringify({ step_index, ...step })).join('\n'));
  };
  const plan = { type: 'PLANNER_RESPONSE', tool_calls: [
    { name: 'invoke_subagent', args: { Role: 'Reviewer', Prompt: 'Read note' } },
  ] };
  const child = [
    report('parent', 'Start'),
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'check' } }] },
    { type: 'GENERIC', status: 'DONE', content: 'verified' },
    { type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Finished' },
  ];
  const read = async (end?: number) => (await loadAntigravityHistory(root, 'parent', end))[0].toolCalls![0];
  try {
    await write('parent', [plan, launch('child'), report('child', 'Progress'), report('child', 'Final')]);
    expect((await read()).subagent).toBeUndefined();
    await write('child', [report('unrelated', 'Start'), ...child.slice(1)]);
    expect((await read()).subagent).toBeUndefined();
    await write('child', child.slice(0, -1));
    expect((await read()).subagent).toBeUndefined();
    await write('child', child);
    expect((await read(4)).subagent).toBeUndefined();
    expect((await read()).subagent).toMatchObject({
      agentId: 'child', description: 'Reviewer', prompt: 'Read note', result: 'Final', status: 'completed',
      toolCalls: [{ status: 'completed', result: 'verified' }],
    });
    await write('parent', [plan, launch('child'), report('other', 'Unrelated')]);
    expect((await read()).subagent).toBeUndefined();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('attaches uploads to the first user message for a repeated step index in a long transcript', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-uploads-'));
  try {
    const session = path.join(root, 'brain', 'sample');
    const logs = path.join(session, '.system_generated', 'logs');
    const uploads = path.join(session, '.user_uploaded');
    await fs.mkdir(logs, { recursive: true });
    await fs.mkdir(uploads, { recursive: true });
    const uri = path.join(uploads, 'image.png');
    await fs.writeFile(uri, 'fixture');
    const steps = Array.from({ length: 1000 }, (_, step_index) => ({
      type: 'USER_INPUT', step_index, content: String(step_index),
      media: step_index % 10 === 0 ? [{ mime_type: 'image/png', uri }] : [],
    }));
    steps.push({ type: 'USER_INPUT', step_index: 999, content: 'duplicate', media: [{ mime_type: 'image/png', uri }] });
    await fs.writeFile(path.join(logs, 'transcript_full.jsonl'), steps.map(step => JSON.stringify(step)).join('\n'));
    const messages = await loadAntigravityHistory(root, 'sample');
    const attached = messages.filter(message => message.images?.length);
    expect(attached).toHaveLength(101);
    expect(attached.at(-1)?.content).toBe('999');
    expect(attached.at(-1)?.images?.[0].name).toBe('image.png');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps parallel denial batches completed and preserves pre-tool hook notices in results', () => {
  const messages = parseAntigravityTranscript([
    { type: 'USER_INPUT', content: '<USER_REQUEST>\nRun both\n</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'write_file', args: { Path: 'a.md' } },
        { name: 'run_command', args: { CommandLine: 'check' } },
      ],
    },
    { type: 'GENERIC', status: 'ERROR', error: 'permission check failed' },
    {
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 1,
      content: 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine\n\nblocked output',
    },
  ], 'session-1');

  const assistant = messages[1];
  expect(assistant.isInterrupt).toBeUndefined();
  expect(assistant.toolCalls?.[1].status).toBe('error');
  expect(assistant.toolCalls?.[1].result).toBe(
    'A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine\n\nexit: 1\nblocked output',
  );
});
