import { type App, Modal, setIcon } from 'obsidian';

import { t } from '../../../i18n/i18n';
import type { BranchRow } from '../session-manager/HistoryProjection';

export class ConversationBranchesModal extends Modal {
  constructor(
    app: App,
    private readonly rows: BranchRow[],
    private readonly anchorId: string,
    private readonly onSelect: (id: string) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(t('chat.history.branchTree'));
    const list = this.contentEl.createDiv({ cls: 'claudian-branches', attr: { role: 'list' } });
    const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' });
    const collapsed = new Set<string>();
    const elements: HTMLElement[] = [];
    const updateVisibility = () => {
      let hiddenBelow = Infinity;
      this.rows.forEach(({ depth, id }, index) => {
        const hidden = depth > hiddenBelow;
        elements[index].hidden = hidden;
        if (!hidden) hiddenBelow = collapsed.has(id) ? depth : Infinity;
      });
    };
    for (const row of this.rows) {
      const item = list.createDiv({ cls: 'claudian-branch-row', attr: { role: 'listitem' } });
      elements.push(item);
      item.style.setProperty('--branch-depth', String(Math.min(row.depth, 8)));
      if (row.childCount) {
        const toggle = item.createEl('button', {
          cls: 'claudian-branch-toggle',
          attr: { type: 'button', 'aria-expanded': 'true', 'aria-label': row.title },
        });
        setIcon(toggle, 'chevron-down');
        toggle.addEventListener('click', () => {
          const expanded = collapsed.delete(row.id);
          if (!expanded) collapsed.add(row.id);
          toggle.setAttribute('aria-expanded', String(expanded));
          setIcon(toggle, expanded ? 'chevron-down' : 'chevron-right');
          updateVisibility();
        });
      } else {
        setIcon(item.createSpan({ cls: 'claudian-branch-leaf' }), 'corner-down-right');
      }
      const open = item.createEl('button', { cls: 'claudian-branch-open', attr: { type: 'button' } });
      open.createSpan({ text: row.title });
      open.createEl('small', { text: date.format(row.createdAt) });
      if (row.id === this.anchorId) open.setAttribute('aria-current', 'true');
      open.addEventListener('click', () => {
        this.close();
        this.onSelect(row.id);
      });
    }
    list.querySelector<HTMLButtonElement>('[aria-current]')?.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
