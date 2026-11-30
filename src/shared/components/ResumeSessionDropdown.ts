/**
 * Oh My Claudian - Resume session dropdown
 *
 * Dropup UI for selecting a previous conversation to resume.
 * Shown when the /resume built-in command is executed.
 */
import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

import type { ConversationMeta } from '../../core/types';
import { SelectableDropdown } from './SelectableDropdown';

export interface ResumeSessionDropdownCallbacks {
  onSelect: (conversationId: string) => void;
  onDismiss: () => void;
}

const INPUT_ACCESSIBILITY_ATTRIBUTES = [
  'aria-haspopup',
  'aria-controls',
  'aria-expanded',
  'aria-activedescendant',
] as const;

let nextListboxId = 0;

export class ResumeSessionDropdown {
  private containerEl: HTMLElement;
  private inputEl: ComposerInputElement;
  private dropdownEl: HTMLElement;
  private sessionDropdown: SelectableDropdown<ConversationMeta>;
  private callbacks: ResumeSessionDropdownCallbacks;
  private conversations: ConversationMeta[];
  private currentConversationId: string | null;
  private selectedIndex = 0;
  private loading = false;
  private selectingWithKeyboard = false;
  private onInput: () => void;
  private listboxId: string;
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
    this.listboxId = `claudian-resume-listbox-${++nextListboxId}`;
    this.previousInputAttributes = new Map(
      INPUT_ACCESSIBILITY_ATTRIBUTES.map(attribute => [
        attribute,
        this.inputEl.getAttribute(attribute),
      ])
    );

    this.dropdownEl = this.containerEl.createDiv({ cls: 'claudian-resume-dropdown' });
    this.dropdownEl.createDiv({ cls: 'claudian-resume-header', text: t('chat.rendering.resume') });
    this.sessionDropdown = new SelectableDropdown(this.dropdownEl, {
      listClassName: 'claudian-resume-list',
      itemClassName: 'claudian-resume-item',
      emptyClassName: 'claudian-resume-empty',
      scrollSelectedIntoView: false,
    });
    this.configureInputAccessibility();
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
    const selectedId = this.conversations[this.selectedIndex]?.id;
    this.conversations = this.sortConversations(conversations);
    this.loading = loading;
    const index = this.conversations.findIndex(item => item.id === selectedId);
    this.selectedIndex = Math.max(0, index);
    this.render();
  }

  destroy(): void {
    this.inputEl.removeEventListener('input', this.onInput);
    this.restoreInputAccessibility();
    this.sessionDropdown.destroy();
    this.dropdownEl?.remove();
  }

  private dismiss(): void {
    this.dropdownEl.removeClass('visible');
    this.inputEl.removeAttribute('aria-activedescendant');
    this.callbacks.onDismiss();
  }

  private selectItem(): void {
    if (this.conversations.length === 0) return;
    const selected = this.conversations[this.selectedIndex];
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
    const maxIndex = this.conversations.length - 1;
    this.selectedIndex = Math.max(0, Math.min(maxIndex, this.selectedIndex + direction));
    this.updateSelection();
  }

  private updateSelection(scrollSelectedIntoView = true): void {
    const items = this.sessionDropdown.getElement()?.querySelectorAll('.claudian-resume-item') ?? [];
    let activeOptionId: string | null = null;
    items?.forEach((item, index) => {
      if (index === this.selectedIndex) {
        item.addClass('selected');
        item.setAttribute('aria-selected', 'true');
        activeOptionId = item.getAttribute('id');
        if (scrollSelectedIntoView) {
          this.revealInList(item as HTMLElement);
        }
      } else {
        item.removeClass('selected');
        item.setAttribute('aria-selected', 'false');
      }
    });

    if (activeOptionId) {
      this.inputEl.setAttribute('aria-activedescendant', activeOptionId);
    } else {
      this.inputEl.removeAttribute('aria-activedescendant');
    }
  }

  private revealInList(item: HTMLElement): void {
    const list = item.parentElement;
    if (!list) return;
    const listRect = list.getBoundingClientRect();
    const itemRect = item.getBoundingClientRect();
    if (itemRect.top < listRect.top) {
      list.scrollTop -= listRect.top - itemRect.top;
    } else if (itemRect.bottom > listRect.bottom) {
      list.scrollTop += itemRect.bottom - listRect.bottom;
    }
  }

  private sortConversations(conversations: ConversationMeta[]): ConversationMeta[] {
    return [...conversations].sort((a, b) => {
      return b.lastActivityAt - a.lastActivityAt;
    });
  }

  private render(): void {
    this.sessionDropdown.render({
      items: this.conversations,
      selectedIndex: this.selectedIndex,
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
      onItemClick: (_conversation, index) => {
        this.selectedIndex = index;
        this.selectItem();
      },
      onItemHover: (_conversation, index) => {
        // Scrolling can move a different row under a stationary pointer.
        if (!this.selectingWithKeyboard) this.selectedIndex = index;
        this.updateSelection(false);
      },
    });

    const list = this.sessionDropdown.getElement();
    if (!list) return;
    list.setAttribute('id', this.listboxId);
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', t('chat.rendering.resume'));

    const items = list.querySelectorAll('.claudian-resume-item');
    items.forEach((item, index) => {
      item.setAttribute('id', `${this.listboxId}-option-${index}`);
      item.setAttribute('role', 'option');
    });
    list.onmousemove = (event) => {
      this.selectingWithKeyboard = false;
      const item = (event.target as Element | null)?.closest('.claudian-resume-item');
      if (!item) return;
      const index = Array.from(items).indexOf(item);
      if (index < 0 || index === this.selectedIndex) return;
      this.selectedIndex = index;
      this.updateSelection(false);
    };

    if (this.conversations.length === 0) {
      this.inputEl.removeAttribute('aria-activedescendant');
      return;
    }

    this.updateSelection(false);
  }

  private configureInputAccessibility(): void {
    // Preserve the textarea's native multiline textbox semantics.
    this.inputEl.setAttribute('aria-haspopup', 'listbox');
    this.inputEl.setAttribute('aria-controls', this.listboxId);
    this.inputEl.removeAttribute('aria-expanded');
  }

  private restoreInputAccessibility(): void {
    for (const attribute of INPUT_ACCESSIBILITY_ATTRIBUTES) {
      const previousValue = this.previousInputAttributes.get(attribute) ?? null;
      if (previousValue === null) {
        this.inputEl.removeAttribute(attribute);
      } else {
        this.inputEl.setAttribute(attribute, previousValue);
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
