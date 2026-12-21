import { normalizeSessionOrganization } from '@/core/bootstrap/SessionOrganization';
import type { ConversationMeta } from '@/core/types';
import { activityFor, countActivity, groupSessions, moveSession, recordVisit } from '@/features/chat/session-manager/SessionOrganization';

const conversations = ['a', 'b', 'c', 'd'].map((id, i) => ({
  id, title: id, currentNote: ['One/Intro.md', 'Two/Intro.md', 'One/Intro.md', undefined][i],
  providerId: i ? 'codex' : 'claude', isArchived: id === 'd', isUnread: true,
})) as ConversationMeta[];

it('moves a session between projects independently of its linked note and provider', () => {
  const state = normalizeSessionOrganization({ mode: 'project', groups: [
    { id: '1', name: 'First', members: ['a', 'b'] }, { id: '2', name: 'Next', members: ['c'] },
  ] });
  moveSession(state, 'b', '2');
  const groups = groupSessions(conversations.slice(0, 3), state);
  expect(groups.map(g => g.items.map(c => c.id))).toEqual([['a'], ['b', 'c']]);
  state.mode = 'note';
  expect(groupSessions(conversations.slice(0, 3), state).map(g => g.items.map(c => c.id))).toEqual([['a', 'c'], ['b']]);
  expect(state.groups[1].members).toEqual(['c', 'b']);
  expect(conversations[1].currentNote).toBe('Two/Intro.md');
});

it('counts only active conversations once and prioritizes waiting over running and errors over unread', () => {
  const activity = new Map([
    ['a', activityFor(true, { kind: 'action-required', since: 1 }, true)],
    ['b', activityFor(true, null, true)],
    ['c', activityFor(false, { kind: 'review', outcome: 'error', since: 2 }, true)],
  ]);
  expect(countActivity(conversations, activity)).toEqual({ waiting: 1, running: 1, failed: 1, unread: 0 });
  expect(countActivity(conversations, new Map()).unread).toBe(3);
});

it('remembers the last ten distinct visits in viewing order', () => {
  const state = normalizeSessionOrganization(null);
  for (let i = 0; i < 15; i++) recordVisit(state, String(i));
  recordVisit(state, '8');
  expect(state.recent).toEqual(['8', '14', '13', '12', '11', '10', '9', '7', '6', '5']);
});
