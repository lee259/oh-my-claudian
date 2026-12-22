import type { SubagentInfo } from '@/core/types';
import { CodexSubagentTracker } from '@/providers/codex/execution/CodexSubagentTracker';
import type { SubAgentActivityItem, Thread } from '@/providers/codex/runtime/codexAppServerTypes';

const started: SubAgentActivityItem = { type: 'subAgentActivity', id: 'spawn', kind: 'started', agentThreadId: 'child', agentPath: '/root/helper' };
const child = (text: string): Thread => ({
  id: 'child', agentNickname: 'Bohr', model: 'model', reasoningEffort: 'high',
  turns: [{ id: 'child-turn', status: 'completed', error: null, items: [
    { type: 'agentMessage', id: 'answer', phase: 'final_answer', text, memoryCitation: null },
  ] }],
} as unknown as Thread);
it.each(['completion', 'hydration'] as const)('retains a phase-less final child report from native %s', async source => {
  const updates: SubagentInfo[] = [];
  const turn = { ...child('').turns[0], items: [
    { type: 'agentMessage', id: 'progress', phase: null, text: 'Inspecting the files.', memoryCitation: null },
    { type: 'commandExecution', id: 'cmd', command: 'echo ready', status: 'completed', aggregatedOutput: 'ready', exitCode: 0 },
    { type: 'agentMessage', id: 'answer', phase: null, text: 'The requested report.', memoryCitation: null },
  ] } as Thread['turns'][number];
  const read = source === 'hydration' ? async () => ({ ...child(''), turns: [turn] }) : () => new Promise<Thread>(() => undefined);
  const tracker = new CodexSubagentTracker(info => updates.push(info), read);
  tracker.activity(started, 'parent');
  tracker.turnStarted('child', turn.id);
  if (source === 'completion') tracker.turnCompleted('child', turn);
  else {
    tracker.activity({ ...started, id: 'completed', kind: 'completed' }, 'parent');
    await Promise.resolve();
  }
  expect(updates.at(-1)).toMatchObject({ status: 'completed', result: 'The requested report.' });
  expect(updates.at(-1)?.toolCalls).toEqual([expect.objectContaining({ id: 'cmd', status: 'completed' })]);
  expect(tracker.hasBackgroundWork()).toBe(false);
});

it.each([
  ['commentary', 'completed', 'commentary', 'completed', undefined],
  ['still running', 'inProgress', null, 'running', undefined],
  ['failed', 'failed', null, 'error', 'Native failure.'],
] as const)('does not treat %s as a completed phase-less report', (_label, status, phase, expectedStatus, expectedResult) => {
  const updates: SubagentInfo[] = [];
  const tracker = new CodexSubagentTracker(info => updates.push(info), () => new Promise(() => undefined));
  tracker.activity(started, 'parent');
  tracker.turnStarted('child', 'child-turn');
  tracker.turnCompleted('child', { ...child('Partial prose.').turns[0], status,
    error: status === 'failed' ? { message: 'Native failure.', codexErrorInfo: 'other', additionalDetails: null } : null,
    items: [{ ...child('Partial prose.').turns[0].items[0], phase }],
  } as Thread['turns'][number]);
  expect(updates.at(-1)).toMatchObject({ status: expectedStatus });
  expect(updates.at(-1)?.result).toBe(expectedResult);
});

it('does not seed a parent as a subagent from its child reply activity', () => {
  const tracker = new CodexSubagentTracker(
    () => undefined,
    () => new Promise<Thread>(() => undefined),
  );
  const replyToParent: SubAgentActivityItem = {
    ...started,
    id: 'reply-to-parent',
    kind: 'interacted',
    agentThreadId: 'parent',
    agentPath: '/root',
  };
  tracker.seed({
    ...child(''),
    id: 'parent',
    turns: [{
      ...child('').turns[0],
      id: 'parent-turn',
      items: [started, replyToParent],
    }],
  } as Thread);

  expect(tracker.turnStarted('parent', 'parent-turn-2')).toBe(false);
});

it('preserves tool presentation, exitCode, and blocked status on child tool calls', () => {
  const updates: SubagentInfo[] = [];
  const tracker = new CodexSubagentTracker(
    info => updates.push(info),
    () => new Promise<Thread>(() => undefined),
    () => '/workspace',
  );
  tracker.activity(started, 'parent');
  tracker.turnStarted('child', 'child-turn');
  tracker.handleNotification('child', 'child-turn', 'item/completed', {
    threadId: 'child',
    turnId: 'child-turn',
    item: {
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
      durationMs: 5,
    },
  });
  tracker.handleNotification('child', 'child-turn', 'item/completed', {
    threadId: 'child',
    turnId: 'child-turn',
    item: {
      type: 'commandExecution',
      id: 'cmd-declined',
      command: 'rm -rf /tmp/x',
      cwd: '/workspace',
      processId: 'p2',
      source: 'shell',
      status: 'declined',
      commandActions: [],
      aggregatedOutput: '',
      exitCode: 1,
      durationMs: 2,
    },
  });

  expect(updates.at(-1)?.toolCalls).toEqual([
    expect.objectContaining({
      id: 'cmd-read',
      presentation: { name: 'Read', summary: 'src/main.ts' },
      status: 'completed',
      exitCode: 0,
    }),
    expect.objectContaining({
      id: 'cmd-declined',
      status: 'blocked',
      exitCode: 1,
    }),
  ]);
});
