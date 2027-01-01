import { setIcon } from 'obsidian';

import type { ChatMessage, ToolCallInfo } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { OPEN_SUBAGENT_TRANSCRIPT_EVENT, type OpenSubagentTranscriptDetail } from '../OpenSubagentTranscriptEvent';

export type TranscriptMessageRenderer = (
  containerEl: HTMLElement,
  messages: ChatMessage[],
) => void;

export interface SubagentTranscriptPanelOptions {
  /** Human-readable subagent task description shown in the panel heading. */
  description?: string;
  /** Live status string (running/completed/error/orphaned). */
  status?: 'running' | 'completed' | 'error' | 'orphaned';
}

const STATUS_LABEL_KEYS: Record<
  NonNullable<SubagentTranscriptPanelOptions['status']>,
  'chat.subagentTranscript.runningLabel'
  | 'chat.subagentTranscript.completedLabel'
  | 'chat.subagentTranscript.errorLabel'
  | 'chat.subagentTranscript.orphanedLabel'
> = {
  running: 'chat.subagentTranscript.runningLabel',
  completed: 'chat.subagentTranscript.completedLabel',
  error: 'chat.subagentTranscript.errorLabel',
  orphaned: 'chat.subagentTranscript.orphanedLabel',
};

const STATUS_ICONS: Record<NonNullable<SubagentTranscriptPanelOptions['status']>, string> = {
  running: 'loader-2',
  completed: 'circle-check',
  error: 'x',
  orphaned: 'alert-circle',
};

/** Keep the viewport pinned to the bottom within this many px. */
const SCROLL_FOLLOW_THRESHOLD_PX = 24;

/**
 * A resizable drawer that shows a read-only transcript of one async
 * subagent while the live main conversation keeps streaming underneath.
 *
 * The panel owns only its DOM shell and status state. Rendering transcript
 * {@link ChatMessage}s is delegated to {@link setMessageRenderer} so the
 * host can reuse the app's stored-message rendering pipeline; data loading is
 * the responsibility of the wiring layer, which calls {@link renderMessages}.
 */
export class SubagentTranscriptPanel {
  private hostEl: HTMLElement;
  private rootEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private titleEl: HTMLElement | null = null;
  private backBarEl: HTMLElement | null = null;
  private messagesContainerEl: HTMLElement | null = null;
  private renderer: TranscriptMessageRenderer | null = null;
  private backHandler: (() => boolean | void) | null = null;
  private dismissHandler: (() => void) | null = null;
  private split = 55;
  private cancelRestore?: () => void;
  private drag?: { id: number; y: number; split: number };
  private grip?: HTMLElement;
  private expandButton?: HTMLButtonElement;
  private status: NonNullable<SubagentTranscriptPanelOptions['status']> = 'running';
  private lastRenderedSignature: string | null = null;
  private previouslyFocusedEl: HTMLElement | null = null;
  private static nextTitleId = 0;

  constructor(hostEl: HTMLElement, private readonly openChild?: (detail: OpenSubagentTranscriptDetail) => void) {
    this.hostEl = hostEl;
  }

  isOpen(): boolean {
    return this.rootEl !== null && !this.rootEl.hasClass('claudian-hidden');
  }

  setMessageRenderer(renderer: TranscriptMessageRenderer): void {
    this.renderer = renderer;
  }

  getScrollTop(): number {
    return this.messagesContainerEl?.scrollTop ?? 0;
  }

  restorePosition(top: number, focus = true): void {
    this.cancelRestore?.();
    const body = this.messagesContainerEl;
    if (!body) return;
    if (focus) this.backBarEl?.focus?.({ preventScroll: true });
    body.scrollTop = top;
    const win = body.ownerDocument.defaultView;
    if (!win || body.scrollTop + 1 >= top) return;

    // Markdown is rendered asynchronously. Stop retrying as soon as the user takes over.
    const restore = () => {
      body.scrollTop = top;
      if (body.scrollTop + 1 >= top) stop();
    };
    const observer = new win.MutationObserver(restore);
    const stop = () => {
      observer.disconnect();
      win.clearTimeout(timer);
      body.removeEventListener('load', restore, true);
      for (const event of ['wheel', 'pointerdown', 'keydown']) body.removeEventListener(event, stop);
      this.cancelRestore = undefined;
    };
    const timer = win.setTimeout(stop, 3000);
    this.cancelRestore = stop;
    observer.observe(body, { childList: true, subtree: true });
    body.addEventListener('load', restore, true);
    for (const event of ['wheel', 'pointerdown', 'keydown']) body.addEventListener(event, stop);
  }

  /** Register a handler invoked when the user leaves the transcript view. */
  setDismissHandler(handler: () => void): void {
    this.dismissHandler = handler;
  }

  setBackHandler(handler: () => boolean | void): void {
    this.backHandler = handler;
  }

  open(options: SubagentTranscriptPanelOptions = {}): void {
    if (options.status) {
      this.status = options.status;
    }
    this.ensureDom();
    this.titleEl?.setText(options.description || t('chat.subagentTranscript.title'));
    if (!this.rootEl) return;
    const wasOpen = this.isOpen();
    this.rootEl.removeClass('claudian-hidden');
    this.updateStatus();
    if (!wasOpen) {
      this.moveFocusIntoPanel();
    }
  }

  close(): void {
    if (!this.rootEl) return;
    const wasOpen = this.isOpen();
    this.cancelRestore?.();
    this.setFullHeight(false);
    this.rootEl.addClass('claudian-hidden');
    if (wasOpen) {
      this.restoreFocus();
    }
  }

  setStatus(status: SubagentTranscriptPanelOptions['status']): void {
    if (!status) return;
    this.status = status;
    this.updateStatus();
  }

  hideStatus(): void {
    this.statusEl?.parentElement?.addClass('claudian-hidden');
  }

  /** Render a read-only transcript into the panel body. */
  renderMessages(messages: ChatMessage[]): void {
    this.ensureDom();
    if (!this.messagesContainerEl) return;

    const signature = buildMessagesSignature(messages);
    if (signature === this.lastRenderedSignature) {
      return;
    }
    this.lastRenderedSignature = signature;

    const container = this.messagesContainerEl;
    const previousScrollHeight = container.scrollHeight;
    const previousScrollTop = container.scrollTop;
    const followsBottom =
      previousScrollHeight > 0
      && previousScrollHeight - previousScrollTop - container.clientHeight
        <= SCROLL_FOLLOW_THRESHOLD_PX;

    container.empty();

    if (!messages.length) {
      const emptyEl = container.createDiv({
        cls: 'claudian-subagent-transcript-empty',
      });
      emptyEl.setText(t('chat.subagentTranscript.empty'));
      return;
    }

    if (this.renderer) {
      this.renderer(container, messages);
    } else {
      // Minimal fallback so the panel remains informative without a renderer.
      for (const msg of messages) {
        const row = container.createDiv({
          cls: `claudian-message claudian-message-${msg.role} claudian-subagent-transcript-entry`,
        });
        const contentEl = row.createDiv({
          cls: 'claudian-message-content claudian-subagent-transcript-entry-content',
        });
        const textEl = contentEl.createDiv({ cls: 'claudian-subagent-transcript-entry-text' });
        textEl.setText(msg.content);
        for (const toolCall of msg.toolCalls ?? []) {
          const toolEl = contentEl.createDiv({ cls: 'claudian-subagent-transcript-tool' });
          toolEl.setText(`${toolCall.name} (${toolCall.status ?? 'unknown'})`);
        }
      }
    }

    this.restoreScrollPosition(container, {
      previousScrollHeight,
      previousScrollTop,
      followsBottom,
    });
  }

  /** Show a notice when no sidecar transcript is available for the subagent. */
  showUnavailable(): void {
    this.ensureDom();
    if (!this.messagesContainerEl) return;
    this.lastRenderedSignature = null;
    this.messagesContainerEl.empty();
    const unavailableEl = this.messagesContainerEl.createDiv({
      cls: 'claudian-subagent-transcript-unavailable',
    });
    unavailableEl.setText(t('chat.subagentTranscript.unavailable'));
  }

  destroy(): void {
    this.cancelRestore?.();
    this.hostEl.style.removeProperty?.('--claudian-agent-split');
    this.drag = undefined;
    this.grip = undefined;
    this.expandButton = undefined;
    this.dismissHandler = null;
    this.rootEl?.remove();
    this.rootEl = null;
    this.backBarEl = null;
    this.statusTextEl = null;
    this.statusEl = null;
    this.titleEl = null;
    this.messagesContainerEl = null;
    this.renderer = null;
    this.backHandler = null;
    this.previouslyFocusedEl = null;
  }

  private setSplit(percent: number): void {
    this.split = Math.min(80, Math.max(25, Math.round(percent)));
    this.hostEl.style.setProperty?.('--claudian-agent-split', this.split + '%');
    this.grip?.setAttribute('aria-valuenow', String(this.split));
  }

  cancelResize(): boolean {
    if (!this.drag) return false;
    this.setSplit(this.drag.split);
    this.drag = undefined;
    return true;
  }

  private setFullHeight(full: boolean): void {
    this.cancelResize();
    this.rootEl?.toggleClass('is-full-height', full);
    if (this.grip) this.grip.hidden = full;
    const button = this.expandButton;
    if (!button) return;
    button.setAttribute('aria-pressed', String(full));
    button.setAttribute('aria-label', t(full ? 'chat.subagentTranscript.restore' : 'chat.subagentTranscript.expand'));
    setIcon(button, full ? 'minimize-2' : 'maximize-2');
  }

  private buildGrip(root: HTMLElement): void {
    const labelId = 'claudian-agent-resizer-label';
    const labelEl = root.createDiv({ cls: 'claudian-sr-only', text: t('chat.timer.resize') });
    labelEl.setAttribute('id', labelId);
    const grip = this.grip = root.createDiv({ cls: 'claudian-agent-resizer' });
    grip.setAttribute('role', 'separator');
    grip.setAttribute('tabindex', '0');
    grip.setAttribute('aria-labelledby', labelId);
    grip.setAttribute('aria-orientation', 'horizontal');
    grip.setAttribute('aria-valuemin', '25');
    grip.setAttribute('aria-valuemax', '80');
    this.setSplit(this.split);
    grip.addEventListener('pointerdown', event => {
      if (this.drag || event.button !== 0) return;
      event.preventDefault();
      grip.focus({ preventScroll: true });
      grip.setPointerCapture(event.pointerId);
      this.drag = { id: event.pointerId, y: event.clientY, split: this.split };
    });
    grip.addEventListener('pointermove', event => {
      const height = this.hostEl.clientHeight;
      if (this.drag && this.drag.id === event.pointerId && height) {
        this.setSplit(this.drag.split + 100 * (this.drag.y - event.clientY) / height);
      }
    });
    grip.addEventListener('pointerup', event => {
      if (this.drag?.id === event.pointerId) this.drag = undefined;
    });
    grip.addEventListener('pointercancel', () => this.cancelResize());
    grip.addEventListener('lostpointercapture', () => this.cancelResize());
    grip.addEventListener('dblclick', () => this.setSplit(55));
    grip.addEventListener('keydown', event => {
      if (event.isComposing || !['Home', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      this.setSplit(event.key === 'Home' ? 55 : this.split + (event.key === 'ArrowUp' ? 5 : -5));
    });
  }

  private goBack(): void {
    if (!this.cancelResize() && !this.backHandler?.()) this.close();
  }

  private ensureDom(): void {
    if (this.rootEl) return;

    const rootEl = this.hostEl.createDiv({
      cls: 'claudian-subagent-transcript claudian-hidden',
    });
    rootEl.setAttribute('role', 'dialog');
    rootEl.setAttribute('aria-description', t('chat.subagentTranscript.subtitle'));

    this.rootEl = rootEl;
    this.buildGrip(rootEl);
    const header = rootEl.createDiv({ cls: 'claudian-agent-header' });
    const backBar = header.createDiv({ cls: 'claudian-subagent-transcript-backbar' });
    backBar.setAttribute('role', 'button');
    backBar.setAttribute('tabindex', '0');
    backBar.setAttribute('aria-label', t('chat.subagentTranscript.backAriaLabel'));

    const backIcon = backBar.createDiv({ cls: 'claudian-subagent-transcript-back' });
    backIcon.setAttribute('aria-hidden', 'true');
    setIcon(backIcon, 'chevron-left');

    const heading = backBar.createDiv({ cls: 'claudian-subagent-transcript-heading' });
    const titleEl = heading.createDiv({ cls: 'claudian-subagent-transcript-title' });
    const titleId = `claudian-agent-heading-${SubagentTranscriptPanel.nextTitleId++}`;
    titleEl.setAttribute('id', titleId);
    rootEl.setAttribute('aria-labelledby', titleId);
    this.grip?.setAttribute('aria-describedby', titleId);

    const statusWrapEl = backBar.createDiv({ cls: 'claudian-subagent-transcript-status-wrap' });
    const statusEl = statusWrapEl.createDiv({ cls: 'claudian-subagent-transcript-status-icon' });
    statusEl.setAttribute('aria-hidden', 'true');
    const statusTextEl = statusWrapEl.createDiv({ cls: 'claudian-subagent-transcript-status' });

    const expand = this.expandButton = header.createEl('button', {
      cls: 'claudian-agent-expand', attr: { type: 'button', 'data-tooltip-position': 'top' },
    });
    this.setFullHeight(false);
    expand.addEventListener('click', () => this.setFullHeight(!rootEl.hasClass('is-full-height')));
    const dismiss = header.createEl('button', {
      cls: 'claudian-agent-close', attr: { type: 'button', 'aria-label': t('common.close'), 'data-tooltip-position': 'top' },
    });
    setIcon(dismiss, 'x');
    dismiss.addEventListener('click', () => {
      if (this.dismissHandler) this.dismissHandler();
      else this.close();
    });

    backBar.addEventListener('click', (event: Event) => {
      event.stopPropagation();
      this.goBack();
    });
    backBar.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        this.goBack();
      }
    });
    // Escape leaves the transcript view while focus stays inside the panel.
    rootEl.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault();
        this.goBack();
      }
    });

    const messagesContainerEl = rootEl.createDiv({
      cls: 'claudian-messages claudian-subagent-transcript-messages',
    });

    if (this.openChild) {
      messagesContainerEl.addEventListener(OPEN_SUBAGENT_TRANSCRIPT_EVENT, event => {
        event.stopPropagation?.();
        const detail = (event as CustomEvent<OpenSubagentTranscriptDetail>).detail;
        if (this.isOpen() && detail?.taskToolId && detail.agentId) this.openChild?.(detail);
      });
    } else {
      messagesContainerEl.addClass('claudian-no-subagent-transcript');
    }

    this.backBarEl = backBar;
    this.titleEl = titleEl;
    this.statusTextEl = statusTextEl;
    this.statusEl = statusEl;
    this.messagesContainerEl = messagesContainerEl;

    this.updateStatus();
  }

  private updateStatus(): void {
    if (!this.statusTextEl || !this.statusEl) return;
    this.statusEl.parentElement?.removeClass('claudian-hidden');
    this.statusTextEl.setText(t(STATUS_LABEL_KEYS[this.status]));
    this.statusTextEl.removeAttribute('aria-label');
    this.statusEl.empty();
    for (const candidate of ['running', 'completed', 'error', 'orphaned'] as const) {
      this.statusEl.removeClass(`status-${candidate}`);
    }
    this.statusEl.addClass(`status-${this.status}`);
    setIcon(this.statusEl, STATUS_ICONS[this.status]);
  }

  private moveFocusIntoPanel(): void {
    const activeEl = this.hostEl.ownerDocument?.activeElement as HTMLElement | null;
    if (activeEl && activeEl !== this.hostEl.ownerDocument?.body) {
      this.previouslyFocusedEl = activeEl;
    }
    this.backBarEl?.focus?.();
  }

  private restoreFocus(): void {
    const previous = this.previouslyFocusedEl;
    this.previouslyFocusedEl = null;
    if (previous && typeof previous.focus === 'function' && previous.isConnected !== false) {
      previous.focus({ preventScroll: true });
    }
  }

  /**
   * Keeps the panel's viewport stable across refresh re-renders: users pinned
   * to the bottom follow new content, and scrolled-up readers stay on the
   * same messages instead of being yanked to the top or dragged downward by
   * content appended below them.
   */
  private restoreScrollPosition(
    container: HTMLElement,
    snapshot: {
      previousScrollHeight: number;
      previousScrollTop: number;
      followsBottom: boolean;
    },
  ): void {
    const { previousScrollHeight, previousScrollTop, followsBottom } = snapshot;
    if (previousScrollHeight <= 0 || container.scrollHeight <= 0) return;
    if (followsBottom) {
      container.scrollTop = container.scrollHeight;
      return;
    }
    // Transcripts only ever grow at the bottom, so a scrolled-up reader's
    // messages keep their absolute offset; restoring the raw scrollTop keeps
    // them in place. Clamping keeps the value valid if the content shrank.
    container.scrollTop = Math.min(
      Math.max(0, previousScrollTop),
      container.scrollHeight,
    );
  }
}

/**
 * A cheap but stable fingerprint of everything {@link renderMessages} renders.
 * Polls that return byte-identical transcripts skip rebuilding the DOM, which
 * avoids scroll resets, focus loss, and re-running the markdown pipeline.
 */
function buildMessagesSignature(messages: ChatMessage[]): string {
  return messages.map((message) => JSON.stringify({
    id: message.id,
    role: message.role,
    content: message.content,
    contentBlocks: (message.contentBlocks ?? []).map((block) => {
      const summary: Record<string, unknown> = { type: block.type };
      if (block.type === 'tool_use') {
        summary.toolId = block.toolId;
      } else if (block.type === 'subagent') {
        summary.subagentId = block.subagentId;
        summary.mode = block.mode;
      } else if ('content' in block) {
        summary.content = block.content;
      } else if (block.type === 'citations') {
        summary.entryCount = block.citations.entries.length;
      }
      return summary;
    }),
    toolCalls: (message.toolCalls ?? []).map((toolCall: ToolCallInfo) => ({
      id: toolCall.id,
      name: toolCall.name,
      status: toolCall.status,
      result: toolCall.result,
      input: toolCall.input,
    })),
    images: message.images?.length ?? 0,
    isInterrupt: message.isInterrupt ?? false,
  })).join('\n');
}
