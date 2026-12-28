/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { Menu } from 'obsidian';

import { normalizeSessionOrganization } from '@/core/bootstrap/SessionOrganization';
import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { HistoryOrganizer } from '@/features/chat/session-manager/HistoryOrganizer';

const rows = ['a', 'b', 'c', 'd'].map(id => ({ id, title: id, isUnread: id === 'a', isArchived: id === 'd' })) as ConversationMeta[];

function setup() {
  const state = normalizeSessionOrganization({
    mode: 'project', groups: [{ id: 'one', name: 'Project', members: ['a', 'c'] }],
    recent: ['b', 'd', 'a', 'deleted'], collapsed: ['p:one'],
  });
  const host = {
    storage: { sessionOrganization: state, updateSessionOrganization: async (fn: (s: typeof state) => void) => fn(state) },
    conversationRuntimes: { getAll: () => [] },
    getConversationList: () => [...rows, { id: 'revision', origin: { kind: 'fork', editTurn: 1, sourceConversationId: 'a' } }],
    getAllViews: () => [],
  } as unknown as ChatFeatureHost;
  return { state, organizer: new HistoryOrganizer(host, jest.fn()) };
}

it('shows totals for folded groups and bypasses folds during search and status filtering', () => {
  const { organizer } = setup();
  const list = document.createElement('div');
  const projection = organizer.project(rows.slice(0, 3), false);
  expect(projection.items.map(item => item.id)).toEqual(['b']);
  organizer.render(list, projection, 100, jest.fn());
  expect(list.querySelector('[aria-expanded="false"]')?.textContent).toContain('Project');
  expect(list.querySelector('[data-section] [data-activity="unread"]')?.textContent).toContain('1');
  expect(organizer.project(rows, true).items).toHaveLength(4);
  organizer.filter = 'unread';
  expect(organizer.project(rows, false).items.map(item => item.id)).toEqual(['a']);
});

it('keeps recent viewing independent from last activity and hides archived or deleted entries', () => {
  const { organizer } = setup();
  organizer.filter = 'visited';
  expect(organizer.project(rows, false).items.map(item => item.id)).toEqual(['b', 'a']);
});

it('keeps the picker open when changing the organization mode', () => {
  const { state, organizer } = setup();
  const list = document.createElement('div');
  organizer.render(list, organizer.project(rows, false), 100, jest.fn());
  list.querySelector<HTMLButtonElement>('.claudian-organizer-tools button')!.click();
  const menus = (Menu as unknown as { instances: { items: { clickHandler: (event: MouseEvent) => void }[] }[] }).instances;
  const event = new MouseEvent('click', { bubbles: true });
  menus.at(-1)!.items[2].clickHandler(event);
  expect(event.cancelBubble).toBe(true);
  expect(state.mode).toBe('note');
});

it('keeps the project and recent slot when another version represents the conversation', () => {
  const { organizer } = setup();
  const revision = { ...rows[0], id: 'revision' };
  expect(organizer.project([revision], false).items).toEqual([]);
  expect(organizer.groupNames().get('revision')).toBe('Project');
  organizer.filter = 'visited';
  expect(organizer.project([revision], false).items).toEqual([revision]);
});
