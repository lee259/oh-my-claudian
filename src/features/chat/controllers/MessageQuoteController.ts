import { htmlToMarkdown, setIcon } from 'obsidian';

import { selectedMathText } from '@/features/chat/rendering/renderedMath';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

const MESSAGE_SELECTOR = '.claudian-message';
const CONTENT_SELECTOR = '.claudian-message-content';
const BUTTON_GAP_PX = 6;
const EDGE_PADDING_PX = 8;

export interface MessageQuoteControllerOptions {
  messagesEl: HTMLElement;
  label: string;
  onQuote: (text: string, sourceMessageId?: string, comment?: string, range?: Range) => string | void;
  comment?: {
    placeholder: string;
    saveLabel: string;
    cancelLabel: string;
    deleteLabel: string;
    onUpdate: (quoteId: string, comment: string | undefined) => void;
    onDelete?: (quoteId: string) => void;
  };
  sideChat?: {
    label: string;
    isAvailable: () => boolean;
    onSideChat: (text: string, sourceMessageId?: string) => void;
  };
  saveSelection?: { label: string; onSave: (text: string) => void };
}

/** Formats selected message text as a Markdown blockquote. */
export function formatSelectionQuote(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => (line ? `> ${line}` : '>'))
    .join('\n');
}

/** Formats a quoted passage with an optional user comment underneath. */
export function formatQuotedMessage(quote: { text: string; comment?: string }): string {
  const formatted = formatSelectionQuote(quote.text);
  const comment = quote.comment?.trim();
  return comment ? `${formatted}\n\n${comment}` : formatted;
}

/** Appends a quote block to the composer and leaves the caret below it. */
export function appendQuoteToComposer(inputEl: ComposerInputElement, quote: string): void {
  const currentValue = inputEl.value;
  let separator = '';
  if (currentValue.trim()) {
    if (currentValue.endsWith('\n\n')) separator = '';
    else if (currentValue.endsWith('\n')) separator = '\n';
    else separator = '\n\n';
  }

  inputEl.value = `${currentValue}${separator}${quote}\n\n`;
  const cursorPosition = inputEl.value.length;
  inputEl.selectionStart = cursorPosition;
  inputEl.selectionEnd = cursorPosition;

  const EventConstructor = inputEl.ownerDocument.defaultView?.Event ?? Event;
  inputEl.dispatchEvent(new EventConstructor('input', { bubbles: true }));
  inputEl.focus();
}

/** Offers quoting and optional note saving for text selected inside one message. */
export class MessageQuoteController {
  readonly #messagesEl: HTMLElement;
  readonly #label: string;
  readonly #onQuote: MessageQuoteControllerOptions['onQuote'];
  readonly #comment: MessageQuoteControllerOptions['comment'];
  readonly #sideChat: MessageQuoteControllerOptions['sideChat'];
  readonly #saveSelection: MessageQuoteControllerOptions['saveSelection'];
  #menuEl: HTMLElement | null = null;
  #actionsEl: HTMLElement | null = null;
  #sideChatBtnEl: HTMLButtonElement | null = null;
  #commentFormEl: HTMLElement | null = null;
  #commentInputEl: HTMLTextAreaElement | null = null;
  #pendingCommentQuoteId: string | null = null;
  #disposed = false;

  readonly #onCopy = (event: ClipboardEvent): void => {
    if (!event.clipboardData || event.defaultPrevented) return;
    const range = this.#getMessageSelectionRange();
    if (!range) return;
    const text = selectedMathText(range);
    if (text === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  };
  readonly #onMouseUp = (): void => {
    if (this.#pendingCommentQuoteId) return;
    this.#showForCurrentSelection();
  };
  readonly #onSelectionChange = (): void => {
    if (this.#pendingCommentQuoteId) return;
    if (this.#menuEl && !this.#menuEl.hidden) this.#showForCurrentSelection();
  };
  readonly #onPointerDown = (event: Event): void => {
    if (!this.#pendingCommentQuoteId || !this.#menuEl) return;
    if (event.target instanceof Node && this.#menuEl.contains(event.target)) return;
    this.#hide();
  };
  readonly #onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && !event.isComposing) this.#hide();
  };
  readonly #onScroll = (event?: Event): void => {
    if (event?.target instanceof Node && this.#menuEl?.contains(event.target)) return;
    this.#hide();
  };

  constructor(options: MessageQuoteControllerOptions) {
    this.#messagesEl = options.messagesEl;
    this.#label = options.label;
    this.#onQuote = options.onQuote;
    this.#comment = options.comment;
    this.#sideChat = options.sideChat;
    this.#saveSelection = options.saveSelection;

    const doc = this.#messagesEl.ownerDocument;
    this.#messagesEl.addEventListener('copy', this.#onCopy);
    this.#messagesEl.addEventListener('mouseup', this.#onMouseUp);
    this.#messagesEl.addEventListener('scroll', this.#onScroll, { passive: true });
    doc.addEventListener('pointerdown', this.#onPointerDown, true);
    doc.addEventListener('selectionchange', this.#onSelectionChange);
    doc.addEventListener('keydown', this.#onKeyDown);
    doc.defaultView?.addEventListener('resize', this.#onScroll);
    doc.defaultView?.addEventListener('scroll', this.#onScroll, true);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    const doc = this.#messagesEl.ownerDocument;
    this.#messagesEl.removeEventListener('copy', this.#onCopy);
    this.#messagesEl.removeEventListener('mouseup', this.#onMouseUp);
    this.#messagesEl.removeEventListener('scroll', this.#onScroll);
    doc.removeEventListener('pointerdown', this.#onPointerDown, true);
    doc.removeEventListener('selectionchange', this.#onSelectionChange);
    doc.removeEventListener('keydown', this.#onKeyDown);
    doc.defaultView?.removeEventListener('resize', this.#onScroll);
    doc.defaultView?.removeEventListener('scroll', this.#onScroll, true);
    this.#pendingCommentQuoteId = null;
    this.#menuEl?.remove();
    this.#menuEl = null;
    this.#actionsEl = null;
    this.#sideChatBtnEl = null;
    this.#commentFormEl = null;
    this.#commentInputEl = null;
  }

  /** Opens the optional comment card anchored above a quote pin badge. */
  openCommentCard(quoteId: string, anchorEl: HTMLElement, currentComment = ''): void {
    const hostEl = this.#messagesEl.parentElement;
    if (!hostEl || !this.#comment) return;
    const menu = this.#ensureMenu(hostEl);
    this.#openCommentForm(menu, hostEl, quoteId, currentComment, anchorEl);
  }

  #showForCurrentSelection(): void {
    const range = this.#getMessageSelectionRange();
    const hostEl = this.#messagesEl.parentElement;
    if (!range || !hostEl) {
      this.#hide();
      return;
    }

    const menu = this.#ensureMenu(hostEl);
    if (this.#sideChatBtnEl && this.#sideChat) {
      this.#sideChatBtnEl.hidden = !this.#sideChat.isAvailable();
    }
    menu.hidden = false;
    if (!this.#position(menu, hostEl, range)) {
      this.#hide();
      return;
    }
  }

  #getMessageSelectionRange(): Range | null {
    const selection = this.#messagesEl.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;

    const range = selection.getRangeAt(0);
    const startContent = this.#closestMessageContent(range.startContainer);
    const endContent = this.#closestMessageContent(range.endContainer);
    return startContent && startContent === endContent && (selection.toString().trim() || selectedMathText(range)) ? range : null;
  }

  #closestMessageContent(node: Node): HTMLElement | null {
    const element = node.nodeType === 1 ? node as Element : node.parentElement;
    const contentEl = element?.closest<HTMLElement>(CONTENT_SELECTOR);
    const messageEl = contentEl?.closest(MESSAGE_SELECTOR);
    return contentEl && messageEl && this.#messagesEl.contains(messageEl) ? contentEl : null;
  }

  #ensureMenu(hostEl: HTMLElement): HTMLElement {
    if (this.#menuEl?.parentElement === hostEl) return this.#menuEl;
    this.#menuEl?.remove();
    const menu = hostEl.createDiv({
      cls: 'claudian-message-selection-actions',
      attr: { role: 'group' },
    });
    const actionsEl = menu.createDiv({ cls: 'claudian-message-selection-buttons' });
    this.#addAction(actionsEl, this.#label, 'quote', 'claudian-message-quote-btn', (text, range) => {
      const sourceMessageId = this.#closestMessageContent(range.startContainer)
        ?.closest<HTMLElement>(MESSAGE_SELECTOR)?.dataset.messageId;
      const clonedRange = typeof range.cloneRange === 'function' ? range.cloneRange() : undefined;
      const quoteId = sourceMessageId
        ? this.#onQuote(text, sourceMessageId, undefined, clonedRange)
        : this.#onQuote(text, undefined, undefined, clonedRange);
      if (this.#comment && typeof quoteId === 'string' && quoteId) {
        this.#openCommentForm(menu, hostEl, quoteId);
      } else {
        this.#hide();
      }
    }, 'text', false);
    if (this.#comment) {
      const formEl = menu.createDiv({ cls: 'claudian-message-selection-comment-form' });
      formEl.hidden = true;
      const inputEl = formEl.createEl('textarea', {
        cls: 'claudian-message-selection-comment-input',
        attr: { rows: '2', placeholder: this.#comment.placeholder },
      });
      const footerEl = formEl.createDiv({ cls: 'claudian-message-selection-comment-footer' });
      const deleteBtn = footerEl.createEl('button', {
        cls: 'claudian-message-selection-comment-delete',
        attr: { type: 'button', 'aria-label': this.#comment.deleteLabel, 'data-tooltip-position': 'top' },
      });
      setIcon(deleteBtn.createSpan({ attr: { 'aria-hidden': 'true' } }), 'trash-2');
      const rightActions = footerEl.createDiv({ cls: 'claudian-message-selection-comment-actions' });
      const cancelBtn = rightActions.createEl('button', {
        cls: 'claudian-message-selection-comment-cancel',
        text: this.#comment.cancelLabel,
        attr: { type: 'button' },
      });
      const saveBtn = rightActions.createEl('button', {
        cls: 'claudian-message-selection-comment-save',
        text: this.#comment.saveLabel,
        attr: { type: 'button' },
      });
      const submit = () => this.#submitComment();
      inputEl.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          submit();
        } else if (event.key === 'Escape' && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          this.#hide();
        }
      });
      deleteBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        const quoteId = this.#pendingCommentQuoteId;
        this.#hide();
        if (quoteId) this.#comment?.onDelete?.(quoteId);
      });
      cancelBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        this.#hide();
      });
      saveBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        submit();
      });
      this.#commentFormEl = formEl;
      this.#commentInputEl = inputEl;
    }
    if (this.#sideChat) {
      const { label, onSideChat } = this.#sideChat;
      this.#sideChatBtnEl = this.#addAction(actionsEl, label, 'git-branch', 'claudian-message-side-chat-btn', (text, range) => {
        const sourceMessageId = this.#closestMessageContent(range.startContainer)
          ?.closest<HTMLElement>(MESSAGE_SELECTOR)?.dataset.messageId;
        onSideChat(text, sourceMessageId);
      }, 'text');
    }
    if (this.#saveSelection) {
      const { label, onSave } = this.#saveSelection;
      this.#addAction(actionsEl, label, 'file-plus-2', 'claudian-message-save-selection-btn', text => onSave(text), 'markdown');
    }
    this.#actionsEl = actionsEl;
    this.#menuEl = menu;
    return menu;
  }

  #addAction(
    menu: HTMLElement,
    label: string,
    icon: string,
    cls: string,
    action: (text: string, range: Range) => void,
    format: 'text' | 'markdown',
    hideAfter = true,
  ): HTMLButtonElement {
    const button = menu.createEl('button', {
      cls: `claudian-message-selection-action ${cls}`,
      attr: { type: 'button' },
    });
    setIcon(button.createSpan({ cls: 'claudian-message-selection-action-icon', attr: { 'aria-hidden': 'true' } }), icon);
    button.createSpan({ cls: 'claudian-message-selection-action-label', text: label });
    // Preserve the browser selection until the click handler reads it.
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      this.#act(action, format, hideAfter);
    });
    return button;
  }

  #openCommentForm(
    menu: HTMLElement,
    hostEl: HTMLElement,
    quoteId: string,
    currentComment = '',
    anchorEl?: HTMLElement,
  ): void {
    if (!this.#actionsEl || !this.#commentFormEl || !this.#commentInputEl) return;
    this.#pendingCommentQuoteId = quoteId;
    this.#actionsEl.hidden = true;
    this.#commentFormEl.hidden = false;
    menu.classList.add('is-commenting');
    menu.hidden = false;
    this.#commentInputEl.value = currentComment;
    const hostRect = hostEl.getBoundingClientRect();
    let top = Number.parseFloat(menu.style.getPropertyValue('--claudian-quote-btn-top')) || EDGE_PADDING_PX;
    let left = Number.parseFloat(menu.style.getPropertyValue('--claudian-quote-btn-left')) || EDGE_PADDING_PX;
    if (anchorEl) {
      const anchorRect = anchorEl.getBoundingClientRect();
      top = anchorRect.top - hostRect.top - menu.offsetHeight - BUTTON_GAP_PX;
      if (top < EDGE_PADDING_PX) {
        top = anchorRect.bottom - hostRect.top + BUTTON_GAP_PX;
      }
      left = anchorRect.left - hostRect.left - menu.offsetWidth / 2 + anchorRect.width / 2;
    }
    const maxLeft = Math.max(EDGE_PADDING_PX, hostRect.width - menu.offsetWidth - EDGE_PADDING_PX);
    const maxTop = Math.max(EDGE_PADDING_PX, hostRect.height - menu.offsetHeight - EDGE_PADDING_PX);
    menu.style.setProperty('--claudian-quote-btn-left', `${Math.round(Math.min(Math.max(left, EDGE_PADDING_PX), maxLeft))}px`);
    menu.style.setProperty('--claudian-quote-btn-top', `${Math.round(Math.min(Math.max(top, EDGE_PADDING_PX), maxTop))}px`);
    this.#commentInputEl.focus();
  }

  #submitComment(): void {
    const quoteId = this.#pendingCommentQuoteId;
    if (!quoteId) return;
    const comment = this.#commentInputEl?.value.trim() || undefined;
    this.#hide();
    this.#comment?.onUpdate(quoteId, comment);
  }

  #position(button: HTMLElement, hostEl: HTMLElement, range: Range): boolean {
    const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
    const anchor = rects.at(-1);
    if (!anchor) return false;

    const hostRect = hostEl.getBoundingClientRect();
    const buttonWidth = button.offsetWidth;
    const buttonHeight = button.offsetHeight;
    let top = anchor.bottom - hostRect.top + BUTTON_GAP_PX;
    if (top + buttonHeight > hostRect.height - EDGE_PADDING_PX) {
      top = rects[0].top - hostRect.top - buttonHeight - BUTTON_GAP_PX;
    }
    const maxLeft = Math.max(EDGE_PADDING_PX, hostRect.width - buttonWidth - EDGE_PADDING_PX);
    const left = Math.min(
      Math.max(anchor.right - hostRect.left - buttonWidth / 2, EDGE_PADDING_PX),
      maxLeft,
    );

    button.style.setProperty('--claudian-quote-btn-top', `${Math.round(Math.max(top, EDGE_PADDING_PX))}px`);
    button.style.setProperty('--claudian-quote-btn-left', `${Math.round(left)}px`);
    return true;
  }

  #act(action: (text: string, range: Range) => void, format: 'text' | 'markdown', hideAfter = true): void {
    const selection = this.#messagesEl.ownerDocument.getSelection();
    const range = this.#getMessageSelectionRange();
    const text = range
      ? format === 'markdown' ? this.#selectionMarkdown(range) : selectedMathText(range) ?? selection?.toString() ?? ''
      : '';
    selection?.removeAllRanges();
    if (hideAfter) this.#hide();
    if (text && range) action(text, range);
  }

  #selectionMarkdown(range: Range): string {
    const contentEl = this.#closestMessageContent(range.startContainer)!;
    let fragment: Node = range.cloneContents();
    // cloneContents omits common ancestors, such as a link or code block when
    // only part of its text is selected. Restore their structure, not siblings.
    let ancestor = range.commonAncestorContainer;
    if (ancestor.nodeType !== 1) ancestor = ancestor.parentNode!;
    while (ancestor !== contentEl) {
      const wrapper = ancestor.cloneNode(false);
      wrapper.appendChild(fragment);
      fragment = wrapper;
      ancestor = ancestor.parentNode!;
    }
    const container = createDiv();
    container.appendChild(fragment);
    container.querySelectorAll('.claudian-code-header, button').forEach(element => element.remove());
    // A text selection omits the task checkbox sibling. Pair the retained list
    // items in document order and restore only their live checkbox state.
    const sourceItems = Array.from(contentEl.querySelectorAll('li')).filter(item => range.intersectsNode(item));
    container.querySelectorAll('li').forEach((item, index) => {
      const sourceCheckbox = sourceItems[index]?.querySelector<HTMLInputElement>(':scope > input[type="checkbox"]');
      if (!sourceCheckbox) return;
      let checkbox = item.querySelector<HTMLInputElement>(':scope > input[type="checkbox"]');
      if (!checkbox) {
        checkbox = sourceCheckbox.cloneNode(false) as HTMLInputElement;
        item.prepend(checkbox);
      }
      checkbox.toggleAttribute('checked', sourceCheckbox.checked);
    });
    for (const math of container.querySelectorAll<HTMLElement>('.math[data-claudian-tex]')) {
      math.replaceWith(math.dataset.claudianTex!);
    }
    return htmlToMarkdown(container);
  }

  #hide(): void {
    this.#pendingCommentQuoteId = null;
    if (this.#actionsEl) this.#actionsEl.hidden = false;
    if (this.#commentFormEl) this.#commentFormEl.hidden = true;
    if (this.#commentInputEl) this.#commentInputEl.value = '';
    if (this.#menuEl) {
      this.#menuEl.classList.remove('is-commenting');
      this.#menuEl.hidden = true;
    }
  }
}
