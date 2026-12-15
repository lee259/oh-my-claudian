import type { App } from 'obsidian';
import { Component, MarkdownRenderer, Menu, Notice, setIcon } from 'obsidian';

import { renderWithMathSource } from '@/features/chat/rendering/renderedMath';

import type { ChatRewindMode } from '../../../core/execution';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import {
  DEFAULT_CHAT_PROVIDER_ID,
  type ProviderCapabilities,
  type ProviderSubagentLifecycleAdapter,
} from '../../../core/providers/types';
import {
  isWriteEditTool,
  TOOL_APPLY_PATCH,
  TOOL_BASH,
  TOOL_BASH_OUTPUT,
  TOOL_EDIT,
  TOOL_GENERATE_IMAGE,
  TOOL_GLOB,
  TOOL_GREP,
  TOOL_KILL_SHELL,
  TOOL_LS,
  TOOL_READ,
  TOOL_VIEW_IMAGE,
  TOOL_WEB_FETCH,
  TOOL_WEB_SEARCH,
  TOOL_WRITE_STDIN,
} from '../../../core/tools/toolNames';
import { extractToolResultContent } from '../../../core/tools/toolResultContent';
import {
  findTranscriptRun,
  getTranscriptBlockId,
  projectMessageRun,
  projectTranscript,
  type TranscriptRunProjection,
  type TranscriptTurnProjection,
} from '../../../core/transcript/TranscriptProjection';
import type {
  ChatMessage,
  CitationGroup,
  ContentBlock,
  ImageAttachment,
  SubagentInfo,
  ToolCallInfo,
} from '../../../core/types';
import { createTurnStats } from '../../../core/types';
import { getLocale, t } from '../../../i18n/i18n';
import { extractUserDisplayContent } from '../../../utils/context';
import { formatDurationMmSs } from '../../../utils/date';
import type { DiffNote } from '../../../utils/diffNotes';
import { processFileLinks, registerFileLinkHandler } from '../../../utils/fileLink';
import type { FileReference } from '../../../utils/FileReference';
import { replaceImageEmbedsWithHtml } from '../../../utils/imageEmbed';
import { stripLegacyInterruptIndicator } from '../../../utils/interrupt';
import { escapeRawHtmlTags } from '../../../utils/markdownHtml';
import {
  escapeMathDelimitersForStreaming,
  normalizeLatexMathDelimiters,
} from '../../../utils/markdownMath';
import { escapeTableWikilinkPipes } from '../../../utils/markdownSegments';
import { openVaultFile } from '../../../utils/obsidianCompat';
import type { FeatureHost } from '../../FeatureHost';
import { findRewindContext } from '../rewind';
import { bindImagePreview, ImagePreviewModal, tryOpenNativeMarkdownImage } from '../ui/ImagePreviewModal';
import { formatConversationDirectoryTitle } from '../utils/conversationDirectoryTitle';
import {
  type ActivityWorkKind,
  buildActivityTimeline,
  getSupersededInitialThinkingIndexes,
  getToolWorkKind,
} from './ActivityTimeline';
import { renderCitationGroup as renderCitationBlock } from './CitationRenderer';
import { setCollapsibleContentExpanded } from './collapsible';
import { renderCompactBoundary } from './CompactBoundaryRenderer';
import {
  DIAGRAM_FENCE_LANGUAGES,
  DIAGRAM_SOURCE_CLASS,
  prepareDisplayOnlyCodeFences,
  restoreDisplayOnlyCodeFences,
} from './DisplayOnlyCodeFences';
import { MarkdownRenderScope } from './MarkdownRenderScope';
import { renderMermaidDiagram } from './MermaidRenderer';
import { getOrCreateMessageActionRow } from './MessageActionRow';
import { beginPromptScroll, clearPromptScroll, followTranscript, observeReply, setWorkInspection } from './promptScroll';
import { ScrollFollowController } from './ScrollFollowController';
import { resolveSubagentAdapter } from './subagentAdapterResolution';
import {
  type AsyncSubagentState,
  renderStoredAsyncSubagent,
  renderStoredSubagent,
  type SubagentState,
} from './SubagentRenderer';
import { renderStoredThinkingBlock, syncThinkingPhase } from './ThinkingBlockRenderer';
import { renderStoredToolCall } from './ToolCallRenderer';
import {
  createWelcomeElement,
  unmountWelcomeContent,
  type WelcomeHomeOptions,
  type WelcomeProviderSummary,
} from './WelcomeRenderer';
import { renderStoredWriteEdit } from './WriteEditRenderer';

export interface RenderContentOptions {
  deferMath?: boolean;
  /** Keeps diagram fences inert while content is still streaming in. */
  deferDiagrams?: boolean;
  /** Boundary after the independently renderable prose at the start of a live reply. */
  settledParagraphEnd?: number;
}

interface StreamingMarkdown {
  settledSource: string;
  tail: HTMLElement;
}

export type RenderContentFn = (
  el: HTMLElement,
  markdown: string,
  options?: RenderContentOptions
) => Promise<void>;

type RenderedActivityTimelineSegment =
  | { type: 'narration'; elements: HTMLElement[] }
  | {
    type: 'phase';
    id: string;
    active: boolean;
    kind: ActivityWorkKind;
    turnId?: string;
    runId?: string;
    executionId?: string;
    executionTurnId?: string;
    elements: HTMLElement[];
  }
  | { type: 'subagents'; elements: HTMLElement[] };

// A timeline phase can span several kinds of work. Its tool summary must only
// control tool rows, including when legacy history supplies unprojected nodes.
function separateThinking(segment: RenderedActivityTimelineSegment): RenderedActivityTimelineSegment[] {
  if (segment.type !== 'phase' || segment.elements.length < 2) return [segment];
  const groups: typeof segment[] = [];
  let start = 0;
  let thinking = segment.elements[0].hasClass('claudian-thinking-block');
  for (let i = 1; i <= segment.elements.length; i++) {
    const next = segment.elements[i]?.hasClass('claudian-thinking-block');
    if (next === thinking) continue;
    if (start === 0 && i === segment.elements.length) return [segment];
    const first = segment.elements[start];
    groups.push({
      ...segment,
      id: start === 0 ? segment.id : first.dataset.transcriptItemId ?? `${segment.id}:${start}`,
      active: segment.active && i === segment.elements.length,
      kind: thinking ? 'think' : segment.kind,
      elements: segment.elements.slice(start, i),
    });
    start = i;
    thinking = next;
  }
  return groups;
}

type RenderedActivityTimeline = {
  items: RenderedActivityTimelineSegment[][];
  fold?: { start: number; end: number };
};

type TranscriptIdentity = { turnId: string; runId?: string; runIndex?: number };

const INITIAL_RENDER_WINDOW = 40;

const activityIcons: Partial<Record<ActivityWorkKind, string>> = {
  run: 'terminal',
  research: 'file-search',
  edit: 'file-pen-line',
  agent: 'workflow',
};

function findRenderWindowStart(messages: readonly ChatMessage[], targetIndex: number): number {
  for (let index = Math.min(targetIndex, messages.length - 1); index > 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' && !message.isRebuiltContext) return index;
  }
  return 0;
}

function runRendererAction(action: () => Promise<void>): void {
  void action().catch(() => {
    // UI actions already surface expected failures locally.
  });
}

function isFailedToolStatus(status?: string): boolean {
  const normalized = status?.toLowerCase();
  return normalized === 'error'
    || normalized === 'blocked'
    || normalized === 'cancelled'
    || normalized === 'canceled';
}

export class MessageRenderer {
  private static nextCompletedWorkId = 0;
  private static nextUserMessagePreviewId = 0;
  private readonly liveWorkLabels = new WeakMap<HTMLElement, (action: string) => void>();
  private readonly completedWorkStatusTimers = new Map<HTMLElement, {
    timerId: number;
    timerWindow: Window;
  }>();
  private readonly streamingActivitySignatures = new WeakMap<HTMLElement, string>();
  private readonly streamingActivityOrigins = new WeakMap<HTMLElement, {
    parent: HTMLElement;
    nextSibling: HTMLElement | null;
  }>();
  private readonly workFocus = new WeakSet<HTMLElement>();
  private readonly workExpansion = new WeakMap<HTMLElement, boolean>();
  private readonly activityPhaseOverrides = new Map<string, boolean>();
  private readonly activityViewports = new Set<ScrollFollowController>();
  private readonly streamingPhaseViewports = new WeakMap<HTMLElement, ScrollFollowController>();
  private readonly streamingPhaseViews = new WeakMap<HTMLElement, {
    element: HTMLElement;
    refresh(elements: HTMLElement[], msg: ChatMessage, kind: ActivityWorkKind, active: boolean, key?: string): void;
  }>();
  private readonly streamingWorkViewports = new WeakMap<HTMLElement, ScrollFollowController>();
  private readonly transcriptExecutionScopes = new Map<string, { executionId?: string; turnId: string }>();
  private app: App;
  private plugin: FeatureHost;
  private component: Component;
  private readonly fileLinkScope: Component;
  private messagesEl: HTMLElement;
  private rewindCallback?: (messageId: string, mode?: ChatRewindMode) => Promise<void>;
  private getCapabilities: () => ProviderCapabilities;
  private getWelcomeHomeOptions?: () => WelcomeHomeOptions | undefined;
  private forkCallback?: (messageId: string) => Promise<void>;
  private liveMessageEls = new Map<string, HTMLElement>();
  private readonly streamingMarkdown = new WeakMap<HTMLElement, StreamingMarkdown>();
  private readonly contentRenders = new Map<HTMLElement, MarkdownRenderScope>();
  private contentRemovalObserver?: MutationObserver;
  #pendingLayoutScroll: ResizeObserver | null = null;
  private readonly imagePreviewModal: ImagePreviewModal;
  private isDisposed = false;
  private transcriptMessages: ChatMessage[] = [];
  private windowStart = 0;
  /** Set while rendering a read-only surface (e.g. subagent transcripts). */
  private suppressConversationActions = false;

  constructor(
    plugin: FeatureHost,
    component: Component,
    messagesEl: HTMLElement,
    rewindCallback?: (messageId: string, mode?: ChatRewindMode) => Promise<void>,
    forkCallback?: (messageId: string) => Promise<void>,
    getCapabilities?: () => ProviderCapabilities,
    getWelcomeHomeOptions?: () => WelcomeHomeOptions | undefined,
    private readonly branchActions?: {
      navigate(messageId: string, branchMessageId?: string): Promise<void>;
      isBusy(): boolean;
    },
    private readonly shouldAutoFollow?: () => boolean,
    private readonly onSubagentRendered?: (state: SubagentState | AsyncSubagentState) => void,
    private readonly onSaveReply?: (markdown: string) => void,
    private readonly onAddDiffNote?: (note: DiffNote) => void,
  ) {
    this.app = plugin.app;
    this.imagePreviewModal = new ImagePreviewModal(this.app);
    this.plugin = plugin;
    this.component = component;
    this.messagesEl = messagesEl;
    this.rewindCallback = rewindCallback;
    this.forkCallback = forkCallback;
    this.getCapabilities = getCapabilities ?? (() => ({
      providerId: DEFAULT_CHAT_PROVIDER_ID,
      supportsNativeHistory: false,
      supportsPlanMode: false,
      supportsRewind: false,
      supportsFork: false,
      supportsProviderCommands: false,
      supportsImageAttachments: false,
      supportsInstructionMode: false,
      supportsMcpTools: false,
      supportsTurnSteer: false,
      reasoningControl: 'none' as const,
    }));
    this.getWelcomeHomeOptions = getWelcomeHomeOptions;

    // Register delegated click handler for file links
    this.fileLinkScope = new Component();
    this.component.addChild(this.fileLinkScope);
    const fileLinkContainer = this.messagesEl;
    const ownsFileLinks = fileLinkContainer.dataset?.claudianFileLinksBound !== 'true';
    registerFileLinkHandler(this.app, fileLinkContainer, this.fileLinkScope);
    if (ownsFileLinks) this.fileLinkScope.register(() => {
      if (fileLinkContainer.dataset) delete fileLinkContainer.dataset.claudianFileLinksBound;
    });
    this.observeRemovedContent(this.messagesEl.parentElement ?? this.messagesEl);
  }

  /** Sets the messages container element. */
  setMessagesEl(el: HTMLElement): void {
    if (this.messagesEl === el) return;
    clearPromptScroll(this.messagesEl);
    this.#cancelLayoutScroll();
    this.releaseContentRenders();
    for (const viewport of this.activityViewports) viewport.dispose();
    this.activityViewports.clear();
    this.messagesEl = el;
    this.observeRemovedContent(el.parentElement ?? el);
  }

  private observeRemovedContent(container: HTMLElement): void {
    this.contentRemovalObserver?.disconnect();
    const Observer = container.ownerDocument?.defaultView?.MutationObserver;
    if (!Observer) {
      this.contentRemovalObserver = undefined;
      return;
    }

    this.contentRemovalObserver = new Observer(records => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node.nodeType !== 1) continue;
          const removed = node as HTMLElement;
          this.cleanupRemovedElements(removed, container);
        }
      }
    });
    this.contentRemovalObserver.observe(container, { childList: true, subtree: true });
  }

  /** Releases renderer-owned resources (call on tab teardown). */
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    clearPromptScroll(this.messagesEl);
    this.#cancelLayoutScroll();
    this.contentRemovalObserver?.disconnect();
    this.contentRemovalObserver = undefined;
    this.component.removeChild(this.fileLinkScope);
    this.releaseContentRenders();
    for (const viewport of this.activityViewports) viewport.dispose();
    this.activityViewports.clear();
    this.imagePreviewModal.close();
    this.liveMessageEls.clear();
    this.activityPhaseOverrides.clear();
    this.transcriptExecutionScopes.clear();
    this.transcriptMessages = [];
    this.windowStart = 0;
  }

  private getSubagentAdapter(toolName?: string) {
    return resolveSubagentAdapter(this.getCapabilities().providerId, toolName);
  }

  private getWelcomeProviderSummary(): WelcomeProviderSummary {
    const capabilities = this.getCapabilities();
    return {
      displayName: ProviderRegistry.getProviderDisplayName(capabilities.providerId),
      capabilities,
    };
  }

  private shouldExpandFileEditsByDefault(): boolean {
    return this.plugin.settings?.expandFileEditsByDefault === true;
  }

  private getUserMessagePresentation(msg: ChatMessage): { source: string; quote: string; body: string } {
    const source = msg.displayContent ?? extractUserDisplayContent(msg.content) ?? msg.content;
    const lines = source.replace(/\r\n?/g, '\n').split('\n');
    const quoteLines: string[] = [];
    let index = 0;
    while (index < lines.length) {
      const quoteLine = lines[index].match(/^\s{0,3}>\s?(.*)$/);
      if (quoteLine) {
        quoteLines.push(quoteLine[1]);
        index += 1;
        continue;
      }
      if (quoteLines.length > 0 && !lines[index].trim()) {
        let nextContentLine = index;
        while (nextContentLine < lines.length && !lines[nextContentLine].trim()) nextContentLine += 1;
        if (lines[nextContentLine]?.match(/^\s{0,3}>\s?/)) {
          quoteLines.push('');
          index = nextContentLine;
          continue;
        }
      }
      break;
    }
    if (quoteLines.length === 0) return { source, quote: '', body: source };

    while (index < lines.length && !lines[index].trim()) index += 1;
    return {
      source,
      quote: quoteLines.join('\n').trim(),
      body: lines.slice(index).join('\n'),
    };
  }

  private renderUserMessageBody(contentEl: HTMLElement, markdown: string): void {
    if (!markdown) return;

    if (this.messagesEl.classList.contains('claudian-subagent-transcript-messages')) {
      const label = contentEl.createDiv({ cls: 'claudian-subagent-task-label' });
      setIcon(label.createSpan({ attr: { 'aria-hidden': 'true' } }), 'clipboard-list');
      label.createSpan({ text: t('chat.subagentTranscript.task') });
    }

    const previewId = `claudian-user-message-preview-${MessageRenderer.nextUserMessagePreviewId++}`;
    const previewEl = contentEl.createDiv({
      cls: 'claudian-user-message-preview',
      attr: { id: previewId },
    });
    const textEl = previewEl.createDiv({ cls: 'claudian-text-block' });
    const toggle = contentEl.createEl('button', {
      cls: 'claudian-user-message-toggle',
      text: t('chat.rendering.expandUserMessage'),
      attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': previewId },
    });
    toggle.hidden = true;

    let expanded = false;
    const syncOverflow = () => {
      if (expanded) return;
      const overflowing = previewEl.scrollHeight > previewEl.clientHeight;
      toggle.hidden = !overflowing;
      previewEl.classList.toggle('is-clipped', overflowing);
    };
    const setExpanded = (value: boolean) => {
      expanded = value;
      previewEl.classList.toggle('is-expanded', expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.setText(t(expanded ? 'chat.rendering.collapseUserMessage' : 'chat.rendering.expandUserMessage'));
      if (expanded) previewEl.classList.remove('is-clipped');
      else syncOverflow();
    };
    toggle.addEventListener('click', () => {
      setExpanded(!expanded);
      if (!expanded && !toggle.hidden) toggle.scrollIntoView?.({ block: 'nearest' });
    });
    previewEl.addEventListener('focusin', () => {
      // Reveal links and code actions reached by keyboard inside clipped content.
      if (!expanded && !toggle.hidden) setExpanded(true);
    });

    const rendered = this.renderContent(textEl, markdown);
    const scope = this.contentRenders.get(textEl);
    const Observer = textEl.ownerDocument?.defaultView?.ResizeObserver;
    if (scope && Observer) {
      const observer = new Observer(syncOverflow);
      // Text can grow even when the preview is already at its height limit.
      observer.observe(textEl);
      observer.observe(previewEl);
      scope.register(() => observer.disconnect());
    }
    void rendered.then(() => {
      if (scope && !scope.isReleased) syncOverflow();
    });
  }

  private renderQuotedMessageContext(msgEl: HTMLElement, quote: string): void {
    if (!quote) return;
    const quoteEl = msgEl.createDiv({ cls: 'claudian-message-quote-context' });
    void this.renderContent(quoteEl, quote);
  }

  private renderInputContext(msgEl: HTMLElement, msg: ChatMessage): void {
    const context = msg.executionInput?.context;
    if (!context) return;
    const editor = context.editorSelection?.mode === 'selection' && context.editorSelection.selectedText
      ? context.editorSelection : undefined;
    const browser = context.browserSelection?.selectedText ? context.browserSelection : undefined;
    const sourceText = msg.displayContent ?? msg.content;
    const isMentioned = (path: string) => {
      const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`@${escaped}(?=$|[\\s,;:!?)}\\]])`, 'u').test(sourceText);
    };
    const paths = [...new Set([context.currentNote?.path, ...(context.contextFiles ?? [])]
      .filter((path): path is string => !!path && path !== editor?.notePath && !isMentioned(path)))];
    if (!editor && !browser && paths.length === 0) return;
    const container = msgEl.createDiv({ cls: 'claudian-message-input-context' });
    const addPath = (parent: HTMLElement, path: string, line?: number, chip = false) => {
      const label = path.split(/[\\/]/).pop() || path;
      const fullLabel = `${path}${line ? `:${line}` : ''}`;
      const button = parent.createEl('button', {
        cls: `claudian-message-input-context-file${chip ? ' claudian-message-input-context-file--chip' : ''}`,
        attr: { type: 'button', 'aria-label': fullLabel },
      });
      const icon = button.createSpan({ cls: 'claudian-message-input-context-icon', attr: { 'aria-hidden': 'true' } });
      setIcon(icon, 'file-text');
      button.createSpan({ cls: 'claudian-message-input-context-file-name', text: `${label}${line ? `:${line}` : ''}` });
      button.addEventListener('click', () => { void openVaultFile(this.app, { path, ...(line ? { lineStart: line } : {}) }); });
    };
    const addSelection = (parent: HTMLElement, source: string, text: string, path?: string, line?: number) => {
      const card = parent.createDiv({ cls: 'claudian-message-input-context-selection' });
      if (path) addPath(card, path, line);
      else card.createDiv({ cls: 'claudian-message-input-context-source', text: source });
      const details = card.createEl('details', { cls: 'claudian-message-input-context-disclosure' });
      const summary = details.createEl('summary');
      summary.createSpan({ cls: 'claudian-message-input-context-preview', text });
      summary.createSpan({ cls: 'claudian-message-input-context-collapse', text: t('chat.composer.showLess') });
      details.createEl('pre', { cls: 'claudian-message-input-context-text', text });
    };
    const items: Array<(parent: HTMLElement) => void> = [];
    if (editor) {
      items.push(parent => addSelection(parent, editor.notePath, editor.selectedText!, editor.notePath, editor.startLine));
    }
    if (browser) items.push(parent => addSelection(parent, browser.title || browser.url || browser.source, browser.selectedText));
    paths.forEach(path => items.push(parent => addPath(parent, path, undefined, true)));
    items.slice(0, 3).forEach(render => render(container));
    if (items.length > 3) {
      const count = items.length - 3;
      const overflow = container.createEl('details', { cls: 'claudian-message-input-context-more' });
      const summary = overflow.createEl('summary', {
        text: t('chat.composer.more', { count }), attr: { 'aria-label': t('chat.composer.showMore', { count }) },
      });
      overflow.addEventListener('toggle', () => {
        summary.setText(overflow.open ? t('chat.composer.showLess') : t('chat.composer.more', { count }));
        summary.setAttribute('aria-label', overflow.open ? t('chat.composer.showLess') : t('chat.composer.showMore', { count }));
      });
      const extra = overflow.createDiv({ cls: 'claudian-message-input-context-extra' });
      items.slice(3).forEach(render => render(extra));
    }
  }

  private applyTocTitle(msgEl: HTMLElement, text: string): void {
    const tocTitle = formatConversationDirectoryTitle(text);
    if (tocTitle) {
      msgEl.setAttribute('data-toc-title', tocTitle);
    } else {
      msgEl.removeAttribute('data-toc-title');
    }
  }

  private applyUserTocTitle(msgEl: HTMLElement, msg: ChatMessage, text: string): void {
    this.applyTocTitle(msgEl, text || msg.images?.map((image) => image.name).join(', ') || '');
  }

  // ============================================
  // Streaming Message Rendering
  // ============================================

  /**
   * Adds a new message to the chat during streaming.
   * Returns the message element for content updates.
   */
  addMessage(msg: ChatMessage): HTMLElement {
    this.trackTranscriptMessage(msg);
    if (this.getCapabilities().forkMode === 'full-session') {
      this.messagesEl.querySelectorAll('.claudian-message-fork-btn').forEach(button => button.remove());
    }
    const userPresentation = msg.role === 'user' ? this.getUserMessagePresentation(msg) : undefined;

    // Skip empty bubbles while retaining image-only and quote-only messages.
    if (msg.role === 'user') {
      if (!userPresentation?.body.trim() && !userPresentation?.quote && !msg.images?.length) {
        this.#cancelLayoutScroll();
        beginPromptScroll(this.messagesEl, null, () => this.canAutoFollow(), this.plugin.settings.followReplyToEnd === true);
        if (this.canAutoFollow()) this.scrollToBottom();
        const lastChild = this.messagesEl.lastElementChild as HTMLElement;
        return lastChild ?? this.messagesEl;
      }
    }

    const msgEl = this.messagesEl.createDiv({
      cls: `claudian-message claudian-message-${msg.role}`,
      attr: {
        'data-message-id': msg.id,
        'data-role': msg.role,
        ...(msg.role === 'user' ? { 'data-message-timestamp': String(msg.timestamp) } : {}),
      },
    });

    this.setTranscriptIdentity(msgEl, { turnId: msg.id, ...(msg.role === 'assistant' ? { runId: msg.id } : {}) });

    if (msg.role === 'user' && msg.images?.length) this.renderMessageImages(msgEl, msg.images);
    if (msg.role === 'user') this.renderInputContext(msgEl, msg);
    if (userPresentation?.quote) this.renderQuotedMessageContext(msgEl, userPresentation.quote);

    const contentEl = msgEl.createDiv({ cls: 'claudian-message-content', attr: { dir: 'auto' } });

    if (msg.role === 'user') {
      const textToShow = userPresentation?.body ?? '';
      if (textToShow) {
        this.renderUserMessageBody(contentEl, textToShow);
        this.addUserCopyButton(msgEl, userPresentation?.source ?? textToShow);
      }
      this.applyUserTocTitle(msgEl, msg, textToShow || userPresentation?.quote || '');
      if (this.rewindCallback || this.forkCallback || this.branchActions) {
        this.liveMessageEls.set(msg.id, msgEl);
      }
    }
    if (msg.role === 'user') this.addBranchButtons(msgEl, msg, true);

    if (msg.role === 'user') {
      this.renderMessageTimestamp(msgEl, msg.timestamp);
      this.#cancelLayoutScroll();
      beginPromptScroll(this.messagesEl, msgEl, () => this.canAutoFollow(), this.plugin.settings.followReplyToEnd === true);
    } else if (!msg.isAutomaticResponse) {
      observeReply(this.messagesEl, msgEl);
    }
    if (this.canAutoFollow()) followTranscript(this.messagesEl);
    return msgEl;
  }

  updateLiveUserMessage(msg: ChatMessage): void {
    if (msg.role !== 'user') {
      return;
    }
    this.trackTranscriptMessage(msg);

    const msgEl = this.liveMessageEls.get(msg.id)
      ?? this.messagesEl.querySelector<HTMLElement>(`[data-message-id="${msg.id}"]`);
    if (!msgEl) {
      return;
    }

    const contentEl = msgEl.querySelector<HTMLElement>('.claudian-message-content');
    if (!contentEl) {
      return;
    }

    this.releaseContentRenders(contentEl);
    contentEl.empty();

    const presentation = this.getUserMessagePresentation(msg);
    msgEl.querySelector('.claudian-message-quote-context')?.remove();
    if (presentation.quote) this.renderQuotedMessageContext(msgEl, presentation.quote);
    const textToShow = presentation.body;
    this.renderUserMessageBody(contentEl, textToShow);
    this.applyUserTocTitle(msgEl, msg, textToShow || presentation.quote);

    const toolbar = msgEl.querySelector<HTMLElement>('.claudian-message-action-row');
    if (toolbar) {
      toolbar.querySelectorAll('.claudian-user-msg-copy-btn').forEach((el) => el.remove());
    }

    if (textToShow) {
      this.addUserCopyButton(msgEl, presentation.source);
    }
  }

  renderFinalMessageTimestamp(msgEl: HTMLElement | null, msg: ChatMessage): void {
    if (!msgEl || !this.shouldRenderMessageTimestamp(msg)) return;
    msgEl.dataset.messageTimestamp = String(msg.timestamp);
    this.renderMessageTimestamp(msgEl, msg.timestamp);
  }

  removeMessage(messageId: string): void {
    const msgEl = this.liveMessageEls.get(messageId)
      ?? this.messagesEl.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
    if (!msgEl) {
      return;
    }

    clearPromptScroll(this.messagesEl, msgEl);
    this.releaseContentRenders(msgEl);
    msgEl.remove();
    this.transcriptMessages = this.transcriptMessages.filter(message => message.id !== messageId);
    this.liveMessageEls.delete(messageId);
    this.transcriptExecutionScopes.delete(messageId);
    const phasePrefix = `${messageId}:`;
    for (const key of this.activityPhaseOverrides.keys()) {
      if (key.startsWith(phasePrefix)) this.activityPhaseOverrides.delete(key);
    }
  }

  // ============================================
  // Stored Message Rendering (Batch/Replay)
  // ============================================

  /**
   * Renders all messages for conversation load/switch.
   * @param messages Array of messages to render
   * @param getGreeting Function to get greeting text
   * @returns The newly created welcome element
   */
  renderMessages(
    messages: ChatMessage[],
    getGreeting: () => string,
    options?: { windowed?: boolean; scrollToBottom?: boolean },
  ): HTMLElement {
    clearPromptScroll(this.messagesEl);
    this.#cancelLayoutScroll();
    unmountWelcomeContent(this.messagesEl);
    this.releaseContentRenders();
    this.messagesEl.empty();
    this.liveMessageEls.clear();
    this.transcriptMessages = messages;

    // Recreate welcome element after clearing
    const newWelcomeEl = createWelcomeElement(
      this.messagesEl,
      getGreeting(),
      this.getWelcomeProviderSummary(),
      this.getWelcomeHomeOptions?.(),
    );

    this.windowStart = this.getRenderWindowStart(messages, options?.windowed !== false);
    this.renderMessageWindow(messages, this.windowStart);

    if (options?.scrollToBottom !== false) this.#scrollToBottomOnceLaidOut();
    return newWelcomeEl;
  }

  /** Renders the hidden prefix of a windowed transcript and keeps the reading position. */
  revealAllMessages(): HTMLElement | null {
    if (this.windowStart === 0 || this.transcriptMessages.length === 0) {
      return this.messagesEl.querySelector<HTMLElement>('.claudian-message');
    }

    const mainMessagesEl = this.messagesEl;
    const previousHeight = mainMessagesEl.scrollHeight;
    const previousTop = mainMessagesEl.scrollTop;
    const earlierMessages = mainMessagesEl.createDiv();
    earlierMessages.remove();
    const moreButton = mainMessagesEl.querySelector<HTMLElement>('.claudian-render-window-more');
    this.messagesEl = earlierMessages;
    try {
      this.renderMessageWindow(this.transcriptMessages, 0, this.windowStart);
    } finally {
      this.messagesEl = mainMessagesEl;
    }
    while (earlierMessages.firstChild) {
      mainMessagesEl.insertBefore(earlierMessages.firstChild, moreButton);
    }
    moreButton?.remove();
    this.windowStart = 0;
    mainMessagesEl.scrollTop = Math.max(
      0,
      mainMessagesEl.scrollHeight - previousHeight + previousTop,
    );
    return mainMessagesEl.querySelector<HTMLElement>('.claudian-message');
  }

  /** Finds a stored message, revealing the transcript window when the target is older. */
  revealMessage(messageId: string): HTMLElement | null {
    const selector = `[data-message-id="${messageId}"]`;
    const existing = this.messagesEl.querySelector<HTMLElement>(selector);
    if (existing) return existing;
    if (this.windowStart === 0) return null;
    this.revealAllMessages();
    return this.messagesEl.querySelector<HTMLElement>(selector);
  }

  private getRenderWindowStart(messages: readonly ChatMessage[], windowed: boolean): number {
    if (!windowed || messages.length <= INITIAL_RENDER_WINDOW) return 0;
    return findRenderWindowStart(messages, messages.length - INITIAL_RENDER_WINDOW);
  }

  private trackTranscriptMessage(msg: ChatMessage): void {
    const index = this.transcriptMessages.findIndex(message => message.id === msg.id);
    if (index < 0) {
      this.transcriptMessages = [...this.transcriptMessages, msg];
      return;
    }
    const next = [...this.transcriptMessages];
    next[index] = msg;
    this.transcriptMessages = next;
  }

  private renderMessageWindow(messages: ChatMessage[], start: number, end = messages.length): void {
    if (start > 0) {
      const moreButton = this.messagesEl.createEl('button', {
        cls: 'claudian-render-window-more',
        text: t('chat.rendering.showEarlier', { count: start }),
        attr: { type: 'button' },
      });
      moreButton.addEventListener('click', () => {
        this.revealAllMessages();
      });
    }

    const renderedMessages = messages.slice(start, end);
    const transcriptIdentities = this.getTranscriptIdentities(renderedMessages);
    for (let index = start; index < end; index += 1) {
      this.renderStoredMessage(messages[index], messages, index, {
        collapseCompletedWork: false,
        deferCompletedWork: true,
        transcriptIdentity: transcriptIdentities.get(messages[index].id),
      });
    }
    const turnElements = this.groupRenderedTranscriptTurns(renderedMessages, false);
    for (const turn of projectTranscript(renderedMessages)) {
      const turnEl = turnElements.get(turn.id);
      if (turnEl) this.finalizeRenderedTranscriptTurn(turn, turnEl);
    }
  }

  /**
   * Renders stored messages into a read-only surface with the main
   * conversation's message pipeline, without affecting live stream state.
   * Conversation-scoped user actions (rewind/fork) are suppressed by default:
   * those ids only exist in the source conversation, never in the read-only
   * surface, so invoking them would target the wrong conversation.
   */
  renderMessagesInto(
    containerEl: HTMLElement,
    messages: ChatMessage[],
    options?: {
      suppressConversationActions?: boolean;
      /** Keep transcript steps visible instead of wrapping every turn in a completed disclosure. */
      collapseCompletedWork?: boolean;
    },
  ): void {
    const mainMessagesEl = this.messagesEl;
    const previousSuppress = this.suppressConversationActions;
    this.releaseContentRendersOutside(mainMessagesEl);
    this.messagesEl = containerEl;
    this.suppressConversationActions = options?.suppressConversationActions ?? true;
    try {
      containerEl.empty();
      const transcriptIdentities = this.getTranscriptIdentities(messages);
      for (let index = 0; index < messages.length; index++) {
        this.renderStoredMessage(messages[index], messages, index, {
          collapseCompletedWork: false,
          deferCompletedWork: options?.collapseCompletedWork !== false,
          transcriptIdentity: transcriptIdentities.get(messages[index].id),
        });
      }
      if (options?.collapseCompletedWork !== false) {
        const turnElements = this.groupRenderedTranscriptTurns(messages, false);
        for (const turn of projectTranscript(messages)) {
          const turnEl = turnElements.get(turn.id);
          if (turnEl) this.finalizeRenderedTranscriptTurn(turn, turnEl);
        }
      } else {
        this.groupRenderedTranscriptTurns(messages, false);
      }
    } finally {
      this.messagesEl = mainMessagesEl;
      this.suppressConversationActions = previousSuppress;
    }
  }

  renderStoredMessage(
    msg: ChatMessage,
    allMessages?: ChatMessage[],
    index?: number,
    options?: {
      collapseCompletedWork?: boolean;
      deferCompletedWork?: boolean;
      transcriptIdentity?: TranscriptIdentity;
    },
  ): void {
    if (
      this.getCapabilities().forkMode === 'full-session'
      && allMessages?.at(-1)?.id === msg.id
    ) {
      this.messagesEl.querySelectorAll('.claudian-message-fork-btn').forEach(button => button.remove());
    }
    // Bare interrupt marker: user-role interrupts (Claude bracket markers) always render
    // as a standalone indicator. Assistant-role interrupts (Codex partial responses)
    // only use the bare marker when there's no content to preserve.
    if (msg.isInterrupt && (msg.role === 'user' || !this.hasVisibleContent(msg))) {
      this.renderInterruptMessage();
      return;
    }

    // Skip rebuilt context messages (history sent to SDK on session reset)
    // These are internal context for the AI, not actual user messages to display
    if (msg.isRebuiltContext) {
      return;
    }

    const userPresentation = msg.role === 'user' ? this.getUserMessagePresentation(msg) : undefined;

    // Skip empty bubbles while retaining image-only and quote-only messages.
    if (msg.role === 'user') {
      if (!userPresentation?.body.trim() && !userPresentation?.quote && !msg.images?.length) {
        return;
      }
    }
    if (msg.role === 'assistant' && !this.hasVisibleContent(msg)) {
      return;
    }

    const shouldRenderTimestamp = this.shouldRenderMessageTimestamp(msg);
    const msgEl = this.messagesEl.createDiv({
      cls: `claudian-message claudian-message-${msg.role}`,
      attr: {
        'data-message-id': msg.id,
        'data-role': msg.role,
        ...(shouldRenderTimestamp ? { 'data-message-timestamp': String(msg.timestamp) } : {}),
      },
    });

    const transcriptIdentity = options?.transcriptIdentity
      ?? this.getTranscriptIdentities(allMessages ?? [msg]).get(msg.id);
    this.setTranscriptIdentity(msgEl, transcriptIdentity);

    if (msg.role === 'user' && msg.images?.length) this.renderMessageImages(msgEl, msg.images);
    if (msg.role === 'user') this.renderInputContext(msgEl, msg);
    if (userPresentation?.quote) this.renderQuotedMessageContext(msgEl, userPresentation.quote);

    const contentEl = msgEl.createDiv({ cls: 'claudian-message-content', attr: { dir: 'auto' } });

    if (msg.role === 'user') {
      const textToShow = userPresentation?.body ?? '';
      if (textToShow) {
        this.renderUserMessageBody(contentEl, textToShow);
        this.addUserCopyButton(msgEl, userPresentation?.source ?? textToShow);
      }
      this.applyUserTocTitle(msgEl, msg, textToShow || userPresentation?.quote || '');
      this.addBranchButtons(msgEl, msg, false, allMessages, index);
      if (msg.userMessageId && !this.suppressConversationActions) {
        if (this.rewindCallback && this.isRewindEligible(allMessages, index)) {
          this.addRewindButton(msgEl, msg.id);
        }
      }
    } else if (msg.role === 'assistant') {
      const hadLegacyInterruptIndicator = this.renderAssistantContent(
        msg,
        contentEl,
        transcriptIdentity?.runIndex === undefined || transcriptIdentity.runIndex === 0,
      );
      if (msg.isInterrupt || hadLegacyInterruptIndicator) {
        this.appendInterruptIndicator(contentEl);
      }
    }

    if (shouldRenderTimestamp) {
      this.renderMessageTimestamp(msgEl, msg.timestamp);
    }
    if (msg.role === 'assistant' && (options?.deferCompletedWork || options?.collapseCompletedWork !== false)) {
      const isLatestReply = this.getCapabilities().forkMode !== 'full-session'
        || allMessages?.at(-1)?.id === msg.id;
      if (options?.deferCompletedWork && !msg.isInterrupt) {
        // Stored runs can expose their actions before their turn-level fold is built.
        this.syncAssistantMessageActions(msg, msgEl, contentEl, isLatestReply);
      } else {
        this.finalizeCompletedWork(msg, isLatestReply);
      }
    } else if (msg.role === 'assistant') {
      this.groupLooseThinking(contentEl, msg);
    }
  }

  private getTranscriptIdentities(messages: readonly ChatMessage[]): Map<string, TranscriptIdentity> {
    const identities = new Map<string, TranscriptIdentity>();
    for (const turn of projectTranscript(messages)) {
      if (turn.userMessageId) identities.set(turn.userMessageId, { turnId: turn.id });
      turn.runs.forEach((run, runIndex) => {
        identities.set(run.messageId, { turnId: turn.id, runId: run.id, runIndex });
      });
    }
    return identities;
  }

  /** Groups stored message rows by their canonical user turn after rendering. */
  private groupRenderedTranscriptTurns(
    messages: readonly ChatMessage[],
    mergeWork = true,
  ): Map<string, HTMLElement> {
    const turns = projectTranscript(messages);
    const renderedMessages = new Map(
      Array.from(this.messagesEl.querySelectorAll<HTMLElement>('.claudian-message'))
        .map((element) => [element.dataset.messageId, element] as const),
    );
    const turnElements = new Map<string, HTMLElement>();
    for (const element of Array.from(this.messagesEl.querySelectorAll<HTMLElement>('.claudian-transcript-turn'))) {
      const id = element.dataset.transcriptTurnId;
      if (id && !turnElements.has(id)) turnElements.set(id, element);
    }
    for (const turn of turns) {
      const messageIds = [
        ...(turn.userMessageId ? [turn.userMessageId] : []),
        ...turn.runs.map((run) => run.messageId),
      ];
      const messageElements = messageIds
        .map((id) => renderedMessages.get(id))
        .filter((element): element is HTMLElement => !!element);
      if (messageElements.length === 0 || (messageElements.length < 2 && turn.runs.length === 0)) continue;

      const first = messageElements[0];
      const existingTurn = turnElements.get(turn.id);
      let turnEl = existingTurn;
      if (!turnEl) {
        const parent = first.parentElement;
        if (!parent || messageElements.some((element) => element.parentElement !== parent)) continue;
        turnEl = parent.createDiv({ cls: 'claudian-transcript-turn' });
        turnEl.setAttribute('data-transcript-turn-id', turn.id);
        parent.insertBefore(turnEl, first);
        turnElements.set(turn.id, turnEl);
      }
      for (const messageEl of messageElements) {
        if (messageEl.parentElement !== turnEl) turnEl.appendChild(messageEl);
      }

      if (!mergeWork) continue;
      const workGroups = turn.runs.flatMap((run) => {
        const messageEl = messageElements.find((element) => element.dataset.messageId === run.messageId);
        const contentEl = messageEl?.querySelector<HTMLElement>('.claudian-message-content');
        return Array.from(contentEl?.querySelectorAll<HTMLElement>('.claudian-completed-work') ?? [])
          .filter((workEl) => workEl.parentElement === contentEl);
      });
      this.mergeTurnWorkGroups(turnEl, workGroups, turn.runs.map((run) => run.message));
    }
    return turnElements;
  }

  /** Builds one completed work fold from the ordered blocks of an entire turn. */
  finalizeTranscriptTurn(
    turn: TranscriptTurnProjection,
    allowForkMessageId?: string,
  ): void {
    if (turn.runs.length === 0 || turn.blocks.length === 0) return;
    const turnEl = Array.from(this.messagesEl.querySelectorAll<HTMLElement>('.claudian-transcript-turn'))
      .find((element) => element.dataset.transcriptTurnId === turn.id);
    if (!turnEl) return;
    this.finalizeRenderedTranscriptTurn(turn, turnEl, allowForkMessageId);
  }

  private finalizeRenderedTranscriptTurn(
    turn: TranscriptTurnProjection,
    turnEl: HTMLElement,
    allowForkMessageId?: string,
  ): void {
    if (turn.runs.length === 0 || turn.blocks.length === 0) return;
    const messagesById = new Map(
      Array.from(turnEl.querySelectorAll<HTMLElement>('.claudian-message'))
        .map((element) => [element.dataset.messageId, element] as const),
    );
    const assistantElements = turn.runs
      .map((run) => messagesById.get(run.messageId))
      .filter((element): element is HTMLElement => !!element);
    const firstAssistant = assistantElements[0];
    if (!firstAssistant) return;
    for (const run of turn.runs) {
      const messageEl = messagesById.get(run.messageId);
      const contentEl = messageEl?.querySelector<HTMLElement>('.claudian-message-content');
      if (!messageEl || !contentEl) continue;
      const statuses = Array.from(contentEl.querySelectorAll<HTMLElement>('.claudian-completed-work-status'));
      for (const status of statuses) this.stopCompletedWorkStatusTimer(status);
      this.unwrapStreamingActivity(contentEl);
      this.unwrapCompletedWork(contentEl, contentEl.querySelectorAll<HTMLElement>('.claudian-completed-work'));
      this.removeSupersededInitialThinking(contentEl, run.blocks.map((block) => block.block), run === turn.runs[0]);
      contentEl.querySelectorAll('.claudian-response-footer').forEach((footer) => footer.remove());
      this.removeCompletedWorkStatuses(statuses);
      if (allowForkMessageId !== undefined) {
        this.syncAssistantMessageActions(
          run.message,
          messageEl,
          contentEl,
          run.messageId === allowForkMessageId,
        );
      }
      this.transcriptExecutionScopes.delete(run.messageId);
    }
    const children = assistantElements.flatMap((messageEl) => {
      const contentEl = messageEl.querySelector<HTMLElement>('.claudian-message-content');
      return Array.from(contentEl?.children ?? []) as HTMLElement[];
    });
    const runs = turn.runs;
    const firstMessage = runs[0].message;
    const lastMessage = runs.at(-1)?.message ?? firstMessage;
    const durations = runs
      .filter((run) => run.message.durationSeconds !== undefined && run.message.durationSeconds > 0)
      .map((run) => ({
        start: run.message.timestamp,
        end: run.message.timestamp + (run.message.durationSeconds ?? 0) * 1_000,
      }));
    const durationSeconds = durations.length > 0
      ? (Math.max(...durations.map((duration) => duration.end))
        - Math.min(...durations.map((duration) => duration.start))) / 1_000
      : runs.reduce((sum, run) => sum + (run.message.durationSeconds ?? 0), 0) || undefined;
    const turnMessage: ChatMessage = {
      ...lastMessage,
      id: turn.id,
      role: 'assistant',
      content: runs.map((run) => run.message.content).filter(Boolean).join('\n\n'),
      timestamp: firstMessage.timestamp,
      durationSeconds,
      modelName: lastMessage.modelName ?? firstMessage.modelName,
      toolCalls: runs.flatMap((run) => run.message.toolCalls ?? []),
      contentBlocks: turn.blocks.map((projectedBlock) => projectedBlock.block),
    };
    const timeline = this.getRenderedActivityTimeline(turn, children, turnMessage, false, true);
    if (!timeline.fold) {
      const legacyWork = children.filter((element) => (
        (element.hasClass('claudian-tool-call')
          || element.hasClass('claudian-write-edit-block')
          || element.hasClass('claudian-subagent-list')
          || element.hasClass('claudian-thinking-block'))
        && !this.isPendingInteraction(element, turnMessage)
        && !this.isRunningTool(element, turnMessage)
      ));
      if (!turnMessage.content.trim()) {
        for (const message of assistantElements) {
          const content = message.querySelector<HTMLElement>('.claudian-message-content');
          if (content) this.groupLooseThinking(content, turnMessage);
        }
        return;
      }
      if (legacyWork.length === 0) return;
      const fallbackTimeline: RenderedActivityTimelineSegment[] = [{
        type: 'phase',
        id: 'legacy-turn-work',
        active: false,
        kind: 'other',
        elements: legacyWork,
      }];
      const completedWork = this.createCompletedWork(
        turnEl,
        legacyWork,
        durationSeconds,
        this.getCompletedWorkSummary(legacyWork, turnMessage),
        fallbackTimeline,
        turnMessage,
        firstAssistant,
      );
      completedWork?.setAttribute('data-transcript-turn-id', turn.id);
      this.removeEmptyTranscriptAssistantMessages(assistantElements);
      return;
    }
    const foldedTimeline = timeline.items
      .slice(timeline.fold.start, timeline.fold.end + 1)
      .flat()
      .filter((segment) => segment.type !== 'subagents');
    const elements = foldedTimeline.flatMap((segment) => segment.elements);
    if (elements.length === 0) return;
    const completedWork = this.createCompletedWork(
      turnEl,
      elements,
      durationSeconds,
      this.getCompletedWorkSummary(elements, turnMessage),
      foldedTimeline,
      turnMessage,
      firstAssistant,
    );
    completedWork?.setAttribute('data-transcript-turn-id', turn.id);
    this.removeEmptyTranscriptAssistantMessages(assistantElements);
  }

  private removeEmptyTranscriptAssistantMessages(
    messageElements: readonly HTMLElement[],
  ): void {
    for (const messageEl of messageElements) {
      const contentEl = messageEl.querySelector<HTMLElement>('.claudian-message-content');
      const hostsCompletedWork = messageEl.hasClass('claudian-completed-work');
      if (!hostsCompletedWork && (!contentEl || contentEl.children.length === 0)) messageEl.remove();
    }
  }

  private mergeTurnWorkGroups(
    turnEl: HTMLElement,
    workGroups: HTMLElement[],
    messages: readonly Readonly<ChatMessage>[],
  ): void {
    const primary = workGroups[0];
    if (!primary || workGroups.length < 2) return;
    const primaryHistory = primary.querySelector<HTMLElement>('.claudian-completed-work-history');
    if (!primaryHistory) return;

    let earliestStart: number | undefined;
    let latestEnd: number | undefined;
    let hasErrors = false;
    for (let index = 0; index < workGroups.length; index += 1) {
      const workEl = workGroups[index];
      const owner = Array.from(turnEl.querySelectorAll<HTMLElement>('.claudian-message'))
        .find((messageEl) => messageEl.contains(workEl));
      const runMessage = messages.find((message) => message.id === owner?.dataset.messageId);
      const duration = Number(workEl.dataset.turnDurationSeconds ?? runMessage?.durationSeconds);
      const timestamp = Number(workEl.dataset.turnStartedAt ?? runMessage?.timestamp);
      if (Number.isFinite(duration) && duration > 0 && Number.isFinite(timestamp)) {
        const startedAt = timestamp;
        const endedAt = startedAt + duration * 1_000;
        earliestStart = Math.min(earliestStart ?? startedAt, startedAt);
        latestEnd = Math.max(latestEnd ?? endedAt, endedAt);
      }
      hasErrors ||= workEl.hasClass('has-errors');
      if (workEl === primary) continue;
      const history = workEl.querySelector<HTMLElement>('.claudian-completed-work-history');
      if (history) {
        for (const child of Array.from(history.children)) primaryHistory.appendChild(child);
      }
      workEl.remove();
    }

    const modelName = workGroups.find((workEl) => workEl.dataset.modelName)?.dataset.modelName
      ?? messages.find((message) => message.modelName)?.modelName;
    const durationSeconds = earliestStart !== undefined && latestEnd !== undefined
      ? (latestEnd - earliestStart) / 1_000
      : undefined;
    const label = primary.querySelector<HTMLElement>('.claudian-completed-work-label');
    if (label) this.setWorkDuration(label, durationSeconds, modelName);
    const header = primary.querySelector<HTMLElement>('.claudian-completed-work-header');
    if (header) {
      const count = workGroups.reduce((total, group) => total
        + Number(group.querySelector<HTMLElement>('.claudian-work-count')?.dataset.count ?? 0), 0);
      this.updateWorkCount(header, count);
    }
    if (hasErrors) {
      primary.addClass('has-errors');
      if (header && !header.querySelector('.claudian-completed-work-error')) {
        const errorIcon = header.createSpan({ cls: 'claudian-completed-work-error' });
        errorIcon.setAttribute('aria-hidden', 'true');
        setIcon(errorIcon, 'alert-triangle');
      }
    }
    primary.setAttribute('data-transcript-turn-id', turnEl.dataset.transcriptTurnId ?? '');
  }

  private setTranscriptIdentity(
    messageEl: HTMLElement,
    identity?: TranscriptIdentity,
  ): void {
    if (!identity) return;
    messageEl.setAttribute('data-transcript-turn-id', identity.turnId);
    if (identity.runId) messageEl.setAttribute('data-transcript-run-id', identity.runId);
    if (identity.runIndex !== undefined) {
      messageEl.setAttribute('data-transcript-run-index', String(identity.runIndex));
    }
  }

  /** Settles one assistant run; the caller can defer its fold until the turn ends. */
  finalizeCompletedWork(msg: ChatMessage, allowFork = true, collapseWork = true): void {
    if (msg.role !== 'assistant') return;

    const msgEl = this.messagesEl.querySelector<HTMLElement>(`[data-message-id="${msg.id}"]`);
    const contentEl = msgEl?.querySelector<HTMLElement>('.claudian-message-content');
    if (!msgEl || !contentEl) return;
    if (!collapseWork && !msg.isInterrupt) {
      // A provider assistant-run boundary is not the end of the user turn.
      // Keep the live rail mounted and defer message actions until the turn settles.
      this.transcriptExecutionScopes.delete(msg.id);
      return;
    }
    const activeStatuses = Array.from(contentEl.querySelectorAll<HTMLElement>('.claudian-completed-work-status'));
    for (const status of activeStatuses) this.stopCompletedWorkStatusTimer(status);
    this.unwrapStreamingActivity(contentEl);
    const suppressInitialThinking = Number(msgEl.dataset.transcriptRunIndex ?? 0) === 0;
    this.removeSupersededInitialThinking(contentEl, msg.contentBlocks, suppressInitialThinking);
    contentEl.querySelector<HTMLElement>('.claudian-response-footer')?.remove();
    contentEl.querySelectorAll('.claudian-response-footer').forEach((footer) => footer.remove());
    const existingWork = contentEl.querySelectorAll<HTMLElement>('.claudian-completed-work');
    if (msg.isInterrupt) {
      this.groupLooseThinking(contentEl, msg);
      this.removeCompletedWorkStatuses(activeStatuses);
      this.transcriptExecutionScopes.delete(msg.id);
      return;
    }
    if (existingWork.length > 0) {
      this.unwrapCompletedWork(contentEl, existingWork);
    }

    const turnId = msgEl.dataset.transcriptTurnId ?? msg.id;
    const transcriptRun = projectMessageRun(msg, turnId, {
      executionScope: this.transcriptExecutionScopes.get(msg.id),
    });

    const children = Array.from(contentEl.children) as HTMLElement[];
    const workEls = this.findCompletedWorkElements(children, msg);
    const notification = msg.isAutomaticResponse
      ? contentEl.querySelector<HTMLElement>('.claudian-task-notification')
      : null;
    const notificationHistory = notification?.querySelector<HTMLElement>('.claudian-work-history');
    if (notificationHistory && workEls.length > 0) {
      for (const workEl of workEls) notificationHistory.appendChild(workEl);
      if (this.getCompletedWorkSummary(workEls, msg).errorCount > 0) {
        setCollapsibleContentExpanded(notificationHistory, true, hidden => {
          notificationHistory.hidden = hidden;
        });
        notification?.querySelector('button')?.setAttribute('aria-expanded', 'true');
      }
      this.syncAssistantMessageActions(msg, msgEl, contentEl, allowFork);
      this.transcriptExecutionScopes.delete(msg.id);
      return;
    }
    const requestedNotifications = msg.isAutomaticResponse ? [] : children.filter(child =>
      child.hasClass('claudian-task-notification'));
    const completedWorkEls = [...workEls, ...requestedNotifications]
      .sort((left, right) => children.indexOf(left) - children.indexOf(right));
    if (completedWorkEls.length > 0) {
      const hasOrderedTranscript = !!msg.contentBlocks?.length;
      const renderedTimeline: RenderedActivityTimeline = hasOrderedTranscript
        ? this.getRenderedActivityTimeline(
          transcriptRun,
          children,
          msg,
          false,
          suppressInitialThinking,
        )
        : { items: [] };
      const timeline = renderedTimeline.fold
        ? renderedTimeline.items
          .slice(renderedTimeline.fold.start, renderedTimeline.fold.end + 1)
          .flat()
        : [];
      const foldedTimeline = timeline.filter((segment) => segment.type !== 'subagents');
      const timelineElements = foldedTimeline.flatMap((segment) => segment.elements);
      if (timelineElements.length > 0) {
        const completedWork = this.createCompletedWork(
          contentEl,
          timelineElements,
          msg.durationSeconds,
          this.getCompletedWorkSummary(completedWorkEls, msg),
          foldedTimeline,
          msg,
          undefined,
          activeStatuses[0],
        );
        completedWork?.setAttribute('data-transcript-turn-id', transcriptRun.turnId);
        completedWork?.setAttribute('data-transcript-run-id', transcriptRun.id);
        if (transcriptRun.executionId) {
          completedWork?.setAttribute('data-transcript-execution-id', transcriptRun.executionId);
        }
        if (transcriptRun.executionTurnId) {
          completedWork?.setAttribute('data-transcript-execution-turn-id', transcriptRun.executionTurnId);
        }
      } else if (completedWorkEls.length > 0 && msg.content.trim().length > 0) {
        // Preserve completed tools in the summary when transcript ordering
        // cannot produce a fold, while leaving all response text outside it.
        const fallbackTimeline: RenderedActivityTimelineSegment[] = [{
          type: 'phase',
          id: hasOrderedTranscript ? 'unfolded-work' : 'legacy-work',
          active: false,
          kind: 'other',
          elements: completedWorkEls,
        }];
        this.createCompletedWork(
          contentEl,
          completedWorkEls,
          msg.durationSeconds,
          this.getCompletedWorkSummary(completedWorkEls, msg),
          fallbackTimeline,
          msg,
          children.find((child) => child.hasClass('claudian-text-block')) ?? completedWorkEls[0],
          activeStatuses[0],
        );
      }
    }
    const transcriptTurn = msgEl.closest<HTMLElement>('.claudian-transcript-turn');
    if (transcriptTurn && 'querySelectorAll' in transcriptTurn) {
      const turnWorkGroups = Array.from(
        transcriptTurn.querySelectorAll<HTMLElement>('.claudian-completed-work'),
      ).filter((workEl) => workEl.parentElement?.hasClass('claudian-message-content'));
      this.mergeTurnWorkGroups(transcriptTurn, turnWorkGroups, [msg]);
    }
    if (activeStatuses[0]?.hasClass('claudian-completed-work-status')) {
      this.removeCompletedWorkStatuses([activeStatuses[0]]);
    }
    this.removeCompletedWorkStatuses(activeStatuses.slice(1));
    if (!msg.content.trim()) this.groupLooseThinking(contentEl, msg);
    this.syncAssistantMessageActions(msg, msgEl, contentEl, allowFork);
    this.transcriptExecutionScopes.delete(msg.id);
  }

  /**
   * Completed assistant messages expose one stable action row. This avoids
   * repeating a copy affordance for every rendered text block in a long turn.
   */
  private syncAssistantMessageActions(
    msg: ChatMessage,
    msgEl: HTMLElement,
    contentEl: HTMLElement,
    allowFork = true,
  ): void {
    const copyContent = this.getAssistantCopyContent(msg);
    const noteContent = this.onSaveReply && !msg.isInterrupt && !this.suppressConversationActions
      ? this.getAssistantNoteContent(msg) : '';
    const turnStats = msg.role === 'assistant' && !msg.isInterrupt
      && this.getCapabilities().supportsResponseThroughput
      ? createTurnStats(msg.turnStats?.outputTokens, msg.turnStats?.durationMs)
      : undefined;
    const canFork = !!this.forkCallback
      && !this.suppressConversationActions
      && (!!msg.assistantMessageId || this.getCapabilities().forkMode === 'full-session')
      && !msg.isInterrupt
      && allowFork
      && this.getCapabilities().supportsFork;
    if (!copyContent && !canFork && !turnStats) return;

    contentEl.querySelectorAll('.claudian-text-copy-btn').forEach((button) => button.remove());
    const toolbar = this.getOrCreateActionsToolbar(msgEl);
    toolbar.querySelector('.claudian-text-copy-btn')?.remove();
    if (copyContent) this.addTextCopyButton(toolbar, copyContent);

    if (
      canFork
      && !toolbar.querySelector('.claudian-message-fork-btn')
    ) {
      this.addForkButton(msgEl, msg.id);
    }

    toolbar.querySelector('.claudian-save-note-btn')?.remove();
    if (noteContent) {
      const label = t('chat.saveNote.selectionLabel');
      const saveButton = toolbar.createEl('button', {
        cls: 'claudian-save-note-btn',
        attr: { type: 'button', 'aria-label': label, 'data-tooltip-position': 'top' },
      });
      setIcon(saveButton, 'file-plus');
      saveButton.addEventListener('click', (event) => {
        event.stopPropagation();
        this.onSaveReply?.(noteContent);
      });
    }

    toolbar.querySelector('.claudian-response-throughput')?.remove();
    if (turnStats) {
      const rate = (turnStats.outputTokens / (turnStats.durationMs / 1000)).toFixed(1);
      toolbar.createSpan({
        cls: 'claudian-response-throughput',
        text: `${rate} tok/s`,
        attr: {
          'aria-label': `${turnStats.outputTokens.toLocaleString()} tokens · ${formatTurnDuration(turnStats.durationMs)}`,
        },
      });
    }

    const copyButton = toolbar.querySelector('.claudian-text-copy-btn');
    const forkButton = toolbar.querySelector('.claudian-message-fork-btn');
    const saveButton = toolbar.querySelector('.claudian-save-note-btn');
    const throughput = toolbar.querySelector('.claudian-response-throughput');
    const timestamp = toolbar.querySelector('.claudian-message-timestamp');
    for (const action of [copyButton, forkButton, saveButton, throughput, timestamp]) {
      if (action) toolbar.appendChild(action);
    }
  }

  /** Only trailing answer text belongs in a note; earlier text narrates work. */
  private getAssistantNoteContent(msg: ChatMessage): string {
    if (!msg.contentBlocks?.length) return stripLegacyInterruptIndicator(msg.content).content.trim();
    const answer: string[] = [];
    for (const block of msg.contentBlocks) {
      if (block.type === 'text') {
        const text = stripLegacyInterruptIndicator(block.content).content.trim();
        if (text) answer.push(text);
      } else if (block.type !== 'citations') {
        answer.length = 0;
      }
    }
    return answer.join('\n\n');
  }

  private getAssistantCopyContent(msg: ChatMessage): string {
    const textBlocks = msg.contentBlocks
      ?.filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map((block) => stripLegacyInterruptIndicator(block.content).content.trim())
      .filter(Boolean);
    if (textBlocks?.length) return textBlocks.join('\n\n');
    return stripLegacyInterruptIndicator(msg.content).content.trim();
  }

  /**
   * Shows the elapsed work time without changing the streaming content's
   * hierarchy. The row anchors the turn from the start so streamed narration
   * never appears above it and then jumps into the work fold on the next sync.
   * The completed disclosure is created only once the turn ends.
   */
  startCompletedWork(
    contentEl: HTMLElement,
    responseStartTime?: number | null,
  ): void {
    if (
      contentEl.querySelector('.claudian-completed-work-status')
      || contentEl.querySelector('.claudian-completed-work')
    ) return;
    const anchor = contentEl.firstElementChild ?? contentEl.firstChild;
    if (!anchor) return;

    const statusEl = contentEl.createDiv({ cls: 'claudian-completed-work-status' });
    contentEl.insertBefore(statusEl, anchor);
    const labelEl = statusEl.createSpan({ cls: 'claudian-completed-work-label' });
    let currentAction = '';
    const updateLabel = () => {
      if (statusEl.isConnected === false) {
        this.stopCompletedWorkStatusTimer(statusEl);
        return;
      }
      const seconds = responseStartTime === null || responseStartTime === undefined
        ? 0
        : Math.max(0, Math.floor((performance.now() - responseStartTime) / 1_000));
      const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      labelEl.setText(`${currentAction || t('chat.completedWork.working')} · ${time}`);
    };
    this.liveWorkLabels.set(statusEl, action => {
      if (action === currentAction) return;
      currentAction = action;
      updateLabel();
    });
    updateLabel();
    if (responseStartTime === null || responseStartTime === undefined) return;
    const timerWindow = contentEl.ownerDocument.defaultView;
    if (!timerWindow) return;
    this.completedWorkStatusTimers.set(statusEl, {
      timerId: timerWindow.setInterval(updateLabel, 1_000),
      timerWindow,
    });
  }

  /** Associates an active message with its coordinator-owned execution scope. */
  setTranscriptExecutionScope(
    messageId: string,
    scope: { executionId?: string; turnId: string },
  ): void {
    this.transcriptExecutionScopes.set(messageId, scope);
    const messageEl = this.messagesEl.querySelector<HTMLElement>(`[data-message-id="${messageId}"]`);
    if (scope.executionId) messageEl?.setAttribute('data-transcript-execution-id', scope.executionId);
    messageEl?.setAttribute('data-transcript-execution-turn-id', scope.turnId);
  }

  /** Updates the transcript projection from committed and in-flight blocks. */
  syncStreamingActivity(
    msg: ChatMessage,
    contentEl: HTMLElement | null,
    liveBlock?: Extract<ContentBlock, { type: 'text' | 'thinking' }>,
    messages: readonly ChatMessage[] = [msg],
  ): void {
    if (!contentEl) return;
    const projectionMessages = messages.some((message) => message.id === msg.id)
      ? messages
      : [...messages, msg];
    const turns = projectTranscript(projectionMessages, {
      activeMessageId: msg.id,
      liveBlock: liveBlock?.content.trim() ? liveBlock : undefined,
      executionScope: this.transcriptExecutionScopes.get(msg.id),
    });
    const transcriptRun = findTranscriptRun(turns, msg.id);
    if (!transcriptRun) return;
    const transcriptTurn = turns.find((turn) => turn.runs.some((run) => run.messageId === msg.id));
    const runIndex = transcriptTurn?.runs.findIndex((run) => run.messageId === msg.id) ?? 0;
    const suppressInitialThinking = runIndex === 0;
    const contentBlocks = transcriptRun.blocks.map((item) => item.block);
    if (contentBlocks.length === 0) return;
    const messageEl = contentEl.parentElement;
    if (messageEl) {
      messageEl.setAttribute('data-transcript-turn-id', transcriptRun.turnId);
      messageEl.setAttribute('data-transcript-run-id', transcriptRun.id);
      messageEl.setAttribute('data-transcript-run-index', String(runIndex));
    }
    const statusEl = contentEl.querySelector<HTMLElement>('.claudian-completed-work-status');
    statusEl?.setAttribute('data-transcript-turn-id', transcriptRun.turnId);
    statusEl?.setAttribute('data-transcript-run-id', transcriptRun.id);
    if (transcriptRun.executionId) {
      statusEl?.setAttribute('data-transcript-execution-id', transcriptRun.executionId);
    }
    if (transcriptRun.executionTurnId) {
      statusEl?.setAttribute('data-transcript-execution-turn-id', transcriptRun.executionTurnId);
    }
    const transcriptRuns = transcriptTurn?.runs ?? [transcriptRun];
    const runContentElements = transcriptRuns.map((run) => {
      const runMessageEl = Array.from(
        this.messagesEl.querySelectorAll<HTMLElement>('.claudian-message'),
      ).find((element) => element.dataset.messageId === run.messageId);
      return runMessageEl?.querySelector<HTMLElement>('.claudian-message-content')
        ?? (run.messageId === msg.id ? contentEl : undefined);
    }).filter((element): element is HTMLElement => !!element);
    const turnMessage: ChatMessage = transcriptTurn && transcriptTurn.runs.length > 1
      ? {
        ...transcriptTurn.runs.at(-1)!.message,
        id: transcriptTurn.id,
        role: 'assistant',
        content: transcriptTurn.runs.map((run) => run.message.content).filter(Boolean).join('\n\n'),
        timestamp: transcriptTurn.runs[0].message.timestamp,
        toolCalls: transcriptTurn.runs.flatMap((run) => run.message.toolCalls ?? []),
        contentBlocks: transcriptTurn.blocks.map((block) => block.block),
      }
      : msg;
    const turnId = transcriptTurn?.id ?? transcriptRun.turnId;
    const getSignature = () => [
      turnMessage.contentBlocks?.map((block) => {
        if (block.type === 'tool_use') return `tool:${block.toolId}`;
        if (block.type === 'subagent') return `agent:${block.subagentId}`;
        if (block.type === 'text' || block.type === 'thinking') {
          // Token growth does not change the timeline. Replacing disclosures
          // here can detach a pressed header before its click is delivered.
          return `${block.type}:${block.content.trim().length > 0}:${block.type === 'text' && block.content.trim() === '.'}`;
        }
        return block.type;
      }).join('|'),
      runContentElements.flatMap(element => this.getStreamingActivityChildren(element))
        .map((child) => `${child.className.replace(/\bexpanded\b/g, '').trim()}:${child.dataset.toolId ?? ''}`).join('|'),
      (turnMessage.toolCalls ?? []).map((toolCall) => `${toolCall.id}:${toolCall.status}:${toolCall.questionStatus ?? ''}`).join('|'),
    ].join('::');
    const signatureKey = `${turnId}:${msg.id}`;
    const signature = getSignature();
    if (this.streamingActivitySignatures.get(contentEl) === `${signatureKey}::${signature}`) {
      for (const runContentEl of runContentElements) {
        this.restoreStreamingPhaseViewports(runContentEl);
        for (const fold of runContentEl.querySelectorAll<HTMLElement>('.claudian-streaming-work-fold')) {
          this.restoreStreamingWorkViewport(fold);
        }
      }
      return;
    }
    for (const [index, runContentEl] of runContentElements.entries()) {
      this.unwrapStreamingActivity(runContentEl, true);
      const run = transcriptTurn?.runs[index] ?? transcriptRun;
      this.removeSupersededInitialThinking(
        runContentEl,
        run.blocks.map((block) => block.block),
        index === 0,
      );
    }
    const normalizedChildren = runContentElements.flatMap(element => this.getStreamingActivityChildren(element))
      .filter(element => {
        const origin = this.streamingActivityOrigins.get(element);
        if (!origin || runContentElements.includes(origin.parent)) return true;
        this.restoreStreamingActivityElement(element, origin.parent, null);
        return false;
      });
    for (const element of normalizedChildren) this.rememberStreamingActivityOrigin(element);
    const timeline = this.getRenderedActivityTimeline(
      transcriptTurn && transcriptTurn.runs.length > 1 ? transcriptTurn : transcriptRun,
      normalizedChildren,
      turnMessage,
      true,
      transcriptTurn ? transcriptTurn.runs.length === 1 && suppressInitialThinking : suppressInitialThinking,
    );
    // Sources can gain later siblings after their first insertion. Refresh the
    // restoration chain from transcript order so finalization never appends an
    // early narration after the answer just because its old nextSibling was null.
    const blockOrder = new Map((transcriptTurn ?? transcriptRun).blocks.map((block, index) => [block.id, index]));
    const originGroups = new Map<HTMLElement, HTMLElement[]>();
    for (const element of normalizedChildren.filter(element => this.messagesEl.contains(element)
      && blockOrder.has(element.dataset.transcriptItemId ?? ''))) {
      const origin = this.streamingActivityOrigins.get(element)!;
      const group = originGroups.get(origin.parent) ?? [];
      group.push(element);
      originGroups.set(origin.parent, group);
    }
    for (const elements of originGroups.values()) {
      elements.sort((left, right) => blockOrder.get(left.dataset.transcriptItemId ?? '')! - blockOrder.get(right.dataset.transcriptItemId ?? '')!);
      elements.forEach((element, index) => {
        this.streamingActivityOrigins.get(element)!.nextSibling = elements[index + 1] ?? null;
      });
    }
    const retainedStatus = runContentElements
      .map(element => element.querySelector<HTMLElement>('.claudian-streaming-work-fold'))
      .find((element): element is HTMLElement => !!element);
    const liveStatus = retainedStatus ?? statusEl;
    if (liveStatus) {
      this.liveWorkLabels.get(liveStatus)?.(this.currentWorkAction(turnMessage, liveBlock?.type === 'thinking'));
    }
    const retainedElements = this.renderStreamingTimeline(turnMessage, contentEl, timeline, retainedStatus);
    for (const element of normalizedChildren) {
      if (retainedElements.has(element) || !this.messagesEl.contains(element)) continue;
      const origin = this.streamingActivityOrigins.get(element);
      if (origin && element.parentElement !== origin.parent) {
        this.restoreStreamingActivityElement(element, origin.parent, null);
      }
    }
    if (retainedStatus) {
      for (const runContentEl of runContentElements) {
        for (const status of runContentEl.querySelectorAll<HTMLElement>('.claudian-completed-work-status')) {
          if (status !== retainedStatus) this.removeCompletedWorkStatuses([status]);
        }
      }
    }
    for (const runContentEl of runContentElements) {
      for (const phase of runContentEl.querySelectorAll<HTMLElement>('.claudian-streaming-activity-phase')) {
        if (!phase.querySelector('.claudian-activity-phase-details')?.children.length) phase.remove();
      }
      for (const history of runContentEl.querySelectorAll<HTMLElement>('.claudian-streaming-work-history')) {
        if (history.children.length > 0) continue;
        const fold = history.parentElement!;
        const header = fold.querySelector('.claudian-streaming-work-header');
        const label = header?.querySelector('.claudian-completed-work-label');
        if (label) fold.insertBefore(label, header);
        header?.remove();
        history.remove();
        fold.removeClass('claudian-streaming-work-fold');
      }
    }
    this.groupRenderedTranscriptTurns(projectionMessages, false);
    // Record the normalized structure, including the nodes now inside the
    // live work history, rather than invalidating it with our own wrappers.
    this.streamingActivitySignatures.set(contentEl, `${signatureKey}::${getSignature()}`);
  }

  private getStreamingActivityChildren(container: HTMLElement): HTMLElement[] {
    return Array.from(container.children).flatMap(child => {
      const element = child as HTMLElement;
      if (element.hasClass('claudian-streaming-work-fold')) {
        const history = element.querySelector<HTMLElement>('.claudian-streaming-work-history');
        return history ? this.getStreamingActivityChildren(history) : [];
      }
      if (element.hasClass('claudian-streaming-activity-phase')) {
        const details = element.querySelector<HTMLElement>('.claudian-activity-phase-details');
        return details ? this.getStreamingActivityChildren(details) : [];
      }
      return element.hasClass('claudian-completed-work-status') ? [] : [element];
    });
  }

  private removeSupersededInitialThinking(
    contentEl: HTMLElement,
    blocks: ContentBlock[] | undefined,
    suppressInitialThinking = true,
  ): void {
    if (!blocks?.length || !suppressInitialThinking) return;
    const hiddenIndexes = getSupersededInitialThinkingIndexes(blocks);
    if (hiddenIndexes.size === 0) return;

    const hiddenContentIndexes = new Set(
      Array.from(hiddenIndexes).filter((index) => {
        const block = blocks[index];
        return block?.type === 'thinking' && !!block.content.trim();
      }).map(String),
    );
    if (hiddenContentIndexes.size === 0) return;
    const thinkingElements = Array.from(
      contentEl.querySelectorAll<HTMLElement>('.claudian-thinking-block'),
    );
    const taggedElements = thinkingElements.filter((element) =>
      element.dataset.contentBlockIndex !== undefined,
    );
    if (taggedElements.length > 0) {
      for (const element of taggedElements) {
        if (hiddenContentIndexes.has(element.dataset.contentBlockIndex ?? '')) element.remove();
      }
      return;
    }
    for (const element of thinkingElements.slice(0, hiddenContentIndexes.size)) element.remove();
  }

  private unwrapStreamingActivity(contentEl: HTMLElement, preserveViews = false): void {
    const phases = Array.from(
      contentEl.querySelectorAll<HTMLElement>('.claudian-streaming-activity-phase'),
    );
    for (const phase of phases) {
      const details = phase.querySelector<HTMLElement>('.claudian-activity-phase-details');
      const parent = phase.parentElement ?? contentEl;
      if (details) {
        const first = details.firstElementChild as HTMLElement | null;
        const viewport = first ? this.streamingPhaseViewports.get(first) : undefined;
        viewport?.capture();
        viewport?.dispose();
        if (preserveViews) continue;
        if (first) this.streamingPhaseViews.delete(first);
        let reference: HTMLElement = phase;
        for (const child of Array.from(details.children).reverse()) {
          this.restoreStreamingActivityElement(child as HTMLElement, parent, reference);
          if (child.parentElement === parent) reference = child as HTMLElement;
        }
      }
      phase.remove();
    }

    const folds = Array.from(
      contentEl.querySelectorAll<HTMLElement>('.claudian-streaming-work-fold'),
    );
    for (const fold of folds) {
      const history = fold.querySelector<HTMLElement>('.claudian-streaming-work-history');
      const header = fold.querySelector<HTMLElement>('.claudian-streaming-work-header');
      const label = header?.querySelector<HTMLElement>('.claudian-completed-work-label');
      if (history) {
        this.captureStreamingWorkViewport(fold, history);
        this.streamingWorkViewports.get(fold)?.dispose();
        if (preserveViews) continue;
        const first = history.firstElementChild as HTMLElement | null;
        const override = this.workExpansion.get(fold);
        if (first && override !== undefined) this.workExpansion.set(first, override);
        // Single-run settlement retains the fold, whole-turn settlement retains its children.
        if (header && header.ownerDocument.activeElement === header) {
          this.workFocus.add(fold);
          if (first) this.workFocus.add(first);
        }
        const parent = fold.parentElement ?? contentEl;
        let reference: HTMLElement = fold;
        for (const child of Array.from(history.children).reverse()) {
          this.restoreStreamingActivityElement(child as HTMLElement, parent, reference);
          if (child.parentElement === parent) reference = child as HTMLElement;
        }
        history.remove();
      }
      if (label && header) fold.insertBefore(label, header);
      header?.remove();
      fold.removeClass('claudian-streaming-work-fold');
      fold.removeAttribute('aria-controls');
      fold.querySelector<HTMLElement>('.claudian-completed-work-indicator')?.remove();
    }
  }

  private createActivityViewport(element: HTMLElement, previous?: ScrollFollowController): ScrollFollowController {
    if (previous) {
      previous.dispose();
      this.activityViewports.delete(previous);
    }
    const viewport = new ScrollFollowController(element, previous, () => this.plugin.settings.enableAutoScroll ?? true);
    this.activityViewports.add(viewport);
    return viewport;
  }

  private restoreStreamingPhaseViewports(contentEl: HTMLElement): void {
    for (const details of contentEl.querySelectorAll<HTMLElement>('.claudian-streaming-activity-phase .claudian-activity-phase-details')) {
      const first = details.firstElementChild as HTMLElement | null;
      if (first && !details.hidden) {
        this.streamingPhaseViewports.get(first)?.restore(this.plugin.settings.enableAutoScroll ?? true);
      }
    }
  }

  private captureStreamingWorkViewport(fold: HTMLElement, history: HTMLElement): void {
    const viewport = this.streamingWorkViewports.get(fold);
    if (!viewport || viewport.element !== history || history.hidden) return;
    viewport.capture();
  }

  private restoreStreamingWorkViewport(fold: HTMLElement): void {
    const viewport = this.streamingWorkViewports.get(fold);
    if (!viewport || viewport.element.hidden) return;
    viewport.restore(this.plugin.settings.enableAutoScroll ?? true);
  }

  private renderStreamingTimeline(
    msg: ChatMessage,
    contentEl: HTMLElement,
    timeline: RenderedActivityTimeline,
    retainedStatus?: HTMLElement,
  ): Set<HTMLElement> {
    const retainedElements = new Set<HTMLElement>();
    const statusEl = retainedStatus ?? contentEl.querySelector<HTMLElement>('.claudian-completed-work-status');
    const fold = statusEl ? timeline.fold : undefined;
    statusEl?.querySelector('.claudian-completed-work-error')?.remove();
    const summary = this.getCompletedWorkSummary(timeline.items.flat().flatMap((segment) => segment.elements), msg);
    const foldedItems = fold
      ? timeline.items.slice(fold.start, fold.end + 1)
      : [];
    const foldedSegments = foldedItems.flat().filter((segment) => segment.type !== 'subagents');
    const foldedElements = foldedSegments.flatMap((segment) => segment.elements);
    let historyEl: HTMLElement | undefined;

    if (fold && foldedElements.length > 0 && statusEl) {
      statusEl.addClass('claudian-streaming-work-fold');
      let headerEl = statusEl.querySelector<HTMLElement>('.claudian-streaming-work-header');
      historyEl = statusEl.querySelector<HTMLElement>('.claudian-streaming-work-history') ?? undefined;
      if (!headerEl || !historyEl) {
        headerEl = statusEl.createEl('button', {
          cls: 'claudian-streaming-work-header', attr: { type: 'button' },
        });
        const label = statusEl.querySelector<HTMLElement>('.claudian-completed-work-label');
        if (label) headerEl.appendChild(label);
        historyEl = statusEl.createDiv({ cls: 'claudian-streaming-work-history' });
        this.bindWorkDisclosure(headerEl, historyEl, statusEl);
      }
      this.renderWorkErrorIndicator(headerEl, 'claudian-completed-work-error', summary.errorCount);
      this.updateWorkCount(headerEl, summary.actionCount);
      const previousViewport = this.streamingWorkViewports.get(statusEl);
      this.streamingWorkViewports.set(statusEl, this.createActivityViewport(historyEl, previousViewport));
      const historyChildren: HTMLElement[] = [];
      for (let itemIndex = fold.start; itemIndex <= fold.end; itemIndex += 1) {
        for (const segment of timeline.items[itemIndex]) {
          if (segment.type === 'subagents') continue;
          if (segment.type === 'narration') {
            for (const element of segment.elements) {
              this.rememberStreamingActivityOrigin(element);
              element.addClass('claudian-activity-narration');
              retainedElements.add(element);
              historyChildren.push(element);
              if (element.parentElement !== historyEl) this.moveActivityElement(historyEl, element);
            }
          } else {
            const phase = this.createActivityPhase(
              historyEl,
              segment.elements,
              msg,
              segment.kind,
              true,
              segment.active,
              `${msg.id}:${segment.id}`,
              segment.turnId,
              segment.runId,
              segment.executionId,
              segment.executionTurnId,
            );
            for (const element of segment.elements) retainedElements.add(element);
            if (phase) historyChildren.push(phase);
          }
        }
      }
      let reference = historyEl.firstElementChild;
      for (const child of historyChildren) {
        if (child === reference) reference = reference.nextElementSibling;
        else this.moveActivityElement(historyEl, child, reference);
      }
    } else if (statusEl) {
      this.renderWorkErrorIndicator(statusEl, 'claudian-completed-work-error', summary.errorCount);
    }

    timeline.items.forEach((item, itemIndex) => {
      if (fold && itemIndex >= fold.start && itemIndex <= fold.end) return;
      for (const segment of item) {
        if (segment.type !== 'phase') continue;
        this.createActivityPhase(
          contentEl,
          segment.elements,
          msg,
          segment.kind,
          true,
          segment.active,
          `${msg.id}:${segment.id}`,
          segment.turnId,
          segment.runId,
          segment.executionId,
          segment.executionTurnId,
        );
        for (const element of segment.elements) retainedElements.add(element);
      }
    });
    this.restoreStreamingPhaseViewports(statusEl?.parentElement ?? contentEl);
    if (statusEl?.parentElement !== contentEl) this.restoreStreamingPhaseViewports(contentEl);
    if (statusEl) this.restoreStreamingWorkViewport(statusEl);
    return retainedElements;
  }

  private renderWorkErrorIndicator(headerEl: HTMLElement, className: string, errorCount: number): void {
    if (errorCount === 0) return;
    const description = t(errorCount === 1 ? 'chat.completedWork.errorOne' : 'chat.completedWork.errors', {
      count: errorCount,
    }).replace(/^\s*·\s*/, '');
    const errorEl = headerEl.createSpan({
      cls: className,
      attr: { role: 'img', 'aria-label': description, 'data-tooltip-position': 'top' },
    });
    setIcon(errorEl, 'alert-triangle');
    headerEl.insertBefore(errorEl, headerEl.firstChild);
  }

  private currentWorkAction(msg: ChatMessage, thinking: boolean): string {
    const tools = msg.toolCalls ?? [];
    for (let i = tools.length - 1; i >= 0; i--) {
      const tool = tools[i];
      if (tool.status !== 'running' || tool.input?.run_in_background === true) continue;
      if (tool.questionStatus === 'pending') return t('chat.zen.actionRequired');
      if (tool.name === TOOL_READ) return t('chat.completedWork.reading');
      switch (getToolWorkKind(tool.name)) {
        case 'run': return t('chat.completedWork.running');
        case 'edit': return t('chat.completedWork.editing');
        case 'research': return t('chat.completedWork.searching');
        case 'agent': return t('chat.completedWork.delegating');
      }
    }
    return thinking ? t('chat.rendering.thinkingSummary') : '';
  }

  private setWorkDuration(label: HTMLElement, durationSeconds?: number, modelName?: string): void {
    const duration = this.getCompletedWorkLabel(durationSeconds);
    label.setText(duration);
    if (modelName) {
      label.setAttribute('aria-label', `${modelName} · ${duration}`);
      label.setAttribute('data-tooltip-position', 'top');
    }
  }

  private updateWorkCount(header: HTMLElement, count: number): void {
    const existing = header.querySelector<HTMLElement>('.claudian-work-count');
    if (!count) {
      existing?.remove();
      return;
    }
    const label = existing ?? header.createSpan({ cls: 'claudian-work-count' });
    if (label.dataset.count === String(count)) return;
    label.dataset.count = String(count);
    label.setText(t(count === 1 ? 'chat.completedWork.actionOne' : 'chat.completedWork.actions', { count }));
    if (!existing) header.insertBefore(label, header.querySelector('.claudian-completed-work-indicator'));
  }

  private bindWorkDisclosure(header: HTMLElement, history: HTMLElement, owner: HTMLElement): void {
    const id = `claudian-work-${MessageRenderer.nextCompletedWorkId++}`;
    history.setAttribute('id', id);
    header.setAttribute('aria-controls', id);
    const indicator = header.createSpan({ cls: 'claudian-completed-work-indicator', attr: { 'aria-hidden': 'true' } });
    const update = (expanded: boolean) => {
      header.setAttribute('aria-expanded', String(expanded));
      setIcon(indicator, expanded ? 'chevron-down' : 'chevron-right');
    };
    // Opening by default is not an inspection request. Only a deliberate choice
    // survives settlement, and automatic scrolling remains enabled until then.
    const live = header.hasClass('claudian-streaming-work-header');
    history.hidden = !(this.workExpansion.get(owner) ?? live);
    if (live) {
      history.addEventListener('click', event => {
        const target = event.target as Element | null;
        if (!target?.closest?.('[aria-expanded="false"]')) return;
        this.workExpansion.set(owner, true);
        setWorkInspection(this.messagesEl, header, true);
      }, true);
    }
    update(!history.hidden);
    if (this.workFocus.delete(owner)) header.focus({ preventScroll: true });
    header.addEventListener('click', () => {
      const expanded = header.getAttribute('aria-expanded') !== 'true';
      if (live) {
        setWorkInspection(this.messagesEl, header, expanded);
      }
      this.workExpansion.set(owner, expanded);
      update(expanded);
      setCollapsibleContentExpanded(history, expanded, hidden => { history.hidden = hidden; });
      if (expanded) this.restoreStreamingPhaseViewports(history);
    });
  }

  private createCompletedWork(
    contentEl: HTMLElement,
    workEls: HTMLElement[],
    durationSeconds?: number,
    summary = { actionCount: 0, errorCount: 0 },
    timeline?: RenderedActivityTimelineSegment[],
    msg?: ChatMessage,
    insertBeforeEl?: HTMLElement,
    statusEl?: HTMLElement,
  ): HTMLElement | null {
    if (!workEls.length) return null;

    const workEl = statusEl ?? contentEl.createDiv();
    workEl.removeClass('claudian-completed-work-status');
    workEl.removeAttribute('aria-live');
    workEl.empty();
    workEl.addClass('claudian-completed-work');
    if (durationSeconds !== undefined) workEl.dataset.turnDurationSeconds = String(durationSeconds);
    if (msg?.timestamp !== undefined) workEl.dataset.turnStartedAt = String(msg.timestamp);
    if (msg?.modelName) workEl.dataset.modelName = msg.modelName;
    if (summary.errorCount > 0) workEl.addClass('has-errors');
    if (!statusEl) contentEl.insertBefore(workEl, insertBeforeEl ?? workEls[0]);
    const headerEl = workEl.createEl('button', {
      cls: 'claudian-completed-work-header', attr: { type: 'button' },
    });
    this.renderWorkErrorIndicator(headerEl, 'claudian-completed-work-error', summary.errorCount);
    const label = headerEl.createSpan({ cls: 'claudian-completed-work-label' });
    this.setWorkDuration(label, durationSeconds, msg?.modelName);
    const historyEl = workEl.createDiv({ cls: 'claudian-completed-work-history' });
    this.bindWorkDisclosure(headerEl, historyEl, statusEl ?? workEls[0]);
    this.updateWorkCount(headerEl, summary.actionCount);
    if (timeline) {
      for (const segment of timeline.flatMap(separateThinking)) {
        if (segment.type === 'narration') {
          for (const element of segment.elements) {
            element.addClass('claudian-activity-narration');
            historyEl.appendChild(element);
          }
          continue;
        }
        if (segment.type === 'subagents') {
          for (const element of segment.elements) historyEl.appendChild(element);
          continue;
        }
        if (msg) {
          this.createActivityPhase(
            historyEl,
            segment.elements,
            msg,
            segment.kind,
            false,
            false,
            `${msg.id}:${segment.id}`,
            segment.turnId,
            segment.runId,
            segment.executionId,
            segment.executionTurnId,
          );
        }
      }
    } else {
      for (const child of workEls) historyEl.appendChild(child);
    }
    return workEl;
  }

  /** Unanswered turns and flat transcript previews do not have a work fold. */
  private groupLooseThinking(parent: HTMLElement, msg: ChatMessage): void {
    const children = Array.from(parent.children) as HTMLElement[];
    for (let i = 0; i < children.length;) {
      if (!children[i].hasClass('claudian-thinking-block')) {
        i++;
        continue;
      }
      const start = i++;
      while (children[i]?.hasClass('claudian-thinking-block')) i++;
      this.createActivityPhase(parent, children.slice(start, i), msg, 'think');
    }
  }

  private createActivityPhase(
    parentEl: HTMLElement,
    elements: HTMLElement[],
    msg: ChatMessage,
    kind: ActivityWorkKind,
    streaming = false,
    initiallyExpanded = false,
    stateKey?: string,
    turnId?: string,
    runId?: string,
    executionId?: string,
    executionTurnId?: string,
  ): HTMLElement | undefined {
    if (elements.length === 0) return undefined;
    const hasThinking = elements.some((element) => element.hasClass('claudian-thinking-block'));
    if (elements.length === 1 && !hasThinking) {
      if (streaming) this.rememberStreamingActivityOrigin(elements[0]);
      if (elements[0].parentElement !== parentEl) this.moveActivityElement(parentEl, elements[0]);
      return elements[0];
    }
    const previousView = streaming ? this.streamingPhaseViews.get(elements[0]) : undefined;
    if (previousView && this.messagesEl.contains(previousView.element)) {
      previousView.refresh(elements, msg, kind, initiallyExpanded, stateKey);
      if (previousView.element.parentElement !== parentEl) this.moveActivityElement(parentEl, previousView.element);
      return previousView.element;
    }
    const summary = this.getCompletedWorkSummary(elements, msg);
    const phaseId = `claudian-activity-phase-${MessageRenderer.nextCompletedWorkId++}`;
    const phaseEl = parentEl.createDiv({
      cls: `claudian-activity-phase${streaming ? ' claudian-streaming-activity-phase' : ''}`,
    });
    const firstElement = elements[0].parentElement === parentEl ? elements[0] : null;
    if (firstElement) this.moveActivityElement(parentEl, phaseEl, firstElement);
    phaseEl.setAttribute('data-kind', kind);
    if (hasThinking && initiallyExpanded) phaseEl.setAttribute('data-active', 'true');
    if (turnId) phaseEl.setAttribute('data-transcript-turn-id', turnId);
    if (runId) phaseEl.setAttribute('data-transcript-run-id', runId);
    if (executionId) phaseEl.setAttribute('data-transcript-execution-id', executionId);
    if (executionTurnId) phaseEl.setAttribute('data-transcript-execution-turn-id', executionTurnId);
    let requiresAttention = elements.some((element) => this.isPendingInteraction(element, msg));
    let isExpanded = requiresAttention || (
      this.activityPhaseOverrides.get(stateKey ?? '') ?? (initiallyExpanded && !hasThinking && !parentEl.hasClass('claudian-streaming-work-history'))
    );
    const headerEl = phaseEl.createEl('button', {
      cls: 'claudian-activity-phase-header',
      attr: {
        type: 'button',
        'aria-controls': phaseId,
        'aria-expanded': String(isExpanded),
      },
    });
    const marker = headerEl.createSpan({
      cls: 'claudian-activity-phase-marker', attr: { 'aria-hidden': 'true' },
    });
    const updateMarker = (rows: HTMLElement[], message: ChatMessage, fallback: ActivityWorkKind) => {
      if (hasThinking) return;
      // A batch can change from a read to a command without replacing its header.
      const ids = new Set(rows.map(row => row.dataset.toolId));
      const categories = new Set<ActivityWorkKind>();
      let running: ActivityWorkKind | undefined;
      for (const tool of message.toolCalls ?? []) {
        if (!ids.has(tool.id)) continue;
        const kind = getToolWorkKind(tool.name);
        categories.add(kind);
        if (streaming && tool.status === 'running') running = kind;
      }
      if (running) phaseEl.setAttribute('data-active', 'true');
      else phaseEl.removeAttribute('data-active');
      const category = running ?? (categories.size > 1 ? 'other' : categories.values().next().value ?? fallback);
      const icon = activityIcons[category] ?? 'layers';
      if (marker.dataset.icon !== icon) {
        marker.dataset.icon = icon;
        setIcon(marker, icon);
      }
    };
    updateMarker(elements, msg, kind);
    const labelEl = headerEl.createSpan({
      cls: 'claudian-activity-phase-label',
      text: this.getActivityPhaseLabel(elements, msg, summary, kind, initiallyExpanded),
    });
    this.renderWorkErrorIndicator(headerEl, 'claudian-activity-phase-error', summary.errorCount);
    const indicatorEl = headerEl.createSpan({ cls: 'claudian-activity-phase-indicator' });
    headerEl.insertBefore(indicatorEl, headerEl.firstChild);
    indicatorEl.setAttribute('aria-hidden', 'true');
    setIcon(indicatorEl, isExpanded ? 'chevron-down' : 'chevron-right');
    const detailsEl = phaseEl.createDiv({
      cls: 'claudian-activity-phase-details',
      attr: { id: phaseId },
    });
    detailsEl.hidden = !isExpanded;
    detailsEl.setAttribute('aria-hidden', String(!isExpanded));
    if (!isExpanded) detailsEl.setAttribute('inert', '');
    for (const element of elements) {
      if (streaming) this.rememberStreamingActivityOrigin(element);
      detailsEl.appendChild(element);
      if (hasThinking) syncThinkingPhase(element, isExpanded, element === elements[0] ? labelEl : undefined);
    }
    if (streaming) {
      const previous = this.streamingPhaseViewports.get(elements[0]);
      this.streamingPhaseViewports.set(elements[0], this.createActivityViewport(detailsEl, previous));
      this.streamingPhaseViews.set(elements[0], {
        element: phaseEl,
        refresh: (nextElements, nextMessage, nextKind, active, nextKey) => {
          const override = stateKey ? this.activityPhaseOverrides.get(stateKey) : undefined;
          if (override !== undefined && nextKey) this.activityPhaseOverrides.set(nextKey, override);
          stateKey = nextKey;
          requiresAttention = nextElements.some(element => this.isPendingInteraction(element, nextMessage));
          isExpanded = requiresAttention || (this.activityPhaseOverrides.get(stateKey ?? '') ?? isExpanded);
          phaseEl.setAttribute('data-kind', nextKind);
          if (hasThinking) {
            if (active) phaseEl.setAttribute('data-active', 'true');
            else phaseEl.removeAttribute('data-active');
          }
          const nextSummary = this.getCompletedWorkSummary(nextElements, nextMessage);
          if (!hasThinking) {
            updateMarker(nextElements, nextMessage, nextKind);
            const label = this.getActivityPhaseLabel(nextElements, nextMessage, nextSummary, nextKind, active);
            if (labelEl.textContent !== label) labelEl.setText(label);
          }
          headerEl.querySelector('.claudian-activity-phase-error')?.remove();
          this.renderWorkErrorIndicator(headerEl, 'claudian-activity-phase-error', nextSummary.errorCount);
          if (headerEl.getAttribute('aria-expanded') !== String(isExpanded)) {
            headerEl.setAttribute('aria-expanded', String(isExpanded));
            setIcon(indicatorEl, isExpanded ? 'chevron-down' : 'chevron-right');
          }
          detailsEl.hidden = !isExpanded;
          detailsEl.setAttribute('aria-hidden', String(!isExpanded));
          if (isExpanded) detailsEl.removeAttribute('inert');
          else detailsEl.setAttribute('inert', '');
          for (const element of nextElements) {
            this.rememberStreamingActivityOrigin(element);
            if (element.parentElement !== detailsEl) this.moveActivityElement(detailsEl, element);
            if (hasThinking) syncThinkingPhase(element, isExpanded, element === nextElements[0] ? labelEl : undefined);
          }
          const viewport = this.streamingPhaseViewports.get(nextElements[0]);
          this.streamingPhaseViewports.set(nextElements[0], this.createActivityViewport(detailsEl, viewport));
        },
      });
    }
    headerEl.addEventListener('click', () => {
      if (requiresAttention) return;
      isExpanded = !isExpanded;
      if (stateKey) this.activityPhaseOverrides.set(stateKey, isExpanded);
      if (hasThinking) {
        for (const child of Array.from(detailsEl.children)) {
          syncThinkingPhase(child as HTMLElement, isExpanded, child === detailsEl.firstElementChild ? labelEl : undefined);
        }
      }
      this.setActivityPhaseExpanded(detailsEl, isExpanded);
      headerEl.setAttribute('aria-expanded', String(isExpanded));
      setIcon(indicatorEl, isExpanded ? 'chevron-down' : 'chevron-right');
    });
    return phaseEl;
  }

  /** Preserve focused controls and running disclosure animations across run boundaries. */
  private moveActivityElement(parent: HTMLElement, element: HTMLElement, before: Element | null = null): void {
    if (element.parentElement === parent && element.nextElementSibling === before) return;
    if (parent.isConnected && element.isConnected && typeof parent.moveBefore === 'function') {
      parent.moveBefore(element, before);
      return;
    }
    const focused = element.ownerDocument?.activeElement as HTMLElement | null;
    const restoreFocus = focused && element.contains(focused);
    parent.insertBefore(element, before);
    if (restoreFocus && focused.isConnected) focused.focus({ preventScroll: true });
  }

  private setActivityPhaseExpanded(detailsEl: HTMLElement, expanded: boolean): void {
    detailsEl.setAttribute('aria-hidden', String(!expanded));
    if (expanded) detailsEl.removeAttribute('inert');
    else detailsEl.setAttribute('inert', '');
    setCollapsibleContentExpanded(detailsEl, expanded, hidden => {
      detailsEl.hidden = hidden;
    });
  }

  private rememberStreamingActivityOrigin(element: HTMLElement): void {
    if (this.streamingActivityOrigins.has(element)) return;
    const parent = element.parentElement;
    if (!parent) return;
    const siblings = Array.from(parent.children);
    const index = siblings.indexOf(element);
    this.streamingActivityOrigins.set(element, {
      parent,
      nextSibling: index >= 0 ? siblings[index + 1] as HTMLElement | undefined ?? null : null,
    });
  }

  private restoreStreamingActivityElement(
    element: HTMLElement,
    fallbackParent: HTMLElement,
    fallbackReference: HTMLElement | null,
  ): void {
    syncThinkingPhase(element, null);
    const origin = this.streamingActivityOrigins.get(element);
    if (origin) {
      const reference = origin.nextSibling?.parentElement === origin.parent
        ? origin.nextSibling
        : null;
      origin.parent.insertBefore(element, reference);
      return;
    }
    fallbackParent.insertBefore(element, fallbackReference);
  }

  private getActivityPhaseLabel(
    elements: HTMLElement[],
    msg: ChatMessage,
    summary: { actionCount: number; errorCount: number },
    kind: ActivityWorkKind,
    active: boolean,
  ): string {
    const names: string[] = [];
    const toolLabels: string[] = [];
    const readNames = new Set<string>([TOOL_READ, TOOL_WEB_FETCH]);
    const readTargets = new Set<string>();
    const editTargets = new Set<string>();
    const imageNames = new Set<string>([TOOL_GENERATE_IMAGE, TOOL_VIEW_IMAGE]);
    let toolElementCount = 0;
    let supplementalLabel: string | undefined;
    const commandToolNames = new Set<string>([
      TOOL_BASH,
      TOOL_BASH_OUTPUT,
      TOOL_KILL_SHELL,
      'exec_command',
    ]);
    for (let index = 0; index < elements.length; index += 1) {
      const element = elements[index];
      const toolCall = element.dataset.toolId
        ? msg.toolCalls?.find((candidate) => candidate.id === element.dataset.toolId)
        : undefined;
      if (toolCall?.status === 'completed' && toolCall.presentation?.countsAsActivity === false) {
        supplementalLabel ??= toolCall.presentation.name;
        continue;
      }
      const isToolElement = element.hasClass('claudian-tool-call');
      if (isToolElement) toolElementCount += 1;
      const renderedLabel = element.querySelector<HTMLElement>('.claudian-tool-name')?.textContent?.trim();
      const presentationName = toolCall?.presentation?.name;
      const label = presentationName && imageNames.has(presentationName)
        ? presentationName : toolCall?.name || renderedLabel;
      if (label) {
        names.push(label);
        const filePath = this.getActivityFilePath(toolCall);
        if (readNames.has(label)) {
          readTargets.add(filePath ?? `__read_${index}`);
        } else if (isWriteEditTool(label) || label === TOOL_APPLY_PATCH) {
          editTargets.add(filePath ?? `__edit_${index}`);
        }
      }
      if (isToolElement && label) toolLabels.push(label);
    }

    // Consecutive calls to one tool read as the native "{tool} · N calls" disclosure; rows stay visible.
    if (
      toolElementCount >= 2
      && toolLabels.length === toolElementCount
      && toolLabels.every(label => label === toolLabels[0])
      && toolLabels[0] !== TOOL_READ
      && !imageNames.has(toolLabels[0])
      // Commands keep the native "ran N commands" summary instead of collapsing into "Bash · N calls".
      && !commandToolNames.has(toolLabels[0])
    ) {
      return t('chat.activity.repeatedCalls', { tool: toolLabels[0], count: toolElementCount });
    }

    if (names.length > 0) {
      const commandNames = commandToolNames;
      const searchNames = new Set<string>([TOOL_GREP, TOOL_GLOB, TOOL_LS, TOOL_WEB_SEARCH, 'Search']);
      // Deduplicate read/edit targets by file path so editing the same file twice reports 1 file.
      const commands = names.filter((name) => commandNames.has(name)).length;
      const reads = readTargets.size;
      const searches = names.filter((name) => searchNames.has(name)).length;
      const edits = editTargets.size;
      const generatedImages = names.filter(name => name === TOOL_GENERATE_IMAGE).length;
      const viewedImages = names.filter(name => name === TOOL_VIEW_IMAGE).length;
      const knownNames = new Set([
        ...commandNames,
        ...readNames,
        ...searchNames,
        TOOL_EDIT,
        'Write',
        TOOL_APPLY_PATCH,
        ...imageNames,
      ]);
      const otherCount = names.filter(name => !knownNames.has(name)).length;

      const labels: string[] = [];
      if (reads > 0 && searches > 0) labels.push(t('chat.activity.explored'));
      else if (searches > 0) labels.push(t('chat.activity.searched'));
      else if (reads > 0) labels.push(t(reads === 1 ? 'chat.activity.readOne' : 'chat.activity.readMany', { count: reads }));
      if (commands > 0) labels.push(t(commands === 1 ? 'chat.activity.ranOne' : 'chat.activity.ranMany', { count: commands }));
      if (edits > 0) labels.push(t(edits === 1 ? 'chat.activity.editedOne' : 'chat.activity.editedMany', { count: edits }));
      if (generatedImages > 0) labels.push(t(generatedImages === 1 ? 'chat.activity.generatedOne' : 'chat.activity.generatedMany', { count: generatedImages }));
      if (viewedImages > 0) labels.push(t(viewedImages === 1 ? 'chat.activity.viewedOne' : 'chat.activity.viewedMany', { count: viewedImages }));
      if (otherCount > 0) labels.push(t(otherCount === 1
        ? 'chat.completedWork.actionOne' : 'chat.completedWork.actions', { count: otherCount }).replace(/^\s*·\s*/, ''));
      if (labels.length > 0) return formatActivitySummary(labels);
    }

    if (kind === 'think' || (
      elements.length > 0
      && elements.every((element) => element.hasClass('claudian-thinking-block'))
    )) {
      return t(active ? 'chat.rendering.thinkingSummary' : 'chat.activity.reasoning');
    }
    if (elements.some((element) => element.hasClass('claudian-compact-boundary'))) {
      return elements.find((element) => element.hasClass('claudian-compact-boundary'))
        ?.textContent?.trim() || t('chat.activity.compacted');
    }
    if (supplementalLabel) return supplementalLabel;
    if (kind === 'agent') return t('chat.activity.agentWork');
    if (kind === 'run') return t(summary.actionCount === 1 ? 'chat.activity.ranOne' : 'chat.activity.ranMany', { count: summary.actionCount });
    if (kind === 'edit') return t(summary.actionCount === 1 ? 'chat.activity.editedOne' : 'chat.activity.editedMany', { count: summary.actionCount });
    return this.getCompletedWorkLabel(undefined, summary);
  }

  private getActivityFilePath(toolCall: ToolCallInfo | undefined): string | undefined {
    if (!toolCall) return undefined;
    const presentationName = toolCall.presentation?.name;
    const raw = presentationName === TOOL_READ || (presentationName !== undefined && isWriteEditTool(presentationName))
      ? toolCall.presentation?.summary
      : (toolCall.input?.file_path ?? toolCall.input?.notebook_path);
    if (typeof raw !== 'string') return undefined;
    const trimmed = raw.trim();
    return trimmed ? trimmed.replace(/:\d+(?:-\d+)?$/, '') : undefined;
  }

  /** Some tool-use runs contain a lone period in place of a progress update. */
  private isToolProgressPlaceholder(block: ContentBlock, following: readonly ContentBlock[]): boolean {
    if (block.type !== 'text' || block.content.trim() !== '.') return false;
    for (const next of following) {
      if (next.type === 'text' && next.content.trim()) return false;
      if (next.type === 'tool_use') return true;
    }
    return false;
  }

  private getRenderedActivityTimeline(
    transcriptRun: TranscriptRunProjection | TranscriptTurnProjection | undefined,
    children: HTMLElement[],
    msg: ChatMessage,
    live = false,
    suppressInitialThinking = true,
  ): RenderedActivityTimeline {
    if (!transcriptRun?.blocks.length) return { items: [] };
    const contentBlocks = transcriptRun.blocks.map((item) => item.block);
    const elementByBlockIndex = new Map<number, HTMLElement>();
    const representedElements = new Set<HTMLElement>();
    const suppressedElements = new Set<HTMLElement>();
    const supersededInitialThinking = suppressInitialThinking
      ? getSupersededInitialThinkingIndexes(contentBlocks)
      : new Set<number>();
    let fallbackCursor = 0;
    const findFallbackElement = (matches: (element: HTMLElement) => boolean) => {
      for (let index = fallbackCursor; index < children.length; index += 1) {
        const candidate = children[index];
        if (suppressedElements.has(candidate) || representedElements.has(candidate)
          || candidate.dataset.transcriptItemId || !matches(candidate)) continue;
        fallbackCursor = index + 1;
        return candidate;
      }
      return undefined;
    };

    transcriptRun.blocks.forEach((projectedBlock, blockIndex) => {
      const block = projectedBlock.block;
      const following = block.type === 'text' && block.content.trim() === '.'
        ? transcriptRun.blocks.slice(blockIndex + 1)
          .filter(candidate => candidate.messageId === projectedBlock.messageId)
          .map(candidate => candidate.block)
        : [];
      if (this.isToolProgressPlaceholder(block, following)) {
        const nextTool = transcriptRun.blocks.slice(blockIndex + 1).find(candidate => (
          candidate.messageId === projectedBlock.messageId && candidate.block.type === 'tool_use'
        ));
        const nextToolPosition = children.findIndex(candidate => (
          candidate.dataset.transcriptItemId === nextTool?.id
          || (nextTool?.block.type === 'tool_use' && candidate.dataset.toolId === nextTool.block.toolId)
        ));
        const placeholder = children.find((candidate, position) => (
          candidate.dataset.transcriptItemId === projectedBlock.id
          || (!candidate.dataset.transcriptItemId && !suppressedElements.has(candidate)
            && position < nextToolPosition && candidate.hasClass('claudian-text-block')
            && candidate.textContent?.trim() === '.')
        ));
        if (placeholder) {
          suppressedElements.add(placeholder);
          placeholder.remove();
        }
        return;
      }
      if (block.type === 'text' && !block.content.trim()) return;
      if (block.type === 'thinking' && !block.content.trim()) {
        const blankElement = children.find((candidate) => (
          candidate.dataset.transcriptItemId === projectedBlock.id
        ));
        if (blankElement) {
          suppressedElements.add(blankElement);
          blankElement.remove();
        }
        return;
      }
      if (block.type === 'thinking' && (
        ProviderRegistry.getChatUIConfig(this.getCapabilities().providerId).thinkingPresentation === 'status'
        || supersededInitialThinking.has(blockIndex)
      )) return;
      let element = children.find((candidate) => (
        candidate.dataset.transcriptItemId === projectedBlock.id
      ));
      // Provider and historical renderers may still produce untagged legacy
      // nodes. Stable projected IDs remain authoritative whenever present.
      if (!element && (block.type === 'tool_use' || block.type === 'subagent')) {
        const toolId = block.type === 'tool_use' ? block.toolId : block.subagentId;
        element = children.find((candidate) => candidate.dataset.toolId === toolId);
      }
      if (!element) {
        if (block.type === 'text') {
          element = findFallbackElement((candidate) => candidate.hasClass('claudian-text-block'));
        } else if (block.type === 'thinking') {
          element = findFallbackElement((candidate) => candidate.hasClass('claudian-thinking-block'));
        } else if (block.type === 'tool_use' || block.type === 'subagent') {
          const toolId = block.type === 'tool_use' ? block.toolId : block.subagentId;
          element = findFallbackElement((candidate) => candidate.dataset.toolId === toolId);
        } else if (block.type === 'citations') {
          element = findFallbackElement((candidate) => candidate.hasClass('claudian-citations'));
        } else if (block.type === 'task_notification') {
          element = findFallbackElement((candidate) => candidate.hasClass('claudian-task-notification'));
        } else if (block.type === 'stop_hook') {
          element = findFallbackElement((candidate) => candidate.hasClass('claudian-stop-hook'));
        } else if (block.type === 'context_compacted') {
          element = findFallbackElement((candidate) => candidate.hasClass('claudian-compact-boundary'));
        }
      }
      if (!element) return;
      element.dataset.transcriptItemId = projectedBlock.id;
      elementByBlockIndex.set(blockIndex, element);
      representedElements.add(element);
    });

    const pendingToolIds = new Set(
      msg.toolCalls
        ?.filter((toolCall) => toolCall.questionStatus === 'pending')
        .map((toolCall) => toolCall.id),
    );
    children.forEach((child, index) => {
      if (!this.isApprovalBoundary(child)) return;
      for (let previous = index - 1; previous >= 0; previous -= 1) {
        const toolId = children[previous].dataset.toolId;
        if (!toolId) continue;
        const toolCall = msg.toolCalls?.find((candidate) => candidate.id === toolId);
        if (toolCall?.status === 'running') pendingToolIds.add(toolId);
        break;
      }
    });
    const failedSubagentIds = new Set(
      msg.toolCalls
        ?.filter((toolCall) => (
          !!toolCall.subagent
          && (isFailedToolStatus(toolCall.status) || toolCall.subagent.status === 'error')
        ))
        .map((toolCall) => toolCall.id),
    );
    const backgroundToolIds = new Set(
      msg.toolCalls
        ?.filter((toolCall) => (
          (live || toolCall.status === 'running')
          && (toolCall.input.run_in_background === true || toolCall.subagent?.mode === 'async')
        ))
        .map((toolCall) => toolCall.id),
    );
    const boundaryBeforeIndexes = new Set<number>();
    for (const child of children) {
      if (!this.isPendingInteraction(child, msg) || representedElements.has(child)) continue;
      const boundaryPosition = children.indexOf(child);
      let nextBlockIndex: number | undefined;
      let nextPosition = Number.POSITIVE_INFINITY;
      for (const [blockIndex, element] of elementByBlockIndex) {
        const position = children.indexOf(element);
        if (position > boundaryPosition && position < nextPosition) {
          nextBlockIndex = blockIndex;
          nextPosition = position;
        }
      }
      if (nextBlockIndex !== undefined) boundaryBeforeIndexes.add(nextBlockIndex);
    }
    const toolNames = new Map((msg.toolCalls ?? []).map((toolCall) => [toolCall.id, toolCall.name]));
    const timeline = buildActivityTimeline(transcriptRun, {
      pendingToolIds,
      backgroundToolIds,
      failedSubagentIds,
      boundaryBeforeIndexes,
      toolNames,
      live,
      suppressInitialThinking,
    });
    const renderedItems = timeline.items.map((item): RenderedActivityTimelineSegment[] => {
      if (item.type === 'block') {
        const block = contentBlocks[item.blockIndex];
        const element = elementByBlockIndex.get(item.blockIndex);
        return item.foldable && block.type === 'text' && element
          ? [{ type: 'narration', elements: [element] }]
          : [];
      }
      if (item.type === 'subagents') {
        const elements = item.blockIndexes
          .map((index) => elementByBlockIndex.get(index))
          .filter((element): element is HTMLElement => !!element);
        return elements.length > 0 ? [{ type: 'subagents', elements }] : [];
      }
      return item.phases.flatMap((phase) => {
        const firstIndex = phase.stepIndexes[0] ?? 0;
        const firstBlock = contentBlocks[firstIndex];
        const id = phase.id ?? (firstBlock?.type === 'tool_use'
          ? `tool:${firstBlock.toolId}`
          : firstBlock?.type === 'subagent'
            ? `agent:${firstBlock.subagentId}`
            : `block:${firstIndex}`);
        const elements = phase.stepIndexes
          .map((index) => elementByBlockIndex.get(index))
          .filter((element): element is HTMLElement => !!element)
          .filter((element) => !this.isPendingInteraction(element, msg)
            && (live || !this.isRunningTool(element, msg)));
        return elements.length > 0
          ? [{
            type: 'phase',
            id,
            active: phase.active === true,
            kind: phase.kind,
            turnId: phase.turnId,
            runId: phase.runId,
            executionId: phase.executionId,
            executionTurnId: phase.executionTurnId,
            elements,
          }]
          : [];
      });
    });

    const unrepresentedWork = children.filter((element) => (
      !representedElements.has(element)
      && !suppressedElements.has(element)
      && !element.hasClass('claudian-text-block')
      && !element.hasClass('claudian-citations')
      && !element.hasClass('claudian-response-footer')
      && !element.hasClass('claudian-completed-work-status')
      && !this.isPendingInteraction(element, msg)
      && (live || !this.isRunningTool(element, msg))
    ));
    if (unrepresentedWork.length > 0 && timeline.fold) {
      const foldedEnd = renderedItems[timeline.fold.end];
      const lastSegment = foldedEnd?.at(-1);
      if (lastSegment?.type === 'phase') lastSegment.elements.push(...unrepresentedWork);
      else foldedEnd?.push({
        type: 'phase',
        id: `unrepresented:${timeline.fold.end}`,
        active: false,
        kind: 'other',
        elements: unrepresentedWork,
      });
    }

    // Live background boundaries may leave work after a yielded reply. Once
    // this turn settles, collect its completed tail into the same disclosure
    // without hiding the answer, pending interactions, or still-running tools.
    if (!live && timeline.fold) {
      const tail = renderedItems.slice(timeline.fold.end + 1).flat()
        .filter((segment) => segment.type === 'phase')
        .flatMap((segment) => segment.elements)
        .filter((element) => !this.isPendingInteraction(element, msg) && !this.isRunningTool(element, msg));
      if (tail.length > 0) {
        renderedItems[timeline.fold.end]?.push({
          type: 'phase', id: 'settled-tail-work', active: false, kind: 'other', elements: tail,
        });
      }
    }

    const items = live ? renderedItems.map(item => item.flatMap(separateThinking)) : renderedItems;
    // Before any answer text arrives the normal answered-work fold does not exist.
    // Bound the leading run of activity without crossing prompts or other content.
    if (live && !timeline.fold) {
      let start = -1;
      let end = -1;
      for (const [index, item] of timeline.items.entries()) {
        if (item.boundaryBefore) break;
        if (start < 0 && item.type === 'block' && item.foldable) continue;
        if (item.type !== 'activity') break;
        if (start < 0) start = index;
        end = index;
      }
      if (start >= 0) return { items, fold: { start, end } };
    }
    return { items, fold: timeline.fold };
  }

  private unwrapCompletedWork(
    contentEl: HTMLElement,
    workEls: NodeListOf<HTMLElement>,
  ): void {
    for (const workEl of Array.from(workEls)) {
      const historyEl = workEl.querySelector<HTMLElement>('.claudian-completed-work-history');
      if (historyEl) {
        for (const child of Array.from(historyEl.children)) {
          contentEl.insertBefore(child, workEl);
        }
      }
      workEl.remove();
    }
  }

  private removeCompletedWorkStatuses(statuses: Iterable<HTMLElement>): void {
    for (const statusEl of statuses) {
      this.stopCompletedWorkStatusTimer(statusEl);
      statusEl.remove();
    }
  }

  private stopCompletedWorkStatusTimer(statusEl: HTMLElement): void {
    const timer = this.completedWorkStatusTimers.get(statusEl);
    if (!timer) return;
    timer.timerWindow.clearInterval(timer.timerId);
    this.completedWorkStatusTimers.delete(statusEl);
  }

  private findCompletedWorkElements(
    children: HTMLElement[],
    msg: ChatMessage,
  ): HTMLElement[] {
    return children.filter((child) => (
      !child.hasClass('claudian-text-block')
      && !child.hasClass('claudian-citations')
      && !child.hasClass('claudian-task-notification')
      && !child.hasClass('claudian-response-footer')
      && !child.hasClass('claudian-completed-work-status')
      && !this.isPendingInteraction(child, msg)
      && !this.isRunningTool(child, msg)
    ));
  }

  private isRunningTool(element: HTMLElement, msg: ChatMessage): boolean {
    const toolId = element.dataset.toolId;
    return !!toolId && msg.toolCalls?.some((toolCall) => (
      toolCall.id === toolId && toolCall.status === 'running'
    )) === true;
  }

  private isPendingInteraction(element: HTMLElement, msg: ChatMessage): boolean {
    if (this.isApprovalBoundary(element)) return true;

    const toolId = element.dataset.toolId;
    if (!toolId) return false;
    const toolCall = msg.toolCalls?.find((candidate) => candidate.id === toolId);
    return toolCall?.questionStatus === 'pending';
  }

  private isApprovalBoundary(element: HTMLElement): boolean {
    return element.hasClass('claudian-plan-approval-inline')
      || element.hasClass('claudian-ask-question-inline')
      || element.hasClass('claudian-ask-approval-info');
  }

  private getCompletedWorkSummary(
    workEls: HTMLElement[],
    msg: ChatMessage,
  ): { actionCount: number; errorCount: number } {
    const supplementalToolIds = new Set((msg.toolCalls ?? [])
      .filter(tool => tool.status === 'completed' && tool.presentation?.countsAsActivity === false)
      .map(tool => tool.id));
    const actionElements = workEls.filter((element) => (
      element.hasClass('claudian-tool-call')
      || element.hasClass('claudian-write-edit-block')
      || element.hasClass('claudian-subagent-list')
    ) && !supplementalToolIds.has(element.dataset.toolId ?? ''));
    const renderedToolIds = new Set(actionElements
      .map((element) => element.dataset.toolId)
      .filter((id): id is string => !!id));
    const failedToolIds = new Set((msg.toolCalls ?? [])
      .filter((toolCall) => (
        renderedToolIds.has(toolCall.id)
        && isFailedToolStatus(toolCall.status)
      ))
      .map((toolCall) => toolCall.id));
    const renderedErrorCount = actionElements.filter((element) => (
      (element.dataset.toolId && failedToolIds.has(element.dataset.toolId))
      || element.hasClass('error')
      || element.hasClass('status-error')
      || element.hasClass('status-blocked')
      || !!element.querySelector('.status-error, .status-blocked, .claudian-subagent-list.error')
    )).length;
    const reportedErrorCount = (msg.toolCalls ?? []).filter((toolCall) => (
      renderedToolIds.has(toolCall.id)
      && isFailedToolStatus(toolCall.status)
    )).length;
    const errorCount = Math.max(renderedErrorCount, reportedErrorCount);
    return { actionCount: actionElements.length, errorCount };
  }

  renderTaskNotification(contentEl: HTMLElement, content: string): HTMLElement {
    const wrapper = contentEl.createDiv({ cls: 'claudian-task-notification' });
    const historyId = `claudian-task-notification-${MessageRenderer.nextCompletedWorkId++}`;
    const header = wrapper.createEl('button', {
      cls: 'claudian-work-header',
      text: t('chat.rendering.taskNotification'),
      attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': historyId },
    });
    const history = wrapper.createDiv({
      cls: 'claudian-work-history',
      attr: { id: historyId },
    });
    history.hidden = true;
    const contentBlock = history.createDiv({ text: content });
    let rendered = false;
    header.addEventListener('click', () => {
      if (!rendered && !this.isDisposed) {
        rendered = true;
        void this.renderContent(contentBlock, content);
      }
      const nextExpanded = header.getAttribute('aria-expanded') !== 'true';
      setCollapsibleContentExpanded(history, nextExpanded, hidden => {
        history.hidden = hidden;
      });
      header.setAttribute('aria-expanded', String(nextExpanded));
    });
    return wrapper;
  }

  renderStopHook(contentEl: HTMLElement, content: string): HTMLElement {
    const wrapper = contentEl.createDiv({ cls: 'claudian-stop-hook' });
    wrapper.createDiv({ cls: 'claudian-stop-hook-label', text: t('chat.rendering.stopHook') });
    wrapper.createDiv({ cls: 'claudian-stop-hook-content', text: content });
    return wrapper;
  }


  private getCompletedWorkLabel(
    durationSeconds: number | undefined,
    summary = { actionCount: 0, errorCount: 0 },
  ): string {
    let label = t('chat.completedWork.label');
    if (Number.isFinite(durationSeconds) && durationSeconds !== undefined && durationSeconds > 0) {
      const totalSeconds = Math.floor(durationSeconds);
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      label = minutes > 0
        ? t('chat.completedWork.minutes', { minutes, seconds })
        : t('chat.completedWork.seconds', { seconds });
    }
    if (summary.actionCount > 0) {
      label += t(summary.actionCount === 1
        ? 'chat.completedWork.actionOne'
        : 'chat.completedWork.actions', { count: summary.actionCount });
    }
    if (summary.errorCount > 0) {
      label += t(summary.errorCount === 1
        ? 'chat.completedWork.errorOne'
        : 'chat.completedWork.errors', { count: summary.errorCount });
    }
    return label;
  }

  private shouldRenderMessageTimestamp(msg: ChatMessage): boolean {
    if (msg.role === 'user') return true;
    if (msg.isInterrupt) return false;
    if (msg.content.trim().length > 0) return true;
    return msg.contentBlocks?.some((block) => (
      block.type === 'text' && block.content.trim().length > 0
    )) ?? false;
  }

  private renderMessageTimestamp(msgEl: HTMLElement, timestamp: number): void {
    if (!Number.isFinite(timestamp)) {
      return;
    }

    const toolbar = this.getOrCreateActionsToolbar(msgEl);
    toolbar.querySelector('.claudian-message-timestamp')?.remove();
    toolbar.createSpan({
      cls: 'claudian-message-timestamp',
      text: new Date(timestamp).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      }),
    });
  }

  private hasVisibleContent(msg: ChatMessage): boolean {
    if (msg.content && msg.content.trim().length > 0) return true;
    if (msg.contentBlocks && msg.contentBlocks.length > 0) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'thinking' && block.content.trim().length > 0
          && ProviderRegistry.getChatUIConfig(this.getCapabilities().providerId).thinkingPresentation !== 'status') return true;
        if (block.type === 'text' && block.content.trim().length > 0) return true;
        if (block.type === 'citations' && block.citations.entries.length > 0) return true;
        if (block.type === 'task_notification') return true;
        if (block.type === 'stop_hook') return true;
        if (block.type === 'context_compacted') return true;
        if (block.type === 'subagent') return true;
        if (block.type === 'tool_use') {
          const toolCall = msg.toolCalls?.find(tc => tc.id === block.toolId);
          if (toolCall && this.shouldRenderToolCall(toolCall, msg)) return true;
        }
      }
    }
    if (msg.toolCalls?.some(toolCall => this.shouldRenderToolCall(toolCall, msg))) return true;
    return false;
  }

  private isRewindEligible(allMessages?: ChatMessage[], index?: number): boolean {
    if (!allMessages || index === undefined) return false;
    const ctx = findRewindContext(allMessages, index);
    return ctx.hasResponse;
  }

  private renderInterruptMessage(): void {
    const msgEl = this.messagesEl.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    const contentEl = msgEl.createDiv({ cls: 'claudian-message-content', attr: { dir: 'auto' } });
    this.appendInterruptIndicator(contentEl);
  }

  appendInterruptIndicator(contentEl: HTMLElement): void {
    const textEl = contentEl.createDiv({ cls: 'claudian-text-block' });
    textEl.createSpan({ cls: 'claudian-interrupted', text: t('chat.rendering.interrupted') });
    textEl.appendText(' ');
    textEl.createSpan({
      cls: 'claudian-interrupted-hint',
      text: '\u00B7 What should Oh My Claudian do instead?',
    });
  }

  /**
   * Renders assistant message content (content blocks or fallback).
   */
  private renderAssistantContent(
    msg: ChatMessage,
    contentEl: HTMLElement,
    suppressInitialThinking = true,
  ): boolean {
    let hadLegacyInterruptIndicator = false;

    if (msg.contentBlocks && msg.contentBlocks.length > 0) {
      const supersededInitialThinking = suppressInitialThinking
        ? getSupersededInitialThinkingIndexes(msg.contentBlocks)
        : new Set<number>();
      const renderedToolIds = new Set<string>();
      // This index lasts one synchronous message render. Match Array.find's
      // first result when a provider repeats an id within the same message.
      const toolsById = new Map<string, ToolCallInfo>();
      for (const tool of msg.toolCalls ?? []) {
        const id = tool.id;
        if (!toolsById.has(id)) toolsById.set(id, tool);
      }
      for (const [blockIndex, block] of msg.contentBlocks.entries()) {
        // Stored block renderers append their top-level elements synchronously.
        const firstNewChild = contentEl.children.length;
        if (block.type === 'thinking') {
          if (ProviderRegistry.getChatUIConfig(this.getCapabilities().providerId).thinkingPresentation === 'status'
            || !block.content.trim() || supersededInitialThinking.has(blockIndex)) continue;
          const thinkingEl = renderStoredThinkingBlock(
            contentEl,
            block.content,
            block.durationSeconds,
            (el, md) => this.renderContent(el, md)
          );
          if (thinkingEl) thinkingEl.dataset.contentBlockIndex = String(blockIndex);
        } else if (block.type === 'text') {
          const normalized = stripLegacyInterruptIndicator(block.content);
          hadLegacyInterruptIndicator ||= normalized.interrupted;
          // Skip empty text and lone tool-progress periods without changing history.
          if (!normalized.content.trim()
            || (block.content.trim() === '.' && this.isToolProgressPlaceholder(block, msg.contentBlocks.slice(blockIndex + 1)))) {
            continue;
          }
          const textEl = contentEl.createDiv({ cls: 'claudian-text-block' });
          void this.renderContent(textEl, normalized.content);
          this.addTextCopyButton(textEl, normalized.content);
        } else if (block.type === 'citations') {
          this.renderCitationGroup(contentEl, block.citations);
        } else if (block.type === 'task_notification') {
          this.renderTaskNotification(contentEl, block.content);
        } else if (block.type === 'stop_hook') {
          this.renderStopHook(contentEl, block.content);
        } else if (block.type === 'tool_use') {
          const toolCall = toolsById.get(block.toolId);
          if (toolCall) {
            this.renderToolCall(contentEl, toolCall, msg);
            renderedToolIds.add(toolCall.id);
          }
        } else if (block.type === 'context_compacted') {
          renderCompactBoundary(contentEl);
        } else if (block.type === 'subagent') {
          const taskToolCall = msg.toolCalls?.find((toolCall) => {
            if (toolCall.id !== block.subagentId) return false;
            const adapter = this.getSubagentAdapter(toolCall.name);
            return adapter?.protocol === 'managed-agent'
              && adapter.isSpawnTool(toolCall.name);
          });
          if (!taskToolCall) continue;

          this.renderTaskSubagent(contentEl, taskToolCall, block.mode);
          renderedToolIds.add(taskToolCall.id);
        }

        const renderedBlock = contentEl.children[firstNewChild] as HTMLElement | undefined;
        if (renderedBlock) {
          renderedBlock.dataset.transcriptItemId = getTranscriptBlockId(msg.id, block, blockIndex);
        }
      }

      // Defensive fallback: preserve tool visibility when contentBlocks/toolCalls drift on reload.
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const toolCall of msg.toolCalls) {
          if (renderedToolIds.has(toolCall.id)) continue;
          this.renderToolCall(contentEl, toolCall, msg);
          renderedToolIds.add(toolCall.id);
        }
      }
    } else {
      // Fallback for old conversations without contentBlocks
      if (msg.content) {
        const normalized = stripLegacyInterruptIndicator(msg.content);
        hadLegacyInterruptIndicator ||= normalized.interrupted;
        if (normalized.content.trim()) {
          const textEl = contentEl.createDiv({ cls: 'claudian-text-block' });
          void this.renderContent(textEl, normalized.content);
          this.addTextCopyButton(textEl, normalized.content);
        }
      }
      if (msg.toolCalls) {
        for (const toolCall of msg.toolCalls) {
          this.renderToolCall(contentEl, toolCall, msg);
        }
      }
    }

    if (msg.durationSeconds && msg.durationSeconds > 0) {
      const flavorWord = msg.durationFlavorWord || 'Baked';
      const footerEl = contentEl.createDiv({ cls: 'claudian-response-footer' });
      footerEl.createSpan({
        text: `* ${flavorWord} for ${formatDurationMmSs(msg.durationSeconds)}`,
        cls: 'claudian-baked-duration',
      });
    }

    return hadLegacyInterruptIndicator;
  }

  renderCitationGroup(parentEl: HTMLElement, citations: CitationGroup): HTMLElement {
    return renderCitationBlock(parentEl, citations);
  }

  /**
   * Renders a tool call with special handling for Write/Edit, Agent (subagent),
   * and Codex collab agent lifecycle tools.
   */
  private renderToolCall(contentEl: HTMLElement, toolCall: ToolCallInfo, msg?: ChatMessage): void {
    if (!this.shouldRenderToolCall(toolCall, msg)) return;
    const subagentAdapter = this.getSubagentAdapter(toolCall.name);

    if (isWriteEditTool(toolCall.name) && toolCall.status !== 'unknown') {
      renderStoredWriteEdit(contentEl, toolCall, {
        initiallyExpanded: this.shouldExpandFileEditsByDefault(),
        onAddDiffNote: this.onAddDiffNote,
        onOpenFile: (fileReference: FileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
    } else if (
      (!subagentAdapter && toolCall.subagent?.status === 'completed')
      || (subagentAdapter?.protocol === 'managed-agent' && subagentAdapter.isSpawnTool(toolCall.name))
    ) {
      this.renderTaskSubagent(contentEl, toolCall);
    } else if (
      subagentAdapter?.protocol === 'lifecycle'
      && subagentAdapter.isSpawnTool(toolCall.name)
      && msg
    ) {
      this.renderProviderLifecycleSubagent(contentEl, toolCall, msg);
    } else {
      renderStoredToolCall(contentEl, toolCall, {
        initiallyExpanded: toolCall.name === TOOL_APPLY_PATCH && this.shouldExpandFileEditsByDefault(),
        onPreviewImage: (image) => this.showRenderedImage(image),
        onOpenFile: (fileReference: FileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
    }
  }

  private shouldRenderToolCall(toolCall: ToolCallInfo, msg?: ChatMessage): boolean {
    if (toolCall.name === TOOL_WRITE_STDIN && this.isSilentWriteStdinTool(toolCall)) return false;
    if (toolCall.name === 'custom_tool_call_output') return false;
    if (this.isEmptyShellCall(toolCall)) return false;

    const subagentAdapter = this.getSubagentAdapter(toolCall.name);
    if (
      subagentAdapter?.protocol === 'managed-agent'
      && subagentAdapter.isOutputTool(toolCall.name)
    ) return false;
    if (
      subagentAdapter?.protocol === 'lifecycle'
      && subagentAdapter.isHiddenTool(toolCall.name)
      && msg
      && this.isFullyOwnedProviderSubagentTool(toolCall, msg, subagentAdapter)
    ) return false;

    return true;
  }

  /**
   * Some providers persist a completion for a shell call that carries no command, output, or exploration.
   * Rendering it leaves a bare "Bash" row that reads as part of the neighbouring card.
   */
  private isEmptyShellCall(toolCall: ToolCallInfo): boolean {
    if (toolCall.name !== TOOL_BASH && toolCall.name !== 'exec_command') return false;
    if (toolCall.status !== 'completed') return false;
    // Only a shell call that names a command field and left it blank is malformed; a missing field may
    // describe a different provider shape we should keep rendering.
    if (!('command' in toolCall.input)) return false;
    const command = toolCall.input.command;
    if (typeof command !== 'string' || command.trim()) return false;
    if (toolCall.result?.trim()) return false;
    if (toolCall.resultImages?.length) return false;
    if (toolCall.exploration?.actions?.length) return false;
    if (toolCall.continuesInBackground) return false;
    if (toolCall.subagent) return false;
    return true;
  }

  private isFullyOwnedProviderSubagentTool(
    toolCall: ToolCallInfo,
    msg: ChatMessage,
    adapter: ProviderSubagentLifecycleAdapter,
  ): boolean {
    const agentIdToSpawnId = new Map<string, string>();
    for (const sibling of msg.toolCalls ?? []) {
      if (!adapter.isSpawnTool(sibling.name)) continue;
      const spawnResult = adapter.extractSpawnResult(sibling.result, sibling);
      const agentId = spawnResult.agentId
        ?? adapter.buildSubagentInfo(sibling, msg.toolCalls ?? []).agentId;
      if (agentId) agentIdToSpawnId.set(agentId, sibling.id);
    }
    return adapter.isToolCallFullyOwned(toolCall, agentIdToSpawnId);
  }

  private isSilentWriteStdinTool(toolCall: ToolCallInfo): boolean {
    return typeof toolCall.input.chars !== 'string' || toolCall.input.chars.length === 0;
  }

  private renderTaskSubagent(
    contentEl: HTMLElement,
    toolCall: ToolCallInfo,
    modeHint?: 'sync' | 'async'
  ): void {
    const subagentInfo = this.resolveTaskSubagent(toolCall, modeHint);
    if (subagentInfo.mode === 'async') {
      renderStoredAsyncSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          if (!this.suppressConversationActions && this.messagesEl.contains(contentEl)) this.onSubagentRendered?.(state);
        },
        onOpenFile: (fileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
      return;
    }
    renderStoredSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          if (!this.suppressConversationActions && this.messagesEl.contains(contentEl)) this.onSubagentRendered?.(state);
        },
      onOpenFile: (fileReference) => runRendererAction(async () => {
        await openVaultFile(this.app, fileReference);
      }),
    });
  }

  /**
   * Consolidates provider lifecycle tools (spawn + wait/close)
   * into a single subagent block with prompt and result.
   */
  private renderProviderLifecycleSubagent(
    contentEl: HTMLElement,
    spawnToolCall: ToolCallInfo,
    msg: ChatMessage,
  ): void {
    const subagentAdapter = this.getSubagentAdapter(spawnToolCall.name);
    if (!subagentAdapter || subagentAdapter.protocol !== 'lifecycle') {
      renderStoredToolCall(contentEl, spawnToolCall);
      return;
    }

    const subagentInfo = subagentAdapter.buildSubagentInfo(
      spawnToolCall,
      msg.toolCalls ?? [],
    );
    if (subagentInfo.mode === 'async') {
      renderStoredAsyncSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          if (!this.suppressConversationActions && this.messagesEl.contains(contentEl)) this.onSubagentRendered?.(state);
        },
        onOpenFile: (fileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
      return;
    }
    renderStoredSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          if (!this.suppressConversationActions && this.messagesEl.contains(contentEl)) this.onSubagentRendered?.(state);
        },
      onOpenFile: (fileReference) => runRendererAction(async () => {
        await openVaultFile(this.app, fileReference);
      }),
    });
  }

  private resolveTaskSubagent(toolCall: ToolCallInfo, modeHint?: 'sync' | 'async'): SubagentInfo {
    if (toolCall.subagent) {
      if (!modeHint || toolCall.subagent.mode === modeHint) {
        return toolCall.subagent;
      }
      return {
        ...toolCall.subagent,
        mode: modeHint,
      };
    }

    const description = (toolCall.input?.description as string) || 'Subagent task';
    const prompt = (toolCall.input?.prompt as string) || '';
    const mode = modeHint ?? (toolCall.input?.run_in_background === true ? 'async' : 'sync');

    if (mode !== 'async') {
      return {
        id: toolCall.id,
        description,
        prompt,
        status: this.mapToolStatusToSubagentStatus(toolCall.status),
        toolCalls: [],
        isExpanded: false,
        result: toolCall.result,
      };
    }

    const asyncStatus = this.inferAsyncStatusFromTaskTool(toolCall);
    return {
      id: toolCall.id,
      description,
      prompt,
      mode: 'async',
      status: asyncStatus,
      asyncStatus,
      toolCalls: [],
      isExpanded: false,
      result: toolCall.result,
    };
  }

  private mapToolStatusToSubagentStatus(
    status: ToolCallInfo['status']
  ): 'completed' | 'error' | 'running' {
    if (isFailedToolStatus(status)) return 'error';
    return status === 'completed' ? 'completed' : 'running';
  }

  private inferAsyncStatusFromTaskTool(toolCall: ToolCallInfo): 'running' | 'completed' | 'error' {
    if (toolCall.status === 'error' || toolCall.status === 'blocked' || toolCall.status === 'cancelled') return 'error';
    if (toolCall.status === 'running') return 'running';

    const lowerResult = extractToolResultContent(toolCall.result, { fallbackIndent: 2 }).toLowerCase();
    if (
      lowerResult.includes('not_ready') ||
      lowerResult.includes('not ready') ||
      lowerResult.includes('"status":"running"') ||
      lowerResult.includes('"status":"pending"') ||
      lowerResult.includes('"retrieval_status":"running"') ||
      lowerResult.includes('"retrieval_status":"not_ready"')
    ) {
      return 'running';
    }

    return 'completed';
  }

  // ============================================
  // Image Rendering
  // ============================================

  /**
   * Renders image attachments above a message.
   */
  renderMessageImages(containerEl: HTMLElement, images: ImageAttachment[]): void {
    const imagesEl = containerEl.createDiv({ cls: 'claudian-message-images' });

    for (const image of images) {
      const imageWrapper = imagesEl.createEl('button', {
        cls: 'claudian-message-image',
        attr: {
          'aria-label': `Preview ${image.name}`,
          type: 'button',
        },
      });
      const imgEl = imageWrapper.createEl('img', {
        attr: {
          alt: image.name,
        },
      });

      void this.setImageSrc(imgEl, image);

      imageWrapper.addEventListener('click', event => {
        if (this.isDisposed) return;
        if (!tryOpenNativeMarkdownImage(imagesEl, imgEl, event)) this.showFullImage(image);
      });
    }
  }

  /**
   * Shows full-size image in modal overlay.
   */
  showFullImage(image: ImageAttachment): void {
    if (this.isDisposed) return;
    const ownerDocument = this.messagesEl.ownerDocument ?? window.document;
    this.imagePreviewModal.open(ownerDocument, image);
  }

  showRenderedImage(imageEl: HTMLImageElement): void {
    if (this.isDisposed) return;
    const src = imageEl.currentSrc || imageEl.src;
    if (!src) return;

    const ownerDocument = imageEl.ownerDocument ?? window.document;
    this.imagePreviewModal.openSource(ownerDocument, src, imageEl.alt || 'Image');
  }

  /**
   * Sets image src from attachment data.
   */
  setImageSrc(imgEl: HTMLImageElement, image: ImageAttachment): void {
    const dataUri = `data:${image.mediaType};base64,${image.data}`;
    imgEl.setAttribute('src', dataUri);
  }

  // ============================================
  // Content Rendering
  // ============================================

  private resolveDiagramFenceLanguages(options?: RenderContentOptions): readonly string[] {
    return options?.deferDiagrams ? [] : DIAGRAM_FENCE_LANGUAGES;
  }

  /**
   * Renders markdown content with code block enhancements.
   */
  async renderContent(
    el: HTMLElement,
    markdown: string,
    options?: RenderContentOptions
  ): Promise<void> {
    if (this.isDisposed) return;
    if (options?.settledParagraphEnd) {
      await this.renderStreamingMarkdown(el, markdown, options.settledParagraphEnd, options);
      return;
    }
    if (this.streamingMarkdown.delete(el)) this.releaseContentRenders(el);
    await this.renderWholeMarkdown(el, markdown, options);
  }

  private async renderStreamingMarkdown(
    el: HTMLElement,
    markdown: string,
    settledEnd: number,
    options: RenderContentOptions,
  ): Promise<void> {
    const previous = this.streamingMarkdown.get(el);
    const settledSource = markdown.slice(0, settledEnd);
    const reuse = previous?.tail.parentElement === el
      && settledSource.startsWith(previous.settledSource);
    if (!reuse) {
      if (previous) this.releaseContentRenders(el);
      else this.releaseContentRender(el);
    }
    const tail = reuse ? previous.tail : createDiv({ cls: 'claudian-streaming-markdown-part' });
    const state = { settledSource: reuse ? previous.settledSource : '', tail };
    this.streamingMarkdown.set(el, state);

    const newlySettled = settledSource.slice(state.settledSource.length);
    if (newlySettled.trim()) {
      const settled = el.createDiv({ attr: { hidden: '' } });
      await this.renderWholeMarkdown(settled, newlySettled, undefined, false);
      if (this.isDisposed || this.streamingMarkdown.get(el) !== state || settled.parentElement !== el) {
        this.releaseContentRender(settled);
        settled.remove();
        return;
      }
      if (!this.contentRenders.has(settled)) {
        const failed = settled.querySelector('.claudian-render-error');
        settled.remove();
        if (failed) {
          const { deferMath, deferDiagrams } = options;
          await this.renderContent(el, markdown, { deferMath, deferDiagrams });
        }
        return;
      }

      settled.addClass('claudian-streaming-markdown-part');
      settled.hidden = false;
      if (reuse) el.insertBefore(settled, tail);
      else el.replaceChildren(settled, tail);
    }

    state.settledSource = settledSource;
    const remaining = markdown.slice(settledEnd);
    if (remaining.trim()) {
      await this.renderWholeMarkdown(tail, remaining, options);
    } else {
      this.releaseContentRender(tail);
      tail.empty();
      this.restoreMarkdownViewports(el);
    }
  }

  private async renderWholeMarkdown(
    el: HTMLElement,
    markdown: string,
    options?: RenderContentOptions,
    restoreLayout = true,
  ): Promise<void> {
    this.releaseContentRender(el);
    const scope = new MarkdownRenderScope();
    this.contentRenders.set(el, scope);
    scope.register(() => {
      if (this.contentRenders.get(el) === scope) this.contentRenders.delete(el);
    });
    this.component.addChild(scope);
    scope.load();
    const isCurrent = () => !this.isDisposed
      && !scope.isReleased
      && this.contentRenders.get(el) === scope;
    // Obsidian can still write to its target after this render's scope is released.
    const rendered = el.createDiv();
    rendered.remove();

    try {
      const normalizedMarkdown = normalizeLatexMathDelimiters(markdown);
      const renderMarkdown = options?.deferMath
        ? escapeMathDelimitersForStreaming(normalizedMarkdown)
        : normalizedMarkdown;
      // Escape user-authored HTML first so placeholders like <meta-name> render
      // as plain text. Trusted plugin markup (image embeds) is injected only
      // after this step, otherwise it would be escaped too.
      const safeMarkdown = escapeRawHtmlTags(renderMarkdown);
      // Escaped tag attributes become visible text after the first math pass.
      const visibleMarkdown = options?.deferMath && safeMarkdown !== renderMarkdown
        ? escapeMathDelimitersForStreaming(safeMarkdown) : safeMarkdown;
      const displayOnlyCodeFences = prepareDisplayOnlyCodeFences(visibleMarkdown, {
        diagramLanguages: this.resolveDiagramFenceLanguages(options),
      });
      const markdownWithImages = replaceImageEmbedsWithHtml(
        displayOnlyCodeFences.markdown,
        this.app,
        { mediaFolder: this.plugin.settings.mediaFolder }
      );
      const processedMarkdown = escapeTableWikilinkPipes(markdownWithImages);
      const render = () => MarkdownRenderer.render(this.app, processedMarkdown, rendered, '', scope);
      await (processedMarkdown.includes('$') ? renderWithMathSource(render) : render());
      if (!isCurrent()) return;
      el.replaceChildren(...Array.from(rendered.childNodes));
      await restoreDisplayOnlyCodeFences(el, displayOnlyCodeFences.fences);
      if (!isCurrent()) return;

      const diagramBlocks: Array<{ code: HTMLElement; host: HTMLElement; pre: HTMLElement; header: HTMLElement }> = [];
      // Wrap pre elements and move buttons outside scroll area
      el.querySelectorAll('pre').forEach((pre) => {
        // Skip if already wrapped
        if (pre.parentElement?.classList.contains('claudian-code-wrapper')) return;

        // Create wrapper
        const wrapper = createDiv({ cls: 'claudian-code-wrapper' });
        pre.parentElement?.insertBefore(wrapper, pre);
        wrapper.appendChild(pre);

        const header = wrapper.createDiv({ cls: 'claudian-code-header' });
        wrapper.insertBefore(header, pre);
        const code = pre.querySelector('code');
        const language = Array.from(code?.classList ?? [])
          .find(token => token.startsWith('language-') && token.length > 'language-'.length)
          ?.slice('language-'.length);
        if (language) {
          wrapper.classList.add('has-language');
          header.createSpan({ cls: 'claudian-code-language', text: language });
        }
        const copyLabel = code?.classList.contains(DIAGRAM_SOURCE_CLASS)
          ? t('chat.rendering.copyDiagramSource')
          : language ? `Copy ${language} code` : 'Copy code';
        const copyButton = header.createEl('button', {
          cls: 'claudian-code-copy-btn',
          attr: { type: 'button', 'aria-label': copyLabel },
        });
        setIcon(copyButton, 'copy');
        let feedbackTimeout: { owner: Window; id: number } | null = null;
        copyButton.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          runRendererAction(async () => {
            try {
              const owner = copyButton.ownerDocument.defaultView ?? window;
              await owner.navigator.clipboard.writeText(code?.textContent ?? pre.textContent ?? '');
              if (feedbackTimeout) feedbackTimeout.owner.clearTimeout(feedbackTimeout.id);
              setIcon(copyButton, 'check');
              copyButton.setAttribute('aria-label', t('chat.rendering.copied'));
              feedbackTimeout = { owner, id: owner.setTimeout(() => {
                setIcon(copyButton, 'copy');
                copyButton.setAttribute('aria-label', copyLabel);
                feedbackTimeout = null;
              }, 1500) };
            } catch {
              // Clipboard API may fail in non-secure contexts.
            }
          });
        });
        pre.querySelector('.copy-code-button')?.remove();

        const diagramCode = Array.from(pre.querySelectorAll<HTMLElement>('code'))
          .find((candidate) => candidate.classList.contains(DIAGRAM_SOURCE_CLASS));
        if (diagramCode && pre.parentElement) {
          const host = pre.parentElement.createDiv({ cls: 'claudian-diagram-block' });
          diagramBlocks.push({ code: diagramCode, host, pre, header });
        }
      });

      for (const block of diagramBlocks) {
        if (!isCurrent()) return;
        try {
          await renderMermaidDiagram(block.code.textContent ?? '', block.host);
          if (!isCurrent()) return;
          block.host.parentElement?.classList.add('claudian-diagram-wrapper');
          const toggle = block.header.createEl('button', {
            cls: 'claudian-diagram-toggle',
            attr: { type: 'button', 'data-tooltip-position': 'top' },
          });
          const showSource = (visible: boolean) => {
            block.pre.hidden = !visible;
            block.host.hidden = visible;
            toggle.setAttribute('aria-label', visible ? t('chat.rendering.showDiagram') : t('chat.rendering.showDiagramSource'));
            setIcon(toggle, visible ? 'chart-no-axes-combined' : 'code-xml');
          };
          showSource(false);
          toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            showSource(block.pre.hidden === true);
          });
        } catch {
          block.host.remove();
        }
      }

      el.querySelectorAll('table').forEach((table) => {
        if (table.parentElement?.classList.contains('claudian-table-wrapper')) return;
        const wrapper = createDiv({ cls: 'claudian-table-wrapper' });
        wrapper.setAttribute('tabindex', '0');
        table.parentElement?.insertBefore(wrapper, table);
        wrapper.appendChild(table);
      });

      // Process vault links only when the source can contain file references.
      if (
        isCurrent()
        && (
          processedMarkdown.includes('[[')
          || processedMarkdown.includes('@')
          || processedMarkdown.includes(':codex-file-citation')
        )
      ) {
        processFileLinks(this.app, el);
      }

      if (processedMarkdown.includes('`') && el.closest?.('.claudian-subagent-transcript-messages .claudian-message-assistant')) {
        for (const code of el.querySelectorAll('p > code:last-child')) {
          const path = code.textContent ?? '';
          if (path.length > 40 && /^(?:\/|[A-Za-z]:[\\/])/.test(path) && !code.nextSibling?.textContent?.trim()) {
            code.addClass('claudian-subagent-path');
          }
        }
      }

      if (!isCurrent()) return;
      el.querySelectorAll<HTMLImageElement>('img').forEach((imageEl) => {
        bindImagePreview(imageEl, (image, event) => {
          if (isCurrent() && !tryOpenNativeMarkdownImage(el, image, event)) {
            this.showRenderedImage(image);
          }
        });
      });
    } catch {
      if (!isCurrent()) return;
      this.releaseContentRender(el);
      el.empty();
      el.createDiv({
        cls: 'claudian-render-error',
        text: t('chat.rendering.renderFailed'),
      });
    } finally {
      if (restoreLayout && isCurrent()) this.restoreMarkdownViewports(el);
    }
  }

  private restoreMarkdownViewports(el: HTMLElement): void {
    const contentEl = el.closest<HTMLElement>('.claudian-message-content');
    if (!contentEl || !this.messagesEl.contains(contentEl)) return;
    this.restoreStreamingPhaseViewports(contentEl);
    for (const fold of contentEl.querySelectorAll<HTMLElement>('.claudian-streaming-work-fold')) {
      this.restoreStreamingWorkViewport(fold);
    }
  }

  private releaseContentRender(el: HTMLElement): void {
    const scope = this.contentRenders.get(el);
    if (!scope) return;
    this.contentRenders.delete(el);
    this.component.removeChild(scope);
  }

  private releaseContentRenders(container?: HTMLElement): void {
    if (container) this.streamingMarkdown.delete(container);
    for (const el of this.contentRenders.keys()) {
      if (!container || container === el || container.contains(el)) {
        this.releaseContentRender(el);
      }
    }
  }

  private cleanupRemovedElements(
    removed: HTMLElement,
    observedRoot: HTMLElement,
  ): void {
    for (const viewport of this.activityViewports) {
      if (!observedRoot.contains(viewport.element)) {
        viewport.dispose();
        this.activityViewports.delete(viewport);
      }
    }
    const removedElements = [removed, ...removed.querySelectorAll<HTMLElement>('*')];
    for (const el of removedElements) {
      if (observedRoot.contains(el)) continue;
      const messageId = el.dataset.messageId;
      if (messageId && this.liveMessageEls.get(messageId) === el) {
        this.liveMessageEls.delete(messageId);
      }
      this.streamingMarkdown.delete(el);
      this.releaseContentRender(el);
    }
  }

  private releaseContentRendersOutside(container: HTMLElement): void {
    for (const el of this.contentRenders.keys()) {
      if (!container.contains(el)) this.releaseContentRender(el);
    }
  }

  // ============================================
  // Copy Button
  // ============================================

  /**
   * Adds a copy button to a text block.
   * Button shows clipboard icon on hover, changes to "copied!" on click.
   * @param textEl The rendered text element
   * @param markdown The original markdown content to copy
   */
  addTextCopyButton(textEl: HTMLElement, markdown: string): void {
    const copyBtn = textEl.createEl('button', {
      cls: 'claudian-text-copy-btn',
      attr: {
        'aria-label': t('chat.rendering.copyMessage'),
        type: 'button',
      },
    });
    setIcon(copyBtn, 'copy');

    let feedbackTimeout: { owner: Window; id: number } | null = null;

    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      runRendererAction(async () => {
        const owner = copyBtn.ownerDocument.defaultView ?? window;
        try {
          await owner.navigator.clipboard.writeText(markdown);
        } catch {
          // Clipboard API may fail in non-secure contexts
          return;
        }

        // Clear any pending timeout from rapid clicks
        if (feedbackTimeout) {
          feedbackTimeout.owner.clearTimeout(feedbackTimeout.id);
        }

        // Show "copied!" feedback
        copyBtn.empty();
        copyBtn.setText(t('chat.rendering.copied'));
        copyBtn.setAttribute('aria-label', t('chat.rendering.copied'));
        copyBtn.classList.add('copied');

        feedbackTimeout = { owner, id: owner.setTimeout(() => {
          copyBtn.empty();
          setIcon(copyBtn, 'copy');
          copyBtn.setAttribute('aria-label', t('chat.rendering.copyMessage'));
          copyBtn.classList.remove('copied');
          feedbackTimeout = null;
        }, 1500) };
      });
    });
  }

  refreshActionButtons(msg: ChatMessage, allMessages?: ChatMessage[], index?: number): void {
    this.refreshBranchButtons([msg]);
    if (!msg.userMessageId) return;
    const canRewind = this.isRewindEligible(allMessages, index);
    if (!canRewind) return;
    const msgEl = this.liveMessageEls.get(msg.id);
    if (!msgEl) return;

    if (canRewind && this.rewindCallback && !msgEl.querySelector('.claudian-message-rewind-btn')) {
      this.addRewindButton(msgEl, msg.id);
    }
    this.cleanupLiveMessageEl(msg.id, msgEl, { canRewind, canFork: false });
  }

  refreshBranchButtons(messages: readonly ChatMessage[]): void {
    if (!this.branchActions || !this.getCapabilities().supportsConversationBranches) return;
    const elements = new Map(Array.from(this.messagesEl.querySelectorAll<HTMLElement>('[data-message-id]'))
      .map(element => [element.dataset.messageId, element]));
    for (const message of messages) {
      const element = this.liveMessageEls.get(message.id) ?? elements.get(message.id);
      if (element) this.addBranchButtons(element, message, this.liveMessageEls.has(message.id));
    }
    this.refreshBranchButtonState();
  }

  refreshBranchButtonState(): void {
    this.messagesEl.querySelectorAll<HTMLButtonElement>('[data-branch-action]').forEach(button => {
      this.updateBranchButton(button, button.dataset.branchUnavailable === 'true', button.dataset.branchUnavailableReason ?? '');
    });
  }

  private updateBranchButton(button: HTMLButtonElement, unavailable: boolean, reason: string): void {
    const busy = !!this.branchActions?.isBusy();
    button.disabled = busy || unavailable;
    button.setAttribute('aria-description', busy ? t('chat.branching.busy') : unavailable ? reason : '');
  }

  private addBranchButtons(
    element: HTMLElement,
    message: ChatMessage,
    pendingNativeIdentity = false,
    allMessages?: readonly ChatMessage[],
    index?: number,
  ): void {
    if (!this.branchActions || !this.getCapabilities().supportsConversationBranches
      || message.role !== 'user' || (!message.treeBranches && !pendingNativeIdentity)) return;
    element.querySelectorAll('.claudian-message-branch-btn').forEach(child => child.remove());
    element.querySelectorAll('.claudian-branch-position').forEach(child => child.remove());
    element.querySelectorAll('.claudian-branch-marker').forEach(child => child.remove());
    if (element === this.messagesEl.querySelector('[data-role="user"]')) return;
    const firstUser = allMessages?.find(item => item.role === 'user' && !item.isInterrupt && !item.isRebuiltContext);
    if (firstUser === message || (index === undefined && this.messagesEl.querySelector('[data-role="user"]') === element)) return;
    const toolbar = this.getOrCreateActionsToolbar(element);
    const anchor = toolbar.querySelector('.claudian-user-msg-copy-btn, .claudian-message-timestamp');
    const addButton = (label: string, icon: string, target?: string, unavailable = false, reason = '') => {
      const button = toolbar.createEl('button', { cls: 'claudian-message-branch-btn', attr: {
        type: 'button', 'aria-label': label, 'data-branch-action': 'true',
        'data-branch-unavailable': String(unavailable), 'data-branch-unavailable-reason': reason,
      } });
      this.updateBranchButton(button, unavailable, reason);
      toolbar.insertBefore(button, anchor);
      setIcon(button, icon);
      button.addEventListener('click', event => {
        event.stopPropagation();
        if (this.branchActions?.isBusy() || unavailable) return;
        runRendererAction(() => this.branchActions!.navigate(message.id, target));
      });
    };
    const branches = message.treeBranches ?? [];
    const branchIndex = message.userMessageId ? branches.indexOf(message.userMessageId) : -1;
    if (branches.length > 1 && branchIndex >= 0 && this.getUserMessagePresentation(message).body.trim()) {
      element.classList.add('claudian-message-branched');
      const marker = element.querySelector('.claudian-message-content')?.createSpan({
        cls: 'claudian-branch-marker', attr: { 'aria-hidden': 'true' },
      });
      if (marker) setIcon(marker, 'git-branch');
      addButton(t('chat.branching.previous'), 'chevron-left', branches[branchIndex - 1], branchIndex === 0, t('chat.branching.noPrevious'));
      const position = toolbar.createSpan({ cls: 'claudian-branch-position', text: `${branchIndex + 1}/${branches.length}` });
      position.setAttribute('role', 'status');
      position.setAttribute('aria-label', t('chat.branching.position', { index: branchIndex + 1, count: branches.length }));
      toolbar.insertBefore(position, anchor);
      addButton(t('chat.branching.next'), 'chevron-right', branches[branchIndex + 1], branchIndex === branches.length - 1, t('chat.branching.noNext'));
    }
    addButton(t('chat.branching.fromPrompt'), 'git-branch', undefined, !message.userMessageId,
      t('chat.errors.branchAfterSave'));
  }

  private cleanupLiveMessageEl(
    msgId: string,
    msgEl: HTMLElement,
    expectedActions: { canRewind: boolean; canFork: boolean },
  ): void {
    const needsRewind = expectedActions.canRewind
      && this.rewindCallback
      && !msgEl.querySelector('.claudian-message-rewind-btn');
    const needsFork = expectedActions.canFork
      && this.forkCallback
      && !msgEl.querySelector('.claudian-message-fork-btn');
    if (!needsRewind && !needsFork) {
      this.liveMessageEls.delete(msgId);
    }
  }

  private getOrCreateActionsToolbar(msgEl: HTMLElement): HTMLElement {
    return getOrCreateMessageActionRow(msgEl);
  }

  private addUserCopyButton(msgEl: HTMLElement, content: string): void {
    const toolbar = this.getOrCreateActionsToolbar(msgEl);
    const copyBtn = toolbar.createEl('button', {
      cls: 'claudian-user-msg-copy-btn',
      attr: { type: 'button' },
    });
    setIcon(copyBtn, 'copy');
    copyBtn.setAttribute('aria-label', t('chat.rendering.copyMessage'));

    let feedbackTimeout: { owner: Window; id: number } | null = null;

    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      runRendererAction(async () => {
        const owner = copyBtn.ownerDocument.defaultView ?? window;
        try {
          await owner.navigator.clipboard.writeText(content);
        } catch {
          return;
        }
        if (feedbackTimeout) feedbackTimeout.owner.clearTimeout(feedbackTimeout.id);
        copyBtn.empty();
        copyBtn.setText(t('chat.rendering.copied'));
        copyBtn.setAttribute('aria-label', t('chat.rendering.copied'));
        copyBtn.classList.add('copied');
        feedbackTimeout = { owner, id: owner.setTimeout(() => {
          copyBtn.empty();
          setIcon(copyBtn, 'copy');
          copyBtn.setAttribute('aria-label', t('chat.rendering.copyMessage'));
          copyBtn.classList.remove('copied');
          feedbackTimeout = null;
        }, 1500) };
      });
    });
  }

  private addRewindButton(msgEl: HTMLElement, messageId: string): void {
    if (!this.getCapabilities().supportsRewind) return;
    const toolbar = this.getOrCreateActionsToolbar(msgEl);
    const btn = toolbar.createEl('button', {
      cls: 'claudian-message-rewind-btn',
      attr: { type: 'button' },
    });
    if (toolbar.firstChild !== btn) toolbar.insertBefore(btn, toolbar.firstChild);
    setIcon(btn, 'rotate-ccw');
    btn.setAttribute('aria-label', t('chat.rewind.ariaLabel'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.getCapabilities().rewindConversationOnly) {
        this.requestRewind(messageId, 'conversation');
      } else {
        this.showRewindMenu(e, messageId, btn);
      }
    });
  }

  private showRewindMenu(
    event: MouseEvent,
    messageId: string,
    anchor: HTMLButtonElement,
  ): void {
    const menu = new Menu();
    this.addRewindMenuItem(menu, messageId, 'conversation');
    this.addRewindMenuItem(menu, messageId, 'code-and-conversation');
    // Keyboard activation has no pointer coordinates; anchor the menu to the
    // button rect instead so the menu is reachable without a mouse.
    if (event.detail > 0) {
      menu.showAtMouseEvent(event);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchor.ownerDocument);
  }

  private addRewindMenuItem(menu: Menu, messageId: string, mode: ChatRewindMode): void {
    menu.addItem((item) => {
      item
        .setTitle(
          mode === 'conversation'
            ? t('chat.rewind.menuConversationOnly')
            : t('chat.rewind.menuCodeAndConversation')
        )
        .setIcon(mode === 'conversation' ? 'message-square' : 'rotate-ccw')
        .onClick(() => this.requestRewind(messageId, mode));
    });
  }

  private requestRewind(messageId: string, mode: ChatRewindMode): void {
    runRendererAction(async () => {
      try {
        await this.rewindCallback?.(messageId, mode);
      } catch (err) {
        new Notice(t('chat.rewind.failed', { error: err instanceof Error ? err.message : 'Unknown error' }));
      }
    });
  }

  private addForkButton(msgEl: HTMLElement, messageId: string): void {
    if (!this.getCapabilities().supportsFork) return;
    const toolbar = this.getOrCreateActionsToolbar(msgEl);
    const btn = toolbar.createEl('button', {
      cls: 'claudian-message-fork-btn',
      attr: { type: 'button' },
    });
    if (toolbar.firstChild !== btn) toolbar.insertBefore(btn, toolbar.firstChild);
    setIcon(btn, 'git-fork');
    btn.setAttribute('aria-label', t('chat.fork.ariaLabel'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      runRendererAction(async () => {
        try {
          await this.forkCallback?.(messageId);
        } catch (err) {
          new Notice(t('chat.fork.failed', { error: err instanceof Error ? err.message : 'Unknown error' }));
        }
      });
    });
  }

  // ============================================
  // Utilities
  // ============================================

  /** Scrolls messages container to bottom. */
  scrollToBottom(): void {
    this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
  }

  #scrollToBottomOnceLaidOut(): void {
    this.#cancelLayoutScroll();
    this.scrollToBottom();
    if (this.messagesEl.clientHeight > 0) return;

    const Observer = this.messagesEl.ownerDocument?.defaultView?.ResizeObserver;
    if (!Observer) return;
    const observer = new Observer(() => {
      if (this.messagesEl.clientHeight === 0) return;
      this.#cancelLayoutScroll();
      this.scrollToBottom();
    });
    this.#pendingLayoutScroll = observer;
    observer.observe(this.messagesEl);
  }

  #cancelLayoutScroll(): void {
    this.#pendingLayoutScroll?.disconnect();
    this.#pendingLayoutScroll = null;
  }

  private canAutoFollow(): boolean {
    return (this.plugin.settings.enableAutoScroll ?? true) && (this.shouldAutoFollow?.() ?? true);
  }

  /** Scrolls to bottom if already near bottom (within threshold). */
  scrollToBottomIfNeeded(threshold = 100): void {
    if (!this.canAutoFollow()) return;
    const { scrollTop, scrollHeight, clientHeight } = this.messagesEl;
    const isNearBottom = scrollHeight - scrollTop - clientHeight < threshold;
    if (isNearBottom) {
      window.requestAnimationFrame(() => {
        if (!this.canAutoFollow()) return;
        followTranscript(this.messagesEl);
      });
    }
  }

}

/** Keep mixed Chinese activity counts scannable; other locales use their native conjunctions. */
function formatActivitySummary(segments: readonly string[]): string {
  if (segments.length <= 1) return segments[0] ?? '';
  if (getLocale().startsWith('zh')) return segments.join(' · ');
  const [leading, ...rest] = segments;
  const list = new Intl.ListFormat(getLocale(), { style: 'long', type: 'conjunction' });
  return list.format([leading, ...rest.map(lowercaseLeading)]);
}

/** Mid-sentence segments follow the leading one, so cased languages read naturally. */
function lowercaseLeading(value: string): string {
  return value.charAt(0).toLowerCase() + value.slice(1);
}

/** Rounds before splitting so 119.96s displays as "2m 0s", not "1m 60s". */
function formatTurnDuration(durationMs: number): string {
  const tenths = Math.round(durationMs / 100);
  const seconds = `${(tenths % 600) / 10}s`;
  return tenths < 600 ? seconds : `${Math.floor(tenths / 600)}m ${seconds}`;
}
