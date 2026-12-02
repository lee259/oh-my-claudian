import { Notice } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { t } from '@/i18n/i18n';

interface BackgroundTaskSource {
  getBackgroundTasks(): readonly ProviderBackgroundTask[];
  subscribeBackgroundTasks(listener: () => void): () => void;
  stopBackgroundTask(id: string): Promise<boolean>;
}

interface BackgroundTaskRow {
  element: HTMLLIElement;
  description: HTMLElement;
  agentType: HTMLElement;
  stop: HTMLButtonElement;
}

/** A disclosure for the current chat's live provider tasks. */
export class BackgroundTasksControl {
  private readonly element: HTMLElement;
  private readonly trigger: HTMLButtonElement;
  private readonly list: HTMLUListElement;
  private readonly rows = new Map<string, BackgroundTaskRow>();
  private source: BackgroundTaskSource | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(parent: HTMLElement) {
    this.element = parent.createDiv({ cls: 'claudian-background-tasks' });
    this.trigger = this.element.createEl('button', {
      cls: 'claudian-background-tasks-trigger',
      attr: { type: 'button', 'aria-expanded': 'false' },
    });
    this.list = this.element.createEl('ul', { cls: 'claudian-background-tasks-list' });
    this.list.hidden = true;
    this.element.hidden = true;
    this.trigger.addEventListener('click', () => {
      if (this.close()) return;
      this.list.hidden = false;
      this.trigger.setAttribute('aria-expanded', 'true');
    });
  }

  setSource(source: BackgroundTaskSource | null): void {
    if (this.source === source) return;
    this.unsubscribe?.();
    this.close();
    this.list.replaceChildren();
    this.rows.clear();
    this.source = source;
    this.unsubscribe = source?.subscribeBackgroundTasks(() => this.refresh()) ?? null;
    this.refresh();
  }

  contains(node: Node): boolean {
    return this.element.contains(node);
  }

  close(restoreFocus = false): boolean {
    if (this.list.hidden) return false;
    this.list.hidden = true;
    this.trigger.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.trigger.focus();
    return true;
  }

  dispose(): void {
    this.setSource(null);
    this.element.remove();
  }

  private refresh(): void {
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
      row.stop.disabled = task.stopping === true;
      row.stop.setAttribute('aria-busy', String(row.stop.disabled));
      row.stop.setAttribute('aria-label', t('chat.backgroundTasks.stopTask', { task: task.description }));
    }
  }

  private createRow(id: string): BackgroundTaskRow {
    const source = this.source;
    const element = this.list.createEl('li', { cls: 'claudian-background-tasks-row' });
    const details = element.createDiv({ cls: 'claudian-background-tasks-details' });
    const description = details.createDiv();
    const agentType = details.createDiv({ cls: 'claudian-background-tasks-agent' });
    const stop = element.createEl('button', {
      cls: 'claudian-background-tasks-stop',
      text: t('chat.followUp.stop'),
      attr: { type: 'button' },
    });
    stop.addEventListener('click', () => {
      if (!source || source !== this.source || this.rows.get(id)?.element !== element) return;
      void source.stopBackgroundTask(id).catch(() => {
        if (source === this.source && this.rows.get(id)?.element === element) {
          new Notice(t('chat.backgroundTasks.stopFailed'));
        }
      });
    });
    const row = { element, description, agentType, stop };
    this.rows.set(id, row);
    return row;
  }
}
