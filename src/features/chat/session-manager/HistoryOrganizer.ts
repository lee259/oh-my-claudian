import { Menu, Notice, setIcon } from 'obsidian';

import type { SessionGroup, SessionOrganization } from '@/core/bootstrap/SessionOrganization';
import type { ConversationMeta } from '@/core/types';
import { PromptFamilies } from '@/core/types/PromptFamilies';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';
import { confirm } from '@/shared/modals/ConfirmModal';

import { ConversationRenameModal } from '../ui/ConversationRenameModal';
import {
  ACTIVITIES, type Activity, activityFor, activityIcons, activityLabels, type ActivityMap, countActivity, currentActivity,
  groupSessions, moveSession, recordVisit, type SessionSection,
} from './SessionOrganization';

const modes = {
  recent: 'chat.organizer.all', project: 'chat.organizer.projects', note: 'chat.history.byLinkedNote',
} as const;

interface Projection {
  items: ConversationMeta[];
  sections?: SessionSection[];
  activity: ActivityMap;
  counts: Record<Activity, number>;
}

// Obsidian mounts menus outside the picker. Their actions must not trigger its outside-click dismissal.
function menuAction(action: () => void) {
  return (event: MouseEvent | KeyboardEvent) => {
    event.stopPropagation();
    action();
  };
}

function control(parent: HTMLElement, label: string, click: (event: MouseEvent) => void, icon?: string) {
  const button = parent.createEl('button', { cls: 'claudian-organizer-action', attr: { type: 'button' } });
  if (icon) setIcon(button.createSpan(), icon);
  button.createSpan({ text: label });
  button.addEventListener('click', event => {
    event.stopPropagation();
    click(event);
  });
  return button;
}

/** The filter belongs to the open picker. Only explicit organization and visits survive reopening. */
export class HistoryOrganizer {
  filter?: Activity | 'visited';

  constructor(private host: ChatFeatureHost, private refresh: () => void) {}

  private get state() { return this.host.storage.sessionOrganization; }

  private activity(): ActivityMap {
    const result = new Map<string, Activity | undefined>();
    for (const runtime of this.host.conversationRuntimes.getAll()) {
      if (runtime.conversationId) result.set(runtime.conversationId, activityFor(runtime.isRunning, runtime.state.attention));
    }
    return result;
  }

  homeCounts(items: ConversationMeta[]) {
    return this.state.homeSummary ? countActivity(items, this.activity()) : undefined;
  }

  private families() { return new PromptFamilies(this.host.getConversationList()); }

  visit(id: string): void {
    id = this.families().root(id);
    if (this.state.recent[0] !== id) void this.change(state => recordVisit(state, id), false);
  }

  groupNames(): Map<string, string> {
    const families = this.families();
    const names = new Map<string, string>();
    for (const group of this.state.groups) {
      for (const id of group.members) {
        names.set(id, group.name);
        for (const member of families.members(id)) names.set(member.id, group.name);
      }
    }
    return names;
  }

  private async change(mutate: (state: SessionOrganization) => void, refresh = true): Promise<void> {
    try {
      await this.host.storage.updateSessionOrganization(mutate);
    } catch {
      new Notice(t('chat.organizer.saveError'));
      return;
    }
    if (refresh) {
      for (const view of this.host.getAllViews()) view.refreshConversationRuntimeState();
    }
  }

  project(all: ConversationMeta[], searching: boolean): Projection {
    const activity = this.activity();
    const counts = countActivity(all, activity);
    const active = all.filter(item => !item.isArchived);
    const filter = this.filter;
    if (filter === 'visited') {
      const families = this.families();
      const byId = new Map(active.map(item => [families.root(item.id), item]));
      return { activity, counts, items: [...new Set(this.state.recent.map(id => families.root(id)))].flatMap(id => byId.get(id) ?? []) };
    }
    if (filter) return { activity, counts, items: active.filter(item => currentActivity(item, activity) === filter) };
    if (searching || this.state.mode === 'recent') return { activity, counts, items: all };
    const families = this.families();
    const sections = groupSessions(active, this.state, id => families.root(id));
    const folded = new Set(this.state.collapsed);
    return { activity, counts, sections, items: sections.flatMap(section => folded.has(section.key) ? [] : section.items) };
  }

  render(list: HTMLElement, projection: Projection, limit: number, row: (item: ConversationMeta) => void): void {
    const { sections, items, activity, counts } = projection;
    const tools = list.createDiv({ cls: 'claudian-organizer-tools' });
    const mode = control(tools, t(modes[this.state.mode]), event => this.modeMenu(event), 'list-filter');
    mode.setAttribute('aria-label', t('chat.history.organize'));
    const visited = control(tools, t('chat.organizer.recent'), () => this.toggleFilter('visited'), 'history');
    visited.setAttribute('aria-pressed', String(this.filter === 'visited'));
    if (ACTIVITIES.some(key => counts[key] || key === this.filter)) {
      const summary = list.createDiv({ cls: 'claudian-session-summary' });
      for (const key of ACTIVITIES) {
        if (!counts[key] && this.filter !== key) continue;
        const button = control(summary, `${t(activityLabels[key])} ${counts[key]}`, () => this.toggleFilter(key), activityIcons[key]);
        button.dataset.activity = key;
        button.setAttribute('aria-pressed', String(key === this.filter));
      }
    }
    if (!sections) {
      items.slice(0, limit).forEach(row);
      return;
    }
    let remaining = limit;
    for (const section of sections) {
      if (remaining <= 0) break;
      const collapsed = this.state.collapsed.includes(section.key);
      const header = list.createDiv({ cls: 'claudian-history-section' });
      header.dataset.section = section.key;
      const name = section.title || t(section.key === 'n:' ? 'chat.organizer.noNote' : 'chat.organizer.ungrouped');
      const toggle = control(header, name, () => void this.change(state => {
        state.collapsed = collapsed ? state.collapsed.filter(key => key !== section.key) : [...state.collapsed, section.key];
      }), collapsed ? 'chevron-right' : 'chevron-down');
      toggle.setAttribute('aria-expanded', String(!collapsed));
      toggle.setAttribute('aria-label', name);
      toggle.createSpan({ text: String(section.items.length), cls: 'claudian-session-count' });
      if (section.groupId) {
        const more = control(header, '', event => this.groupMenu(event, section.groupId!), 'ellipsis');
        more.setAttribute('aria-label', t('chat.history.options'));
      }
      if (collapsed) {
        const totals = countActivity(section.items, activity);
        if (ACTIVITIES.some(key => totals[key])) {
          const line = header.createDiv({ cls: 'claudian-session-summary' });
          for (const key of ACTIVITIES) {
            if (!totals[key]) continue;
            const badge = line.createSpan({ attr: { 'data-activity': key } });
            setIcon(badge.createSpan(), activityIcons[key]);
            badge.createSpan({ text: `${t(activityLabels[key])} ${totals[key]}` });
          }
        }
      } else {
        section.items.slice(0, remaining).forEach(row);
        remaining -= section.items.length;
      }
    }
  }

  private toggleFilter(filter: HistoryOrganizer['filter']): void {
    this.filter = this.filter === filter ? undefined : filter;
    this.refresh();
  }

  private modeMenu(event: MouseEvent): void {
    const menu = new Menu().setUseNativeMenu(false);
    for (const mode of ['recent', 'project', 'note'] as const) {
      menu.addItem(item => item.setTitle(t(modes[mode])).setChecked(this.state.mode === mode).onClick(menuAction(() => {
        this.filter = undefined;
        void this.change(state => { state.mode = mode; });
      })));
    }
    menu.addSeparator();
    menu.addItem(item => item.setTitle(t('chat.organizer.summary')).setChecked(this.state.homeSummary)
      .onClick(menuAction(() => void this.change(state => { state.homeSummary = !state.homeSummary; }))));
    menu.showAtMouseEvent(event);
  }

  private edit(group?: SessionGroup, conversationId?: string): void {
    new ConversationRenameModal(this.host.app, group?.name ?? '', async name => {
      this.filter = undefined;
      await this.change(state => {
        if (group) {
          const current = state.groups.find(entry => entry.id === group.id);
          if (current) current.name = name;
        } else if (conversationId) {
          const id = crypto.randomUUID();
          state.groups.push({ id, name, members: [] });
          moveSession(state, conversationId, id);
        }
      });
    }, group ? t('chat.history.rename') : t('chat.organizer.create')).open();
  }

  private groupMenu(event: MouseEvent, id: string): void {
    const group = this.state.groups.find(entry => entry.id === id);
    if (!group) return;
    const menu = new Menu().setUseNativeMenu(false);
    menu.addItem(entry => entry.setTitle(t('chat.history.rename')).setIcon('pencil').onClick(menuAction(() => this.edit(group))));
    menu.addItem(entry => entry.setTitle(t('chat.organizer.dissolve')).setIcon('folder-minus').onClick(async () => {
      if (!await confirm(this.host.app, t('chat.organizer.keep', { name: group.name }), t('chat.organizer.dissolve'))) return;
      await this.change(state => {
        state.groups = state.groups.filter(entry => entry.id !== id);
        state.collapsed = state.collapsed.filter(key => key !== 'p:' + id && key !== 'p:');
      });
    }));
    menu.showAtMouseEvent(event);
  }

  addActions(menu: Menu, id: string): void {
    id = this.families().root(id);
    menu.addItem(entry => entry.setTitle(t('chat.organizer.create')).setIcon('folder-plus')
      .onClick(menuAction(() => this.edit(undefined, id))));
    for (const group of this.state.groups) {
      const inside = group.members.includes(id);
      const label = inside ? t('chat.organizer.remove') : t('chat.organizer.move', { name: group.name });
      menu.addItem(entry => entry.setTitle(label).setIcon(inside ? 'folder-output' : 'folder').onClick(menuAction(() => {
        this.filter = undefined;
        void this.change(state => moveSession(state, id, inside ? undefined : group.id));
      })));
    }
    menu.addSeparator();
  }
}
