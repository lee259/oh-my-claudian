import { Notice, setIcon } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { t } from '@/i18n/i18n';

interface BackgroundTaskSource {
  getBackgroundTasks(): readonly ProviderBackgroundTask[];
  subscribeBackgroundTasks(listener: () => void): () => void;
  stopBackgroundTask(id: string): Promise<boolean>;
}

export interface BackgroundTasksDisclosure {
  id: string;
  count: number;
  expanded: boolean;
}

interface BackgroundTaskRow {
  element: HTMLLIElement;
  description: HTMLElement;
  agentType: HTMLElement;
  open: HTMLButtonElement;
  stop: HTMLButtonElement;
  requesting: boolean;
}

let nextListId = 0;

/** A disclosure for the current chat's live provider tasks. */
export class BackgroundTasksControl {
  private readonly element: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  private readonly list: HTMLUListElement;
  private readonly rows = new Map<string, BackgroundTaskRow>();
  private source: BackgroundTaskSource | null = null;
  private unsubscribe: (() => void) | null = null;
  private opener: HTMLButtonElement | null = null;

  constructor(
    parent: HTMLElement,
    private readonly focusComposer: () => void,
    private readonly openTranscript?: (task: ProviderBackgroundTask, source: BackgroundTaskSource) => void,
    private readonly onDisclosureChanged?: () => void,
  ) {
    const listId = `claudian-background-tasks-${++nextListId}`;
    this.element = parent.createDiv({ cls: 'claudian-background-tasks' });
    this.trigger = this.element.createEl('button', {
      cls: 'claudian-background-tasks-trigger',
      attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': listId },
    });
    this.list = this.element.createEl('ul', {
      cls: 'claudian-background-tasks-list claudian-panel',
      attr: { id: listId, tabindex: '-1' },
    });
    this.list.hidden = true;
    this.element.hidden = true;
    this.trigger.addEventListener('click', () => this.toggle());
  }

  getDisclosure(): BackgroundTasksDisclosure | null {
    return this.rows.size ? { id: this.list.id, count: this.rows.size, expanded: !this.list.hidden } : null;
  }

  toggle(opener = this.trigger): void {
    if (this.close() || !this.rows.size) return;
    this.opener = opener;
    this.list.hidden = false;
    this.trigger.setAttribute('aria-expanded', 'true');
    if (opener !== this.trigger) this.list.focus();
    this.onDisclosureChanged?.();
  }

  setSource(source: BackgroundTaskSource | null): void {
    if (this.source === source) return;
    const hadFocus = this.element.contains(this.element.ownerDocument.activeElement);
    const openedFromZen = this.opener !== null && this.opener !== this.trigger;
    this.unsubscribe?.();
    this.close();
    this.list.replaceChildren();
    this.rows.clear();
    this.source = source;
    this.unsubscribe = source?.subscribeBackgroundTasks(() => this.refresh()) ?? null;
    this.refresh();
    if (hadFocus) {
      if (openedFromZen) this.focusComposer();
      else this.focusDisclosure();
    }
  }

  contains(node: Node): boolean {
    return this.element.contains(node);
  }

  close(restoreFocus = false): boolean {
    if (this.list.hidden) return false;
    const opener = this.opener;
    const active = this.element.ownerDocument.activeElement;
    const shouldRestore = restoreFocus && (this.element.contains(active) || opener === active);
    this.opener = null;
    this.list.hidden = true;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (shouldRestore) (opener?.isConnected ? opener : this.trigger).focus();
    this.onDisclosureChanged?.();
    return true;
  }

  dispose(): void {
    this.element.remove();
    this.setSource(null);
  }

  private refresh(): void {
    const focused = this.element.ownerDocument.activeElement;
    const hadFocus = this.element.contains(focused) || this.opener === focused;
    const previousRows = Array.from(this.rows.values());
    const focusedIndex = previousRows.findIndex(row => row.stop === focused || row.open === focused);
    const tasks = this.source?.getBackgroundTasks() ?? [];
    this.element.hidden = tasks.length === 0;
    if (!tasks.length) this.close();
    this.trigger.textContent = t('chat.backgroundTasks.count', { count: tasks.length });

    const activeIds = new Set(tasks.map(task => task.id));
    for (const [id, row] of this.rows) {
      if (activeIds.has(id)) continue;
      row.element.remove();
      this.rows.delete(id);
    }
    for (const task of tasks) {
      const row = this.rows.get(task.id) ?? this.createRow(task.id);
      row.description.textContent = task.description;
      row.agentType.textContent = task.agentType ?? '';
      row.agentType.hidden = !task.agentType;
      row.open.hidden = (!task.subagentTranscript && !task.readTranscript) || !this.openTranscript;
      const openLabel = t('chat.subagent.openConversation', { description: task.description });
      row.open.setAttribute('aria-label', openLabel);
      row.stop.disabled = row.requesting || task.stopping === true;
      row.stop.setAttribute('aria-label', t(
        row.stop.disabled ? 'chat.backgroundTasks.stoppingTask' : 'chat.backgroundTasks.stopTask',
        { task: task.description },
      ));
    }
    if (hadFocus && this.element.hidden) {
      this.focusComposer();
    } else if (focusedIndex >= 0) {
      const focusedRow = previousRows[focusedIndex];
      if (this.list.contains(focusedRow.element)
        && (focusedRow.open === focused ? !focusedRow.open.hidden : !focusedRow.stop.disabled)) return;
      const alternatives = [
        ...previousRows.slice(focusedIndex + 1),
        ...previousRows.slice(0, focusedIndex).reverse(),
        ...this.rows.values(),
      ];
      const next = alternatives.find(row => this.list.contains(row.element) && !row.stop.disabled);
      (next?.stop ?? (this.opener?.isConnected ? this.opener : this.trigger)).focus();
    }
  }

  private focusDisclosure(): void {
    if (this.element.hidden) this.focusComposer();
    else this.trigger.focus();
  }

  private createRow(id: string): BackgroundTaskRow {
    const source = this.source;
    const element = this.list.createEl('li', { cls: 'claudian-background-tasks-row' });
    const details = element.createDiv({ cls: 'claudian-background-tasks-details' });
    const description = details.createDiv();
    const agentType = details.createDiv({ cls: 'claudian-background-tasks-agent' });
    const actions = element.createDiv({ cls: 'claudian-background-tasks-actions' });
    const open = actions.createEl('button', {
      cls: 'claudian-background-tasks-open',
      attr: { type: 'button', 'data-tooltip-position': 'top' },
    });
    setIcon(open, 'external-link');
    const stop = actions.createEl('button', {
      cls: 'claudian-background-tasks-stop',
      attr: { type: 'button' },
    });
    stop.createSpan({ cls: 'claudian-background-tasks-stop-label', text: t('chat.followUp.stop') });
    stop.createSpan({ cls: 'claudian-background-tasks-stopping-label', text: t('chat.backgroundTasks.stopping') });
    const row = { element, description, agentType, open, stop, requesting: false };
    open.addEventListener('click', () => {
      if (!source || source !== this.source || this.rows.get(id) !== row || open.hidden) return;
      const task = source.getBackgroundTasks().find(item => item.id === id);
      if (!task || (!task.subagentTranscript && !task.readTranscript) || !this.openTranscript) return;
      this.close(true);
      this.openTranscript(task, source);
    });
    stop.addEventListener('click', () => {
      if (!source || stop.disabled || source !== this.source || this.rows.get(id) !== row) return;
      void this.stopTask(source, id, row);
    });
    this.rows.set(id, row);
    return row;
  }

  private async stopTask(source: BackgroundTaskSource, id: string, row: BackgroundTaskRow): Promise<void> {
    row.requesting = true;
    this.refresh();
    let accepted: boolean;
    try {
      accepted = await source.stopBackgroundTask(id);
    } catch {
      accepted = false;
    }
    if (source !== this.source || this.rows.get(id) !== row) return;
    row.requesting = false;
    this.refresh();
    if (!accepted && this.rows.get(id) === row && !row.stop.disabled) {
      new Notice(t('chat.backgroundTasks.stopFailed'));
    }
  }
}
