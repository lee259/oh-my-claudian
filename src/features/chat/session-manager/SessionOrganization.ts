import type { SessionOrganization } from '@/core/bootstrap/SessionOrganization';
import type { ConversationMeta } from '@/core/types';

import type { TabAttention } from '../state/types';

export const ACTIVITIES = ['waiting', 'running', 'failed', 'unread'] as const;
export type Activity = typeof ACTIVITIES[number];
export const activityIcons = { waiting: 'clock', running: 'play', failed: 'circle-alert', unread: 'mail' } as const;
export const activityLabels = {
  waiting: 'chat.organizer.waiting', running: 'chat.history.running',
  failed: 'chat.organizer.failed', unread: 'chat.history.unread',
} as const;
export type ActivityMap = ReadonlyMap<string, Activity | undefined>;

export function activityFor(running: boolean, attention: TabAttention, unread = false): Activity | undefined {
  if (attention?.kind === 'action-required') return 'waiting';
  if (running) return 'running';
  if (attention?.outcome === 'error') return 'failed';
  if (attention?.kind === 'review' || unread) return 'unread';
  return undefined;
}

export function currentActivity(item: ConversationMeta, activity: ActivityMap): Activity | undefined {
  return activity.get(item.id) ?? (item.isUnread ? 'unread' : undefined);
}

export function countActivity(items: readonly ConversationMeta[], activity: ActivityMap) {
  const counts = { waiting: 0, running: 0, failed: 0, unread: 0 };
  for (const item of items) {
    if (item.isArchived) continue;
    const key = currentActivity(item, activity);
    if (key) counts[key]++;
  }
  return counts;
}

export function recordVisit(state: SessionOrganization, id: string): void {
  state.recent = [id, ...state.recent.filter(other => other !== id)].slice(0, 10);
}

export function moveSession(state: SessionOrganization, id: string, target?: string): void {
  if (target && !state.groups.some(group => group.id === target)) return;
  for (const group of state.groups) {
    group.members = group.members.filter(member => member !== id);
    if (group.id === target) group.members.push(id);
  }
  state.mode = 'project';
  state.collapsed = state.collapsed.filter(key => key !== 'p:' + (target ?? ''));
}

export interface SessionSection {
  key: string;
  title: string;
  groupId?: string;
  items: ConversationMeta[];
}

/** Input is already scoped and sorted. Group membership never follows a note rename. */
export function groupSessions(items: ConversationMeta[], state: SessionOrganization): SessionSection[] {
  const sections = new Map<string, SessionSection>();
  const membership = new Map<string, string>();
  if (state.mode === 'project') {
    for (const group of state.groups) {
      const key = 'p:' + group.id;
      sections.set(key, { key, title: group.name, groupId: group.id, items: [] });
      for (const id of group.members) membership.set(id, key);
    }
  }
  for (const item of items) {
    const note = item.currentNote ?? '';
    const key = state.mode === 'note' ? 'n:' + note : membership.get(item.id) ?? 'p:';
    if (!sections.has(key)) sections.set(key, { key, title: state.mode === 'note' ? note : '', items: [] });
    sections.get(key)!.items.push(item);
  }
  return [...sections.values()];
}
