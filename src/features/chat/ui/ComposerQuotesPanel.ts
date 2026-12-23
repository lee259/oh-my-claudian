import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';
import type { DiffNote } from '@/utils/diffNotes';

import type { QuotedMessage } from '../state/types';

export interface ComposerQuotesPanelCallbacks {
  onUpdateComment: (id: string, comment: string | undefined) => void;
  onRemove: (id: string) => void;
  onJumpToSource?: (quote: QuotedMessage) => void;
  onUpdateDiffNote?: (note: DiffNote, body: string) => void;
  onRemoveDiffNote?: (id: string) => void;
  onJumpToDiffNote?: (note: DiffNote) => void;
}

type ActiveTarget =
  | { kind: 'quote'; id: string }
  | { kind: 'diff-note'; id: string };

function diffNoteLocation(note: DiffNote): string {
  const fileName = note.filePath.split('/').pop() || note.filePath;
  return note.startLine !== undefined && note.startLine !== note.line
    ? `${fileName}:${note.startLine}-${note.line}`
    : `${fileName}:${note.line}`;
}

/**
 * Renders unified review pills (quoted messages, note quotes, and diff notes)
 * inside the composer wrapper above the text editor, with a clamped hover/edit
 * preview popover.
 */
export class ComposerQuotesPanel {
  private readonly containerEl: HTMLElement;
  private readonly popoverEl: HTMLElement;
  private quotes: QuotedMessage[] = [];
  private diffNotes: DiffNote[] = [];
  private active: ActiveTarget | null = null;
  private editing: ActiveTarget | null = null;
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
      if (!this.editing) this.scheduleHide();
    });
  }

  get element(): HTMLElement {
    return this.containerEl;
  }

  get popover(): HTMLElement {
    return this.popoverEl;
  }

  setQuotes(quotes: readonly QuotedMessage[]): void {
    this.quotes = quotes.map(quote => ({
      ...quote,
      ...(quote.source ? { source: { ...quote.source } } : {}),
      ...(quote.noteSource ? { noteSource: { ...quote.noteSource } } : {}),
    }));
    this.renderPills();
    this.syncActivePopover();
  }

  setDiffNotes(notes: readonly DiffNote[]): void {
    this.diffNotes = notes.map(note => ({ ...note }));
    this.renderPills();
    this.syncActivePopover();
  }

  dispose(): void {
    this.clearHideTimer();
    this.quotes = [];
    this.diffNotes = [];
    this.active = null;
    this.editing = null;
    this.anchorEl = null;
    this.containerEl.remove();
    this.popoverEl.remove();
  }

  private syncActivePopover(): void {
    if (!this.active) return;
    const exists = this.active.kind === 'quote'
      ? this.quotes.some(item => item.id === this.active?.id)
      : this.diffNotes.some(item => item.id === this.active?.id);
    if (!exists) {
      this.hidePopover();
      return;
    }
    const attr = this.active.kind === 'quote' ? 'data-quote-id' : 'data-diff-note-id';
    this.anchorEl = Array.from(this.containerEl.children).find(
      el => el.getAttribute(attr) === this.active?.id,
    ) as HTMLElement | undefined ?? null;
    this.renderPopover();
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
      if (!this.editing) this.hidePopover();
    }, 140);
  }

  private hidePopover(): void {
    this.clearHideTimer();
    this.active = null;
    this.editing = null;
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

  private commitEditing(target: ActiveTarget, value: string): void {
    if (!this.editing || this.editing.kind !== target.kind || this.editing.id !== target.id) return;
    this.editing = null;
    const trimmed = value.trim();
    if (target.kind === 'quote') {
      this.callbacks.onUpdateComment(target.id, trimmed || undefined);
    } else {
      const note = this.diffNotes.find(item => item.id === target.id);
      if (note) {
        if (trimmed) this.callbacks.onUpdateDiffNote?.(note, trimmed);
        else this.callbacks.onRemoveDiffNote?.(note.id);
      }
    }
    this.hidePopover();
    this.inputEl.focus();
  }

  private cancelEditing(): void {
    if (!this.editing) return;
    this.editing = null;
    this.hidePopover();
    this.inputEl.focus();
  }

  private isSameTarget(a: ActiveTarget | null, b: ActiveTarget): boolean {
    return a !== null && a.kind === b.kind && a.id === b.id;
  }

  private renderPills(): void {
    this.containerEl.replaceChildren();
    if (this.quotes.length === 0 && this.diffNotes.length === 0) {
      this.containerEl.hidden = true;
      return;
    }
    this.containerEl.hidden = false;

    for (let idx = 0; idx < this.quotes.length; idx++) {
      const quote = this.quotes[idx];
      const target: ActiveTarget = { kind: 'quote', id: quote.id };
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

      this.bindPillEvents(pill, trigger, target, () => this.callbacks.onRemove(quote.id));
    }

    for (const note of this.diffNotes) {
      const target: ActiveTarget = { kind: 'diff-note', id: note.id };
      const pill = this.containerEl.createDiv({ cls: 'claudian-composer-quote claudian-composer-quote--diff-note' });
      pill.dataset.diffNoteId = note.id;

      const trigger = pill.createEl('button', {
        cls: 'claudian-composer-quote-pill',
        attr: { type: 'button' },
      });
      const iconEl = trigger.createSpan({ cls: 'claudian-composer-quote-diff-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(iconEl, 'file-diff');
      trigger.createSpan({
        cls: 'claudian-composer-quote-text',
        text: diffNoteLocation(note),
      });
      if (note.body.trim()) {
        trigger.createSpan({
          cls: 'claudian-composer-quote-comment-badge',
          text: note.body.trim(),
        });
      }

      this.bindPillEvents(pill, trigger, target, () => this.callbacks.onRemoveDiffNote?.(note.id));
    }
  }

  private bindPillEvents(
    pill: HTMLElement,
    trigger: HTMLButtonElement,
    target: ActiveTarget,
    onRemove: () => void,
  ): void {
    pill.addEventListener('mouseenter', () => {
      this.clearHideTimer();
      if (this.editing && !this.isSameTarget(this.editing, target)) return;
      this.active = target;
      this.anchorEl = pill;
      this.renderPopover();
    });
    pill.addEventListener('mouseleave', () => {
      if (this.isSameTarget(this.editing, target)) return;
      this.scheduleHide();
    });
    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      this.clearHideTimer();
      this.active = target;
      this.editing = target;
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
      if (this.isSameTarget(this.active, target)) this.hidePopover();
      onRemove();
    });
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
    if (!this.active) {
      this.hidePopover();
      return;
    }
    if (this.active.kind === 'diff-note') {
      this.renderDiffNotePopover(this.active);
      return;
    }

    const quote = this.quotes.find(item => item.id === this.active?.id);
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

    const target: ActiveTarget = { kind: 'quote', id: quote.id };
    const hasComment = Boolean(quote.comment?.trim());
    if (this.isSameTarget(this.editing, target)) {
      this.renderInlineEditor(target, quote.comment ?? '');
      return;
    }

    const footer = this.popoverEl.createDiv({ cls: 'claudian-composer-quote-popover-footer' });
    if (hasComment) {
      this.renderCommentRow(footer, quote.comment!.trim(), target);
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
      this.editing = target;
      this.renderPopover();
      this.focusCommentInput();
    });

    if ((quote.source || quote.noteSource) && this.callbacks.onJumpToSource) {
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

  private renderDiffNotePopover(target: ActiveTarget): void {
    const note = this.diffNotes.find(item => item.id === target.id);
    if (!note) {
      this.hidePopover();
      return;
    }

    this.popoverEl.replaceChildren();
    this.popoverEl.hidden = false;

    this.popoverEl.createDiv({
      cls: 'claudian-composer-quote-popover-meta',
      text: diffNoteLocation(note),
    });

    if (this.isSameTarget(this.editing, target)) {
      this.renderInlineEditor(target, note.body);
      return;
    }

    this.popoverEl.createDiv({
      cls: 'claudian-composer-quote-popover-text',
      text: note.body.trim(),
    });

    const footer = this.popoverEl.createDiv({ cls: 'claudian-composer-quote-popover-footer' });
    const actions = footer.createDiv({ cls: 'claudian-composer-quote-actions' });
    if (this.callbacks.onUpdateDiffNote) {
      const editBtn = actions.createEl('button', {
        cls: 'claudian-composer-quote-action',
        attr: {
          type: 'button',
          'aria-label': t('chat.quote.editComment'),
          'data-tooltip-position': 'top',
        },
      });
      setIcon(editBtn, 'pencil');
      editBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        this.editing = target;
        this.renderPopover();
        this.focusCommentInput();
      });
    }
    if (this.callbacks.onJumpToDiffNote) {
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
        this.callbacks.onJumpToDiffNote?.(note);
      });
    }
    this.positionPopover();
  }

  private renderCommentRow(footer: HTMLElement, text: string, target: ActiveTarget): void {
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
      text,
    });
    commentRow.addEventListener('click', (event) => {
      event.stopPropagation();
      this.editing = target;
      this.renderPopover();
      this.focusCommentInput();
    });
  }

  private renderInlineEditor(target: ActiveTarget, initialValue: string): void {
    const editorWrap = this.popoverEl.createDiv({ cls: 'claudian-composer-quote-comment-editor' });
    const input = editorWrap.createEl('input', {
      cls: 'claudian-composer-quote-comment-input',
      attr: { type: 'text', placeholder: t('chat.quote.commentPlaceholder') },
    });
    input.value = initialValue;
    let cancelled = false;
    input.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        this.commitEditing(target, input.value);
      } else if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        cancelled = true;
        this.cancelEditing();
      }
    });
    input.addEventListener('blur', () => {
      if (!cancelled) this.commitEditing(target, input.value);
    });
    this.positionPopover();
  }
}
