import { Menu, setIcon } from 'obsidian';

import type { ChatMessage } from '@/core/types';
import { t } from '@/i18n/i18n';
import { mapWithConcurrency } from '@/utils/concurrency';
import { extractUserDisplayContent } from '@/utils/context';

import { getOrCreateMessageActionRow } from './MessageActionRow';

export interface PromptActions {
  editable: boolean;
  current: string;
  versions: string[];
  navigate: (id: string) => void;
  preview?(id: string): Promise<string | undefined>;
  edit(text: string): void;
}

function iconButton(parent: HTMLElement, icon: string, name: string, click: () => void) {
  const button = parent.createEl('button', {
    attr: { type: 'button', 'aria-label': name, 'data-tooltip-position': 'top' },
  });
  setIcon(button, icon);
  button.addEventListener('click', click);
  return button;
}

export function renderPromptActions(element: HTMLElement, text: string, actions: PromptActions) {
  const row = getOrCreateMessageActionRow(element);
  row.querySelector('.claudian-prompt-actions')?.remove();
  if (!actions.editable && !actions.versions.length) return;
  const controls = row.createSpan({ cls: 'claudian-prompt-actions' });
  row.prepend(controls);
  const { versions, current, navigate } = actions;
  const index = versions.indexOf(current);
  if (versions.length > 1 && index >= 0) {
    controls.classList.add('claudian-prompt-versions');
    iconButton(controls, 'chevron-left', t('chat.branching.previous'), () => navigate(versions[index - 1])).disabled = !index;
    const anchor = controls.createSpan({ cls: 'claudian-version-picker' });
    const picker = anchor.createEl('button', { text: `${index + 1}/${versions.length}`, attr: { type: 'button' } });
    const openMenu = async () => {
      const owner = picker.ownerDocument.defaultView ?? window;
      picker.disabled = true;
      picker.setAttribute('aria-busy', 'true');
      let status: HTMLElement | undefined;
      const spinnerTimer = owner.setTimeout(() => {
        if (!picker.isConnected) return;
        status = anchor.createSpan({ cls: 'claudian-version-picker-status', attr: { role: 'status' } });
        setIcon(status.createSpan({ attr: { 'aria-hidden': 'true' } }), 'loader-circle');
      }, 1000);
      const labelTimer = owner.setTimeout(() => {
        if (status?.isConnected) status.createSpan({ cls: 'claudian-version-picker-label', text: t('common.loading') });
      }, 3000);
      const previews = await mapWithConcurrency(versions, async id => {
        try { return await actions.preview?.(id); } catch { return undefined; }
      }, 3).finally(() => {
        owner.clearTimeout(spinnerTimer);
        owner.clearTimeout(labelTimer);
        status?.remove();
        picker.removeAttribute('aria-busy');
        picker.disabled = false;
      });
      if (!picker.isConnected) return;
      const menu = new Menu();
      versions.forEach((id, i) => {
        const preview = previews[i]?.replace(/\s+/g, ' ').slice(0, 60);
        menu.addItem(item => item.setTitle(preview ? `${i + 1} · ${preview}` :
          t('chat.branching.position', { index: String(i + 1), count: String(versions.length) }))
          .setChecked(id === current).onClick(() => navigate(id)));
      });
      const rect = picker.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom }, picker.ownerDocument);
    };
    picker.addEventListener('click', () => { void openMenu(); });
    iconButton(controls, 'chevron-right', t('chat.branching.next'), () => navigate(versions[index + 1]))
      .disabled = index === versions.length - 1;
  }
  if (!actions.editable) return;
  iconButton(controls, 'pencil', t('common.edit'), () => actions.edit(text));
}

export function promptText(message: ChatMessage): string {
  return message.displayContent ?? extractUserDisplayContent(message.content) ?? message.content;
}
