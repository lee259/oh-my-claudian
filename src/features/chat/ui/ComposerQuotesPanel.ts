import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

import type { QuotedMessage } from '../state/types';

export interface ComposerQuotesPanelCallbacks {
  onUpdateComment: (id: string, comment: string | undefined) => void;
  onRemove: (id: string) => void;
  onJumpToSource?: (quote: QuotedMessage) => void;
}

/**
 * Renders compact brand-tinted quote pills inside the composer wrapper above
 * the text editor, with a clamped hover/edit preview popover.
 */
export class ComposerQuotesPanel {
  private readonly containerEl: HTMLElement;
  private readonly popoverEl: HTMLElement;
  private quotes: QuotedMessage[] = [];
  private activeId: string | null = null;
  private editingId: string | null = null;
  private anchorEl: HTMLElement | null = null;
  private hideTimer: number | null = null;

  constructor(
    private readonly inputWrapper: HTMLElement,
    beforeEl: HTMLElement | null,
    private readonly inputEl: ComposerInputElement,
    private readonly callbacks: ComposerQuotesPanelCallbacks,
  ) {
    this.containerEl = inputWrapper.createDiv({ cls: 'claudian-composer-quotes' });
    this.containerEl.hidden = true;
    if (beforeEl && beforeEl.parentElement === inputWrapper && typeof inputWrapper.insertBefore === 'function') {
      inputWrapper.insertBefore(this.containerEl, beforeEl);
    } else if (typeof inputWrapper.prepend === 'function') {
      inputWrapper.prepend(this.containerEl);
    }

    this.popoverEl = inputWrapper.createDiv({ cls: 'claudian-composer-quote-popover' });
    this.popoverEl.hidden = true;
    this.popoverEl.addEventListener('mouseenter', () => this.clearHideTimer());
    this.popoverEl.addEventListener('mouseleave', () => {
      if (!this.editingId) this.scheduleHide();
    });
  }

  get element(): HTMLElement {
    return this.containerEl;
  }

  get popover(): HTMLElement {
    return this.popoverEl;
  }

  setQuotes(quotes: readonly QuotedMessage[]): void {
    this.quotes = quotes.map(quote => ({ ...quote, ...(quote.source ? { source: { ...quote.source } } : {}) }));
    this.renderPills();
    if (this.activeId && !this.quotes.some(quote => quote.id === this.activeId)) {
      this.hidePopover();
    } else if (this.activeId) {
      this.anchorEl = this.containerEl.querySelector<HTMLElement>(`[data-quote-id="${this.activeId}"]`);
      this.renderPopover();
    }
  }

  dispose(): void {
    this.clearHideTimer();
    this.quotes = [];
    this.activeId = null;
    this.editingId = null;
    this.anchorEl = null;
    this.containerEl.remove();
    this.popoverEl.remove();
  }

  private clearHideTimer(): void {
    if (this.hideTimer !== null) {
      window.clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
  }

  private scheduleHide(): void {
    this.clearHideTimer();
    this.hideTimer = window.setTimeout(() => {
      this.hideTimer = null;
      if (!this.editingId) this.hidePopover();
    }, 140);
  }

  private hidePopover(): void {
    this.clearHideTimer();
    this.activeId = null;
    this.editingId = null;
    this.anchorEl = null;
    this.popoverEl.hidden = true;
    this.popoverEl.replaceChildren();
  }

  private focusCommentInput(): void {
    const input = this.popoverEl.querySelector<HTMLInputElement>('.claudian-composer-quote-comment-input');
    input?.focus();
    if (input) {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
  }

  private commitEditing(id: string, value: string): void {
    if (this.editingId !== id) return;
    this.editingId = null;
    const trimmed = value.trim() || undefined;
    this.callbacks.onUpdateComment(id, trimmed);
    this.hidePopover();
    this.inputEl.focus();
  }

  private cancelEditing(): void {
    if (!this.editingId) return;
    this.editingId = null;
    this.hidePopover();
    this.inputEl.focus();
  }

  private renderPills(): void {
    this.containerEl.replaceChildren();
    if (this.quotes.length === 0) {
      this.containerEl.hidden = true;
      return;
    }
    this.containerEl.hidden = false;

    for (let idx = 0; idx < this.quotes.length; idx++) {
      const quote = this.quotes[idx];
      const pill = this.containerEl.createDiv({ cls: 'claudian-composer-quote' });
      pill.dataset.quoteId = quote.id;

      const trigger = pill.createEl('button', {
        cls: 'claudian-composer-quote-pill',
        attr: { type: 'button' },
      });
      trigger.createSpan({
        cls: 'claudian-composer-quote-index',
        text: String(idx + 1),
        attr: { 'aria-hidden': 'true' },
      });
      trigger.createSpan({
        cls: 'claudian-composer-quote-text',
        text: quote.text.trim().replace(/\s+/g, ' '),
      });
      if (quote.comment?.trim()) {
        trigger.createSpan({
          cls: 'claudian-composer-quote-comment-badge',
          text: quote.comment.trim(),
        });
      }

      pill.addEventListener('mouseenter', () => {
        this.clearHideTimer();
        if (this.editingId && this.editingId !== quote.id) return;
        this.activeId = quote.id;
        this.anchorEl = pill;
        this.renderPopover();
      });
      pill.addEventListener('mouseleave', () => {
        if (this.editingId === quote.id) return;
        this.scheduleHide();
      });
      trigger.addEventListener('click', (event) => {
        event.stopPropagation();
        this.clearHideTimer();
        this.activeId = quote.id;
        this.editingId = quote.id;
        this.anchorEl = pill;
        this.renderPopover();
        this.focusCommentInput();
      });

      const removeBtn = pill.createEl('button', {
        cls: 'claudian-composer-quote-action claudian-composer-quote-action--remove',
        attr: {
          type: 'button',
          'aria-label': t('common.remove'),
          'data-tooltip-position': 'top',
        },
      });
      setIcon(removeBtn, 'x');
      removeBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        if (this.activeId === quote.id) this.hidePopover();
        this.callbacks.onRemove(quote.id);
      });
    }
  }

  private positionPopover(): void {
    if (!this.anchorEl || !this.anchorEl.isConnected) return;
    const wrapperRect = this.inputWrapper.getBoundingClientRect();
    const anchorRect = this.anchorEl.getBoundingClientRect();
    const popoverWidth = this.popoverEl.offsetWidth;
    const maxLeft = Math.max(0, wrapperRect.width - popoverWidth);
    const left = Math.max(0, Math.min(anchorRect.left - wrapperRect.left, maxLeft));
    const bottom = Math.max(8, wrapperRect.bottom - anchorRect.top + 8);
    this.popoverEl.style.setProperty('--claudian-quote-popover-left', `${Math.round(left)}px`);
    this.popoverEl.style.setProperty('--claudian-quote-popover-bottom', `${Math.round(bottom)}px`);
  }

  private renderPopover(): void {
    const quote = this.quotes.find(item => item.id === this.activeId);
    if (!quote) {
      this.hidePopover();
      return;
    }

    this.popoverEl.replaceChildren();
    this.popoverEl.hidden = false;

    this.popoverEl.createDiv({
      cls: 'claudian-composer-quote-popover-text',
      text: quote.text.trim(),
    });

    const hasComment = Boolean(quote.comment?.trim());
    if (this.editingId === quote.id) {
      const editorWrap = this.popoverEl.createDiv({ cls: 'claudian-composer-quote-comment-editor' });
      const input = editorWrap.createEl('input', {
        cls: 'claudian-composer-quote-comment-input',
        attr: { type: 'text', placeholder: t('chat.quote.commentPlaceholder') },
      });
      input.value = quote.comment ?? '';
      let cancelled = false;
      input.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          this.commitEditing(quote.id, input.value);
        } else if (event.key === 'Escape' && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          cancelled = true;
          this.cancelEditing();
        }
      });
      input.addEventListener('blur', () => {
        if (!cancelled) this.commitEditing(quote.id, input.value);
      });
      this.positionPopover();
      return;
    }

    const footer = this.popoverEl.createDiv({ cls: 'claudian-composer-quote-popover-footer' });
    if (hasComment) {
      const commentRow = footer.createEl('button', {
        cls: 'claudian-composer-quote-comment',
        attr: { type: 'button' },
      });
      const arrow = commentRow.createSpan({
        cls: 'claudian-composer-quote-comment-icon',
        attr: { 'aria-hidden': 'true' },
      });
      setIcon(arrow, 'corner-down-right');
      commentRow.createSpan({
        cls: 'claudian-composer-quote-comment-text',
        text: quote.comment!.trim(),
      });
      commentRow.addEventListener('click', (event) => {
        event.stopPropagation();
        this.editingId = quote.id;
        this.renderPopover();
        this.focusCommentInput();
      });
    }

    const actions = footer.createDiv({ cls: 'claudian-composer-quote-actions' });
    const commentBtn = actions.createEl('button', {
      cls: 'claudian-composer-quote-action',
      attr: {
        type: 'button',
        'aria-label': t(hasComment ? 'chat.quote.editComment' : 'chat.quote.addComment'),
        'data-tooltip-position': 'top',
      },
    });
    setIcon(commentBtn, hasComment ? 'pencil' : 'message-square-plus');
    commentBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      this.editingId = quote.id;
      this.renderPopover();
      this.focusCommentInput();
    });

    if (quote.source && this.callbacks.onJumpToSource) {
      const jumpBtn = actions.createEl('button', {
        cls: 'claudian-composer-quote-action',
        attr: {
          type: 'button',
          'aria-label': t('chat.quote.jumpToSource'),
          'data-tooltip-position': 'top',
        },
      });
      setIcon(jumpBtn, 'arrow-up-right');
      jumpBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        this.callbacks.onJumpToSource?.(quote);
      });
    }
    this.positionPopover();
  }
}
