import type { ChatMessage } from '@/core/types';
import { editPoint, PromptVersions } from '@/features/chat/PromptVersions';

const row = (id: string, time: number, sourceConversationId?: string, editTurn?: number) => ({
  id, providerId: 'claude' as const, title: id, createdAt: time, lastActivityAt: time,
  preview: '', messageCount: 5,
  origin: sourceConversationId ? { kind: 'fork' as const, sourceConversationId, editTurn } : undefined,
});

it('groups nested prompt edits while keeping manual forks separate and selecting the current path', () => {
  const versions = new PromptVersions([
    row('a', 1), row('b', 2, 'a', 3), row('c', 3, 'b', 5), row('d', 4, 'c', 3), row('manual', 5, 'a'),
  ], 'c');
  expect(versions.history().map(item => item.id)).toEqual(['c', 'manual']);
  expect(versions.at(3)).toEqual(['a', 'c', 'd']);
  expect(versions.at(5)).toEqual(['b', 'c']);
  expect(versions.at(4)).toEqual([]);
});

it('requires an explicit checkpoint capability and the immediately preceding reply for later edits', () => {
  const messages: ChatMessage[] = [
    { id: 'one', role: 'user', content: 'one', timestamp: 1 },
    { id: 'reply', role: 'assistant', content: 'reply', timestamp: 2, assistantMessageId: 'checkpoint' },
    { id: 'two', role: 'user', content: 'two', timestamp: 3 },
  ];
  expect(editPoint(messages, 'one', false)).toEqual({ turn: 1 });
  expect(editPoint(messages, 'two', false)).toBeNull();
  expect(editPoint(messages, 'two', true)).toEqual({ turn: 2, checkpoint: 'checkpoint' });
  messages[1].isInterrupt = true;
  expect(editPoint(messages, 'two', true)).toBeNull();
});

it('keeps the original visible while an unsent edit is staged', () => {
  const versions = new PromptVersions([
    row('source', 1), { ...row('pending', 2, 'source', 3), messageCount: 4, pendingEdit: true },
  ], 'pending');
  expect(versions.history().map(item => item.id)).toEqual(['source']);
  expect(versions.at(3)).toEqual([]);
});

it('keeps the original first and does not combine later edits from independent versions', () => {
  const rows = [row('a', 1), row('b', 2, 'a', 3), row('c', 3, 'b', 4), row('d', 4, 'a', 4)];
  expect(new PromptVersions(rows, 'c').at(3)).toEqual(['d', 'c']);
  expect(new PromptVersions(rows, 'c').at(4)).toEqual(['b', 'c']);
  expect(new PromptVersions(rows, 'd').at(4)).toEqual(['a', 'd']);
});

it('keeps alternatives reachable after a downgrade or a missing reply checkpoint', () => {
  const rows = [row('a', 1), row('b', 2, 'a', 2)];
  const versions = new PromptVersions(rows, 'b');
  const messages: ChatMessage[] = [
    { id: 'one', role: 'user', content: 'one', timestamp: 1 },
    { id: 'reply', role: 'assistant', content: 'reply', timestamp: 2 },
    { id: 'two', role: 'user', content: 'two', timestamp: 3 },
  ];
  for (const enabled of [false, true]) {
    expect(versions.controls(messages, 'two', enabled)).toEqual({
      turn: 2, editable: false, versions: ['a', 'b'],
    });
  }
  expect(new PromptVersions([rows[0]], 'a').controls(messages, 'two', false)).toBeNull();
});

it('retains placement, recent activity and navigation across archived ancestors', () => {
  const source = { ...row('a', 1), isPinned: true };
  const child = row('b', 2, 'a', 2);
  expect(new PromptVersions([source, child], 'b').history()).toMatchObject([
    { id: 'b', title: 'a', isPinned: true, lastActivityAt: 2 },
  ]);
  expect(new PromptVersions([source, child], 'a').history()[0].lastActivityAt).toBe(2);
  const mixed = new PromptVersions([{ ...source, isArchived: true }, child], 'b');
  expect(mixed.at(2)).toEqual(['a', 'b']);
  expect(mixed.history().map(item => item.id)).toEqual(['b']);
});
