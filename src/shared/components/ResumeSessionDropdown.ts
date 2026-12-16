/**
 * Oh My Claudian - Resume session dropdown
 *
 * Dropup UI for selecting a previous conversation to resume.
 * Shown when the /resume built-in command is executed.
 */
import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import { type ComposerInputElement, getComposerTextbox } from '@/shared/components/ComposerInput';

import type { ConversationMeta } from '../../core/types';
import { SelectableDropdown } from './SelectableDropdown';

export interface ResumeSessionDropdownCallbacks {
  onSelect: (conversationId: string) => void;
  onDismiss: () => void;
}

const INPUT_ACCESSIBILITY_ATTRIBUTES = [
  'aria-autocomplete',
  'aria-haspopup',
  'aria-controls',
  'aria-expanded',
  'aria-activedescendant',
] as const;

export class ResumeSessionDropdown {
  private containerEl: HTMLElement;
  private inputEl: ComposerInputElement;
  private dropdownEl: HTMLElement;
  private sessionDropdown: SelectableDropdown<ConversationMeta>;
  private callbacks: ResumeSessionDropdownCallbacks;
  private conversations: ConversationMeta[];
  private currentConversationId: string | null;
  private loading = false;
  private selectingWithKeyboard = false;
  private onInput: () => void;
  private textbox: HTMLElement;
  private previousInputAttributes: Map<string, string | null>;

  constructor(
    containerEl: HTMLElement,
    inputEl: ComposerInputElement,
    conversations: ConversationMeta[],
    currentConversationId: string | null,
    callbacks: ResumeSessionDropdownCallbacks
  ) {
    this.containerEl = containerEl;
    this.inputEl = inputEl;
    this.conversations = this.sortConversations(conversations);
    this.currentConversationId = currentConversationId;
    this.callbacks = callbacks;
    this.textbox = getComposerTextbox(inputEl);
    this.previousInputAttributes = new Map(
      INPUT_ACCESSIBILITY_ATTRIBUTES.map(attribute => [
        attribute,
        this.textbox.getAttribute(attribute),
      ])
    );

    this.dropdownEl = this.containerEl.createDiv({ cls: 'claudian-resume-dropdown' });
    this.dropdownEl.createDiv({ cls: 'claudian-resume-header', text: t('chat.rendering.resume') });
    this.sessionDropdown = new SelectableDropdown(this.dropdownEl, {
      listClassName: 'claudian-resume-list',
      itemClassName: 'claudian-resume-item',
      emptyClassName: 'claudian-resume-empty',
      accessibility: { inputEl, label: t('chat.rendering.resume') },
      shouldSelectOnHover: () => !this.selectingWithKeyboard,
    });
    this.textbox.removeAttribute('aria-expanded');
    this.render();
    this.dropdownEl.addClass('visible');

    // Auto-dismiss when user starts typing
    this.onInput = () => this.dismiss();
    this.inputEl.addEventListener('input', this.onInput);
  }

  handleKeydown(e: KeyboardEvent): boolean {
    if (!this.isVisible()) return false;
    if (e.key === 'Tab' && (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey)) return false;

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        this.navigate(1);
        return true;
      case 'ArrowUp':
        e.preventDefault();
        this.navigate(-1);
        return true;
      case 'Enter':
      case 'Tab':
        if (this.conversations.length > 0) {
          e.preventDefault();
          this.selectItem();
          return true;
        }
        return false;
      case 'Escape':
        e.preventDefault();
        this.dismiss();
        return true;
    }
    return false;
  }

  isVisible(): boolean {
    return this.dropdownEl?.hasClass('visible') ?? false;
  }

  updateConversations(conversations: ConversationMeta[], loading = false): void {
    const selectedId = this.sessionDropdown.getSelectedItem()?.id;
    this.conversations = this.sortConversations(conversations);
    this.loading = loading;
    const index = this.conversations.findIndex(item => item.id === selectedId);
    this.render(Math.max(0, index));
  }

  destroy(): void {
    this.inputEl.removeEventListener('input', this.onInput);
    const controls = this.textbox.getAttribute('aria-controls');
    const ownsPopup = !controls || controls === this.sessionDropdown.getElement()?.getAttribute('id');
    this.sessionDropdown.destroy();
    if (ownsPopup) this.restoreInputAccessibility();
    this.dropdownEl?.remove();
  }

  private dismiss(): void {
    this.dropdownEl.removeClass('visible');
    this.textbox.removeAttribute('aria-activedescendant');
    this.callbacks.onDismiss();
  }

  private selectItem(): void {
    if (this.conversations.length === 0) return;
    const selected = this.sessionDropdown.getSelectedItem();
    if (!selected) return;

    // Dismiss without switching if selecting the current conversation
    if (selected.id === this.currentConversationId) {
      this.dismiss();
      return;
    }

    this.callbacks.onSelect(selected.id);
  }

  private navigate(direction: number): void {
    this.selectingWithKeyboard = true;
    this.sessionDropdown.moveSelection(direction);
  }

  private sortConversations(conversations: ConversationMeta[]): ConversationMeta[] {
    return [...conversations].sort((a, b) => {
      return b.lastActivityAt - a.lastActivityAt;
    });
  }

  private render(selectedIndex = 0): void {
    this.sessionDropdown.render({
      items: this.conversations,
      selectedIndex,
      emptyText: this.loading ? t('common.loading') : t('chat.errors.noResume'),
      getItemClass: (conversation) => (
        conversation.id === this.currentConversationId ? 'current' : undefined
      ),
      renderItem: (conversation, item) => {
        const isCurrent = conversation.id === this.currentConversationId;
        const iconEl = item.createDiv({ cls: 'claudian-resume-item-icon' });
        setIcon(iconEl, isCurrent ? 'message-square-dot' : 'message-square');

        const content = item.createDiv({ cls: 'claudian-resume-item-content' });
        const titleEl = content.createDiv({ cls: 'claudian-resume-item-title', text: conversation.title });
        titleEl.setAttribute('title', conversation.title);
        content.createDiv({
          cls: 'claudian-resume-item-date',
          text: isCurrent ? t('chat.rendering.currentSession') : this.formatDate(conversation.lastActivityAt),
        });
      },
      onItemClick: () => this.selectItem(),
    });

    // A stationary pointer may enter another row when keyboard navigation scrolls the list.
    this.sessionDropdown.getElement()?.querySelectorAll<HTMLElement>('.claudian-resume-item').forEach((item, index) => {
      item.onmousemove = () => {
        if (!this.selectingWithKeyboard) return;
        this.selectingWithKeyboard = false;
        this.sessionDropdown.moveSelection(index - this.sessionDropdown.getSelectedIndex(), false);
      };
    });
  }

  private restoreInputAccessibility(): void {
    for (const attribute of INPUT_ACCESSIBILITY_ATTRIBUTES) {
      const previousValue = this.previousInputAttributes.get(attribute) ?? null;
      if (previousValue === null) {
        this.textbox.removeAttribute(attribute);
      } else {
        this.textbox.setAttribute(attribute, previousValue);
      }
    }
  }

  private formatDate(timestamp: number): string {
    const date = new Date(timestamp);
    const now = new Date();

    if (date.toDateString() === now.toDateString()) {
      return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
}
