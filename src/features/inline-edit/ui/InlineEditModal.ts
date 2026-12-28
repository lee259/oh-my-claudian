import { type Range, StateEffect, StateField, type Text } from '@codemirror/state';
import type { DecorationSet } from '@codemirror/view';
import { Decoration, EditorView, WidgetType } from '@codemirror/view';
import type { App, Component, Editor, EventRef, MarkdownView } from 'obsidian';
import { Notice, setIcon } from 'obsidian';

import { getEnabledProviderForModel } from '@/core/providers/modelRouting';
import { t } from '@/i18n/i18n';

import { createCatalogCommandDiscoveryStore } from '../../../core/providers/commands/catalogCommandDiscovery';
import { getHiddenProviderCommandSet } from '../../../core/providers/commands/hiddenCommands';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import { type InlineEditMode, type InlineEditService, type ProviderId } from '../../../core/providers/types';
import { OH_MY_CLAUDIAN_ROOT_CLASS } from '../../../core/types/chat';
import { showSelectionHighlight } from '../../../shared/components/SelectionHighlight';
import { SlashCommandDropdown } from '../../../shared/components/SlashCommandDropdown';
import { MentionDropdownController } from '../../../shared/mention/MentionDropdownController';
import { VaultMentionDataProvider } from '../../../shared/mention/VaultMentionDataProvider';
import {
  createExternalContextLookupGetter,
  findBestMentionLookupMatch,
  isMentionStart,
  normalizeForPlatformLookup,
  normalizeMentionPath,
  resolveExternalMentionAtIndex,
} from '../../../utils/contextMentionResolver';
import { type CursorContext, getEditorView } from '../../../utils/editor';
import { buildExternalContextDisplayEntries } from '../../../utils/externalContext';
import { externalContextScanner } from '../../../utils/externalContextScanner';
import { normalizeInsertionText } from '../../../utils/inlineEdit';
import type { FeatureHost } from '../../FeatureHost';
import { renderInlineEditMarkdownPreview } from './inlineEditMarkdownPreview';
import { buildMarkdownDiffDocuments, computeMarkdownDiff, type DiffOp, diffOpsEqual } from './markdownLineDiff';
import { highlightRenderedTextChanges } from './renderedTextDiff';

type InlineEditHost = FeatureHost & Component;

export type InlineEditContext =
  | { mode: 'selection'; selectedText: string }
  | { mode: 'cursor'; cursorContext: CursorContext };

const showInlineEdit = StateEffect.define<{
  inputPos: number;
  selFrom: number;
  selTo: number;
  widget: InlineEditSession;
  isInbetween?: boolean;
}>();
const showDiff = StateEffect.define<{
  from: number;
  to: number;
  diffOps: DiffOp[];
  previewPos: number;
  widget: InlineEditSession;
}>();
const showInsertion = StateEffect.define<{
  diffOps: DiffOp[];
  previewPos: number;
  widget: InlineEditSession;
}>();
const moveInlineEditAbove = StateEffect.define<number>();
const hideInlineEdit = StateEffect.define<null>();

let activeController: InlineEditSession | null = null;

function rejectActiveController(): boolean {
  const controller = activeController;
  if (!controller) return false;
  controller.reject();
  return true;
}

class InputWidget extends WidgetType {
  constructor(private controller: InlineEditSession) {
    super();
  }
  toDOM(): HTMLElement {
    return this.controller.createInputDOM();
  }
  eq(): boolean {
    return false;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

class MarkdownDiffWidget extends WidgetType {
  constructor(private diffOps: DiffOp[], private controller: InlineEditSession) {
    super();
  }
  toDOM(): HTMLElement {
    return this.controller.createDiffPreviewDOM(this.diffOps);
  }
  eq(other: MarkdownDiffWidget): boolean {
    return diffOpsEqual(this.diffOps, other.diffOps);
  }
  ignoreEvent(): boolean {
    return true;
  }
}

export function buildInlineEditInputDecorations(options: {
  doc: Text;
  inputPos: number;
  isInbetween?: boolean;
  widget: WidgetType;
}): DecorationSet {
  // Decoration.set(..., true) sorts line and widget decorations by CodeMirror's
  // internal range ordering, including equal-position block widgets at line start.
  const isInbetween = options.isInbetween ?? false;
  const lineStart = options.doc.lineAt(options.inputPos).from;
  return Decoration.set([
    Decoration.line({
      class: 'claudian-inline-input-line',
    }).range(lineStart),
    Decoration.widget({
      widget: options.widget,
      block: !isInbetween,
      side: isInbetween ? 1 : -1,
    }).range(options.inputPos),
  ], true);
}

function getWidgetSpec(decoration: Decoration) {
  return decoration.spec as { widget?: WidgetType; block?: boolean; side?: number };
}

/** Block widgets, because an inline one still sorts inside a block replacement that starts where it stands. */
function moveWidgetsAboveLine(deco: DecorationSet, lineStart: number): DecorationSet {
  const moved: Range<Decoration>[] = [];
  for (const cursor = deco.iter(); cursor.value; cursor.next()) {
    const { block, side, widget } = getWidgetSpec(cursor.value);
    if (widget) moved.push(Decoration.widget({ widget, block: true, side: block ? side : -1 }).range(lineStart));
  }
  return deco.update({ filter: (_from, _to, value) => !getWidgetSpec(value).widget, add: moved, sort: true });
}

/**
 * Live Preview replaces a formula, callout or diagram with its rendering once focus leaves the note for the
 * instruction. That drops every widget inside the block, so keep the edit above it.
 */
const keepInlineEditVisible = EditorView.updateListener.of(({ state, view }) => {
  const deco = state.field(inlineEditField, false);
  if (!deco) return;
  let widgetPos: number | null = null;
  for (const cursor = deco.iter(); cursor.value && widgetPos === null; cursor.next()) {
    if (getWidgetSpec(cursor.value).widget) widgetPos = cursor.from;
  }
  if (widgetPos === null) return;
  const pos = widgetPos;
  let visiblePos = pos;
  for (const source of state.facet(EditorView.decorations)) {
    // Only directly provided sets can replace line breaks or whole blocks; view plugins supply functions.
    if (typeof source === 'function') continue;
    source.between(pos, pos, (from, to, value) => {
      if (value.point && from < pos && to >= pos) visiblePos = Math.min(visiblePos, from);
    });
  }
  if (visiblePos < pos) view.dispatch({ effects: moveInlineEditAbove.of(visiblePos) });
});

const inlineEditField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (deco, tr) => {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(showInlineEdit)) {
        // Block above line for selection/inline mode, inline widget for inbetween mode
        deco = buildInlineEditInputDecorations({
          doc: tr.state.doc,
          inputPos: e.value.inputPos,
          isInbetween: e.value.isInbetween,
          widget: new InputWidget(e.value.widget),
        });
      } else if (e.is(showDiff)) {
        deco = Decoration.set([
          Decoration.widget({
            widget: new MarkdownDiffWidget(e.value.diffOps, e.value.widget),
            block: true,
            side: -1,
          }).range(e.value.previewPos),
          Decoration.replace({}).range(e.value.from, e.value.to),
        ], true);
      } else if (e.is(showInsertion)) {
        deco = Decoration.set([
          Decoration.widget({
            widget: new MarkdownDiffWidget(e.value.diffOps, e.value.widget),
            block: true,
            side: -1,
          }).range(e.value.previewPos),
        ], true);
      } else if (e.is(moveInlineEditAbove)) {
        deco = moveWidgetsAboveLine(deco, tr.state.doc.lineAt(e.value).from);
      } else if (e.is(hideInlineEdit)) {
        deco = Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => [EditorView.decorations.from(f), keepInlineEditVisible],
});

const installedEditors = new WeakSet<EditorView>();

function getDiffBlockClass(type: DiffOp['type']): string {
  switch (type) {
    case 'delete':
      return 'claudian-diff-del';
    case 'insert':
      return 'claudian-diff-ins';
    default:
      return 'claudian-diff-equal';
  }
}


/** The edit mode, not the wrapper the model chose, decides how a proposal is applied. */
export function resolveInlineEditProposal(
  mode: InlineEditMode,
  editedText?: string,
  insertedText?: string,
): { kind: 'replacement' | 'insertion'; text: string } | null {
  const text = editedText ?? insertedText;
  if (text === undefined) return null;
  return mode === 'cursor' ? { kind: 'insertion', text } : { kind: 'replacement', text };
}

export type InlineEditDecision = 'accept' | 'edit' | 'reject' | 'chat';

export interface InlineEditChatHandoff {
  instruction: string;
  selectedText?: string;
}

export interface InlineEditResult {
  decision: InlineEditDecision;
  editedText?: string;
  chatHandoff?: InlineEditChatHandoff;
}

interface InlineEditSourceSnapshot {
  doc: Text;
  from: number;
  text: string;
  to: number;
}

interface InlineEditProviderContext {
  explicitDraft?: boolean;
  modelOverride?: string;
  providerId: ProviderId;
}

function resolveInlineEditProviderContext(plugin: InlineEditHost): InlineEditProviderContext | null {
  const active = plugin.getActiveModelSelection?.();
  if (active?.explicitDraft && active.model) {
    if (getEnabledProviderForModel(active.model, plugin.settings) !== active.providerId) return null;
    return { providerId: active.providerId, modelOverride: active.model, explicitDraft: true };
  }
  if (active && ProviderRegistry.isEnabled(active.providerId, plugin.settings)) {
    return { providerId: active.providerId, modelOverride: active.model ?? undefined };
  }
  return { providerId: ProviderRegistry.resolveSettingsProviderId(plugin.settings) };
}

export class InlineEditModal {
  private controller: InlineEditSession | null = null;

  constructor(
    private app: App,
    private plugin: InlineEditHost,
    private editor: Editor,
    private view: MarkdownView,
    private editContext: InlineEditContext,
    private notePath: string,
    private getExternalContexts: () => string[] = () => []
  ) {}

  async openAndWait(): Promise<InlineEditResult> {
    if (rejectActiveController()) {
      return { decision: 'reject' };
    }

    // Use the editor/view provided by Obsidian's editorCallback.
    // This avoids timing issues during leaf/view transitions (e.g., navigating via Search in the same tab).
    let editor = this.editor;
    let editorView = getEditorView(editor);

    // Fallback: in rare cases Obsidian may re-initialize the editor between callback and modal open.
    if (!editorView) {
      editor = this.view.editor;
      editorView = getEditorView(editor);
    }

    if (!editorView) {
      new Notice(t('inlineEdit.editorUnavailable'));
      return { decision: 'reject' };
    }

    const sourceDoc = editorView.state?.doc;
    const sourceAnchor = editorView.state?.selection?.main.anchor;
    const sourceHead = editorView.state?.selection?.main.head;
    const providerContext = resolveInlineEditProviderContext(this.plugin);
    if (!providerContext) {
      new Notice(t('chat.modelPicker.chooseModelTitle'));
      return { decision: 'reject' };
    }
    try {
      await ProviderWorkspaceRegistry.ensureInitialized(
        this.plugin.providerHost,
        providerContext.providerId,
        'inline-edit',
      );
      if (providerContext.explicitDraft && providerContext.modelOverride &&
          getEnabledProviderForModel(providerContext.modelOverride, this.plugin.settings) !== providerContext.providerId) {
        new Notice(t('chat.modelPicker.chooseModelTitle'));
        return { decision: 'reject' };
      }
    } catch {
      new Notice(t('inlineEdit.providerFailed', { provider: providerContext.providerId }));
      return { decision: 'reject' };
    }

    if (rejectActiveController()) {
      return { decision: 'reject' };
    }

    if (editorView.state?.doc !== sourceDoc
      || editorView.state?.selection?.main.anchor !== sourceAnchor
      || editorView.state?.selection?.main.head !== sourceHead) {
      new Notice(t('inlineEdit.sourceChanged'));
      return { decision: 'reject' };
    }

    return new Promise((resolve) => {
      this.controller = new InlineEditSession(
        this.app,
        this.plugin,
        editorView,
        editor,
        this.editContext,
        this.notePath,
        this.getExternalContexts,
        resolve,
        providerContext,
      );
      activeController = this.controller;
      this.controller.show();
    });
  }
}

export class InlineEditSession {
  private inputEl: HTMLInputElement | null = null;
  private spinnerEl: HTMLElement | null = null;
  private promoteButton: HTMLButtonElement | null = null;
  private lastInstruction = '';
  private agentReplyEl: HTMLElement | null = null;
  private containerEl: HTMLElement | null = null;
  private acceptButton: HTMLButtonElement | null = null;
  private editedText: string | null = null;
  private insertedText: string | null = null;
  private selFrom = 0;
  private selTo = 0;
  private selectedText: string;
  private startLine: number = 0; // 1-indexed
  private mode: InlineEditMode;
  private cursorContext: CursorContext | null = null;
  private inlineEditService: InlineEditService;
  private escHandler: ((e: KeyboardEvent) => void) | null = null;
  private hideSelectionHighlight: (() => void) | null = null;
  private selectionListener: ((e: Event) => void) | null = null;
  private isConversing = false;
  private resolvedProviderId: ProviderId;
  private slashCommandDropdown: SlashCommandDropdown | null = null;
  private mentionDropdown: MentionDropdownController | null = null;
  private dropdownHost: HTMLElement | null = null;
  private mentionDataProvider: VaultMentionDataProvider;
  private vaultEventRefs: EventRef[] = [];
  private agentReplyRenderVersion = 0;
  private sourceSnapshot: InlineEditSourceSnapshot | null = null;
  private settled = false;
  private generation = 0;

  constructor(
    private app: App,
    private plugin: InlineEditHost,
    private editorView: EditorView,
    private editor: Editor,
    editContext: InlineEditContext,
    private notePath: string,
    private getExternalContexts: () => string[],
    private resolve: (result: InlineEditResult) => void,
    providerContext?: InlineEditProviderContext,
  ) {
    const resolvedProviderContext = providerContext ?? resolveInlineEditProviderContext(plugin);
    if (!resolvedProviderContext) throw new Error(t('chat.modelPicker.chooseModelTitle'));
    const providerId = resolvedProviderContext.providerId;
    this.inlineEditService = ProviderRegistry.createInlineEditService(
      plugin.providerHost,
      providerId,
    );
    this.inlineEditService.setModelOverride?.(resolvedProviderContext.modelOverride);
    this.resolvedProviderId = providerId;
    this.mentionDataProvider = new VaultMentionDataProvider(this.app, {
      onFileLoadError: () => {
        new Notice(t('inlineEdit.filesUnavailable'));
      },
    });
    this.mode = editContext.mode;
    if (editContext.mode === 'cursor') {
      this.cursorContext = editContext.cursorContext;
      this.selectedText = '';
    } else {
      this.selectedText = editContext.selectedText;
    }

    this.updatePositionsFromEditor();
  }

  getOwnerDocument(): Document {
    return this.editorView.dom.ownerDocument ?? window.document;
  }

  private updatePositionsFromEditor() {
    const doc = this.editorView.state.doc;

    if (this.mode === 'cursor') {
      const ctx = this.cursorContext as CursorContext;
      const line = doc.line(ctx.line + 1);
      this.selFrom = line.from + ctx.column;
      this.selTo = this.selFrom;
    } else {
      const from = this.editor.getCursor('from');
      const to = this.editor.getCursor('to');
      const fromLine = doc.line(from.line + 1);
      const toLine = doc.line(to.line + 1);
      this.selFrom = fromLine.from + from.ch;
      this.selTo = toLine.from + to.ch;
      this.selectedText = this.editor.getSelection() || this.selectedText;
      this.startLine = from.line + 1; // 1-indexed
    }
  }

  show() {
    this.subscribeMentionCacheEvents();

    if (!installedEditors.has(this.editorView)) {
      this.editorView.dispatch({
        effects: StateEffect.appendConfig.of(inlineEditField),
      });
      installedEditors.add(this.editorView);
    }

    this.updateHighlight();

    if (this.mode === 'selection') {
      this.attachSelectionListeners();
    }

    // !e.isComposing: skip during IME composition (Chinese, Japanese, Korean, etc.)
    this.escHandler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && this.isKeyboardEventInContext(e)) {
        this.reject();
      }
    };
    this.getOwnerDocument().addEventListener('keydown', this.escHandler);
  }

  private updateHighlight() {
    const doc = this.editorView.state.doc;
    const line = doc.lineAt(this.selFrom);
    const isInbetween = this.mode === 'cursor' && this.cursorContext?.isInbetween;

    this.editorView.dispatch({
      effects: showInlineEdit.of({
        inputPos: isInbetween ? this.selFrom : line.from,
        selFrom: this.selFrom,
        selTo: this.selTo,
        widget: this,
        isInbetween,
      }),
    });
    this.updateSelectionHighlight();
  }

  private updateSelectionHighlight(): void {
    if (this.mode === 'selection' && this.selFrom !== this.selTo) {
      this.hideSelectionHighlight = showSelectionHighlight(this.editorView, this.selFrom, this.selTo);
    } else {
      this.hideSelectionHighlight?.();
      this.hideSelectionHighlight = null;
    }
  }

  private attachSelectionListeners() {
    this.removeSelectionListeners();
    this.selectionListener = (e: Event) => {
      const target = e.target as Node | null;
      if (target && this.inputEl && (target === this.inputEl || this.inputEl.contains(target))) {
        return;
      }
      const prevFrom = this.selFrom;
      const prevTo = this.selTo;
      const newSelection = this.editor.getSelection();
      if (newSelection && newSelection.length > 0) {
        this.updatePositionsFromEditor();
        if (prevFrom !== this.selFrom || prevTo !== this.selTo) {
          this.updateHighlight();
        }
      }
    };
    this.editorView.dom.addEventListener('mouseup', this.selectionListener);
    this.editorView.dom.addEventListener('keyup', this.selectionListener);
  }

  createInputDOM(): HTMLElement {
    const ownerDocument = this.getOwnerDocument();
    const container = createDiv({ cls: 'claudian-inline-input-container' });
    this.containerEl = container;

    this.agentReplyEl = container.createDiv({ cls: 'claudian-inline-agent-reply claudian-hidden' });

    const inputWrap = container.createDiv({ cls: 'claudian-inline-input-wrap' });

    const inputEl = inputWrap.createEl('input', {
      cls: 'claudian-inline-input',
      attr: {
        type: 'text',
        placeholder: this.mode === 'cursor' ? t('inlineEdit.insert') : t('inlineEdit.edit'),
        spellcheck: 'false',
      },
    });
    this.inputEl = inputEl;

    this.spinnerEl = inputWrap.createDiv({ cls: 'claudian-inline-spinner claudian-hidden' });
    const promoteButton = inputWrap.createEl('button', {
      cls: 'claudian-inline-promote-btn',
      attr: {
        type: 'button',
        'aria-label': t('commands.openChat'),
        'data-tooltip-position': 'top',
      },
    });
    setIcon(promoteButton, 'panel-right-open');
    promoteButton.addEventListener('click', (event: MouseEvent) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      this.promoteToChat();
    });
    this.promoteButton = promoteButton;

    const inlineCatalog = ProviderWorkspaceRegistry.getCommandCatalog(this.resolvedProviderId);
    // Keep fixed panels outside the editor's clipping and inside the plugin's CSS scope.
    const dropdownHost = this.dropdownHost ??= ownerDocument.body.createDiv({
      cls: `${OH_MY_CLAUDIAN_ROOT_CLASS} omc-root`,
    });
    this.slashCommandDropdown?.destroy();
    this.mentionDropdown?.destroy();
    this.slashCommandDropdown = new SlashCommandDropdown(
      dropdownHost,
      inputEl,
      {
        onSelect: () => {},
        onHide: () => {},
      },
      {
        fixed: true,
        includeBuiltIns: false,
        providerId: this.resolvedProviderId,
        hiddenCommands: getHiddenProviderCommandSet(this.plugin.settings, this.resolvedProviderId),
        ...(inlineCatalog ? {
          providerConfig: inlineCatalog.getDropdownConfig(),
          providerDiscovery: createCatalogCommandDiscoveryStore(inlineCatalog),
        } : {}),
      }
    );

    this.mentionDropdown = new MentionDropdownController(
      dropdownHost,
      inputEl,
      {
        // Inline-edit resolves @mentions at send time from input text.
        onMcpMentionChange: () => {},
        getMentionedMcpServers: () => new Set(),
        setMentionedMcpServers: () => false,
        addMentionedMcpServer: () => {},
        getExternalContexts: this.getExternalContexts,
        getCachedVaultFolders: () => this.mentionDataProvider.getCachedVaultFolders(),
        getCachedVaultFiles: () => this.mentionDataProvider.getCachedVaultFiles(),
        getFolderRecencies: () => this.mentionDataProvider.getFolderRecencies(),
      },
      { fixed: true }
    );

    inputEl.addEventListener('keydown', (e) => this.handleKeydown(e));
    inputEl.addEventListener('input', () => this.mentionDropdown?.handleInputChange());

    window.setTimeout(() => inputEl.focus(), 50);
    return container;
  }

  createDiffPreviewDOM(diffOps: DiffOp[]): HTMLElement {
    const previewEl = createDiv({ cls: 'claudian-inline-diff-preview' });

    if (this.containerEl) previewEl.appendChild(this.containerEl);
    const bodyEl = previewEl.createDiv({ cls: 'claudian-inline-diff-preview-body markdown-rendered' });

    const actionsEl = previewEl.createDiv({ cls: 'claudian-inline-preview-actions' });
    actionsEl.setAttribute('role', 'toolbar');
    actionsEl.setAttribute('aria-label', t('inlineEdit.actions'));
    actionsEl.appendChild(this.createPreviewActionButton('Reject', 'reject', () => this.reject()));
    const revising = this.acceptButton?.disabled ?? false;
    this.acceptButton = this.createPreviewActionButton('Accept', 'accept', () => this.accept());
    this.acceptButton.disabled = revising;
    actionsEl.appendChild(this.acceptButton);

    void this.renderMarkdownDiffPreview(bodyEl, diffOps);
    return previewEl;
  }

  private createPreviewActionButton(
    label: string,
    variant: 'accept' | 'reject',
    onClick: () => void
  ): HTMLButtonElement {
    const button = createEl('button', {
      cls: `claudian-inline-preview-action ${variant}`,
      text: label,
      attr: {
        type: 'button',
        'aria-label': `${label} inline edit`,
        title: variant === 'accept' ? t('inlineEdit.accept') : t('inlineEdit.reject'),
      },
    });
    button.addEventListener('click', (event: MouseEvent) => {
      event.preventDefault?.();
      event.stopPropagation?.();
      onClick();
    });
    return button;
  }

  private async renderMarkdownPreview(container: HTMLElement, markdown: string): Promise<void> {
    await renderInlineEditMarkdownPreview({
      app: this.app,
      component: this.plugin,
      container,
      markdown,
      sourcePath: this.notePath,
      mediaFolder: this.plugin.settings?.mediaFolder ?? '',
    });
  }

  private async renderMarkdownDiffPreview(container: HTMLElement, diffOps: DiffOp[]): Promise<void> {
    container.empty();
    const rendered = new Map<DiffOp['type'], HTMLElement>();
    for (const document of buildMarkdownDiffDocuments(diffOps)) {
      if (!document.markdown) continue;

      const opEl = container.createDiv({ cls: `claudian-diff-block ${getDiffBlockClass(document.type)}` });
      await this.renderMarkdownPreview(opEl, document.markdown);
      rendered.set(document.type, opEl);
    }
    const deleted = rendered.get('delete'), inserted = rendered.get('insert');
    if (deleted && inserted) {
      highlightRenderedTextChanges(deleted, inserted);
    }
  }

  private replaceRenderedPreview(target: HTMLElement, rendered: HTMLElement): void {
    target.empty();

    if (rendered.childNodes) {
      for (const child of Array.from(rendered.childNodes)) {
        target.appendChild(child);
      }
      return;
    }

    for (const child of Array.from(rendered.children)) {
      target.appendChild(child);
    }
  }

  private get hasProposal(): boolean {
    return this.editedText !== null || this.insertedText !== null;
  }

  private async generate(): Promise<void> {
    if (this.settled || !this.inputEl || this.inputEl.disabled || !this.spinnerEl) return;
    const userMessage = this.inputEl.value.trim();
    if (!userMessage) return;
    const generation = ++this.generation;

    if (this.hasProposal && !this.isSourceUnchanged()) {
      this.rejectStaleSource();
      return;
    }
    if (this.acceptButton) this.acceptButton.disabled = true;
    const sourceDoc = this.editorView.state.doc;
    this.sourceSnapshot = {
      doc: sourceDoc,
      from: this.selFrom,
      text: this.getDocumentSlice(sourceDoc, this.selFrom, this.selTo),
      to: this.selTo,
    };

    // Slash commands are passed directly to SDK for handling

    this.removeSelectionListeners();

    this.lastInstruction = userMessage;
    this.inputEl.disabled = true;
    this.promoteButton?.addClass('claudian-hidden');
    this.spinnerEl.removeClass('claudian-hidden');

    const contextFiles = this.resolveContextFilesFromMessage(userMessage);

    let result;
    try {
      if (this.isConversing) {
        result = await this.inlineEditService.continueConversation(userMessage, contextFiles);
      } else {
        if (this.mode === 'cursor') {
          result = await this.inlineEditService.editText({
            mode: 'cursor',
            instruction: userMessage,
            notePath: this.notePath,
            cursorContext: this.cursorContext as CursorContext,
            contextFiles,
          });
        } else {
          const lineCount = this.selectedText.split(/\r?\n/).length;
          result = await this.inlineEditService.editText({
            mode: 'selection',
            instruction: userMessage,
            notePath: this.notePath,
            selectedText: this.selectedText,
            startLine: this.startLine,
            lineCount,
            contextFiles,
          });
        }
      }
    } catch (error) {
      if (this.isGenerationActive(generation)) {
        this.handleError(error instanceof Error ? error.message : t('inlineEdit.retry'));
      }
      return;
    } finally {
      if (this.isGenerationActive(generation)) {
        this.spinnerEl?.addClass('claudian-hidden');
        if (this.inputEl?.disabled) {
          this.promoteButton?.addClass('claudian-hidden');
        } else {
          this.promoteButton?.removeClass('claudian-hidden');
        }
        if (this.acceptButton) this.acceptButton.disabled = false;
      }
    }

    if (!this.isGenerationActive(generation)) {
      return;
    }
    if (!this.isSourceUnchanged()) {
      this.rejectStaleSource();
      return;
    }

    if (result.success) {
      const proposal = resolveInlineEditProposal(this.mode, result.editedText, result.insertedText);
      if (proposal) {
        this.isConversing = true;
        this.inputEl.disabled = false;
        this.inputEl.value = '';
        this.inputEl.placeholder = t('inlineEdit.revise');
        this.agentReplyRenderVersion++;
        this.agentReplyEl?.addClass('claudian-hidden');
        this.containerEl?.classList.remove('has-agent-reply');
        if (proposal.kind === 'insertion') {
          this.insertedText = proposal.text;
          this.showInsertionInPlace();
        } else {
          this.editedText = proposal.text;
          this.showDiffInPlace();
        }
        this.inputEl.focus();
      } else if (result.clarification) {
        this.showAgentReply(result.clarification);
        this.isConversing = true;
        this.inputEl.disabled = false;
        this.inputEl.value = '';
        this.inputEl.placeholder = t(this.hasProposal ? 'inlineEdit.revise' : 'inlineEdit.reply');
        this.inputEl.focus();
      } else {
        this.handleError(t('inlineEdit.noResponse'));
      }
    } else {
      if (result.resetRequired) {
        this.isConversing = false;
        this.inlineEditService.resetConversation();
      }
      this.handleError(result.error || t('inlineEdit.retry'));
    }
  }

  private showAgentReply(message: string) {
    if (!this.agentReplyEl || !this.containerEl) return;
    const replyEl = this.agentReplyEl;
    const renderVersion = ++this.agentReplyRenderVersion;
    const renderedEl = this.agentReplyEl.createDiv();

    replyEl.removeClass('claudian-hidden');
    replyEl.empty();
    void this.renderMarkdownPreview(renderedEl, message).then(() => {
      if (renderVersion !== this.agentReplyRenderVersion || replyEl !== this.agentReplyEl) {
        return;
      }
      this.replaceRenderedPreview(replyEl, renderedEl);
    });
    this.containerEl.classList.add('has-agent-reply');
  }

  private handleError(errorMessage: string) {
    if (!this.inputEl) return;
    this.inputEl.disabled = false;
    this.inputEl.placeholder = errorMessage;
    new Notice(errorMessage);
    if (this.acceptButton) {
      if (!this.isConversing) {
        this.inputEl.disabled = true;
        this.promoteButton?.addClass('claudian-hidden');
        this.acceptButton.focus();
        return;
      }
    } else {
      this.updatePositionsFromEditor();
      if (this.mode === 'selection') {
        this.attachSelectionListeners();
      }
    }
    this.inputEl.focus();
  }

  private showDiffInPlace() {
    if (this.editedText === null) return;

    this.hideSelectionHighlight?.();
    this.hideSelectionHighlight = null;

    const diffOps = computeMarkdownDiff(this.selectedText, this.editedText);
    const previewPos = this.editorView.state.doc.lineAt(this.selFrom).from;

    this.editorView.dispatch({
      effects: showDiff.of({
        from: this.selFrom,
        to: this.selTo,
        diffOps,
        previewPos,
        widget: this,
      }),
    });

    this.installAcceptRejectHandler();
  }

  private showInsertionInPlace() {
    if (this.insertedText === null) return;

    this.hideSelectionHighlight?.();
    this.hideSelectionHighlight = null;

    const trimmedText = normalizeInsertionText(this.insertedText);
    this.insertedText = trimmedText;

    const diffOps: DiffOp[] = [{ type: 'insert', text: trimmedText }];
    const previewPos = this.editorView.state.doc.lineAt(this.selFrom).from;

    this.editorView.dispatch({
      effects: showInsertion.of({
        diffOps,
        previewPos,
        widget: this,
      }),
    });

    this.installAcceptRejectHandler();
  }

  private installAcceptRejectHandler() {
    if (this.escHandler) {
      this.getOwnerDocument().removeEventListener('keydown', this.escHandler);
    }
    this.escHandler = (e: KeyboardEvent) => {
      if (!this.isKeyboardEventInContext(e)) {
        return;
      }
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        this.reject();
      } else if (e.key === 'Enter' && !e.isComposing && !e.defaultPrevented
        && e.target !== this.inputEl && (e.target as HTMLElement)?.tagName !== 'BUTTON') {
        e.preventDefault();
        e.stopPropagation();
        this.accept();
      }
    };
    this.getOwnerDocument().addEventListener('keydown', this.escHandler);
  }

  accept() {
    if (this.settled || this.acceptButton?.disabled) {
      return;
    }
    const textToInsert = this.editedText ?? this.insertedText;
    if (textToInsert !== null) {
      if (!this.isSourceUnchanged()) {
        this.rejectStaleSource();
        return;
      }
      // Convert CM6 positions back to Obsidian Editor positions
      const doc = this.editorView.state.doc;
      const fromLine = doc.lineAt(this.selFrom);
      const toLine = doc.lineAt(this.selTo);
      const from = { line: fromLine.number - 1, ch: this.selFrom - fromLine.from };
      const to = { line: toLine.number - 1, ch: this.selTo - toLine.from };

      this.settled = true;
      this.cleanup();
      this.editor.replaceRange(textToInsert, from, to);
      this.focusEditor();
      this.resolve({ decision: 'accept', editedText: textToInsert });
    } else {
      this.settled = true;
      this.cleanup();
      this.resolve({ decision: 'reject' });
    }
  }

  reject() {
    if (this.settled) {
      return;
    }
    this.settled = true;
    this.cleanup();
    this.focusEditor();
    this.resolve({ decision: 'reject' });
  }

  private promoteToChat(): void {
    if (this.settled || !this.inputEl || this.inputEl.disabled) return;
    if (this.sourceSnapshot && !this.isSourceUnchanged()) {
      this.rejectStaleSource();
      return;
    }
    const instruction = this.inputEl.value.trim() || this.lastInstruction;
    const selectedText = this.mode === 'selection' && this.selectedText ? this.selectedText : undefined;
    this.settled = true;
    this.cleanup();
    this.resolve({
      decision: 'chat',
      chatHandoff: {
        instruction,
        ...(selectedText ? { selectedText } : {}),
      },
    });
  }

  private removeSelectionListeners() {
    if (this.selectionListener) {
      this.editorView.dom.removeEventListener('mouseup', this.selectionListener);
      this.editorView.dom.removeEventListener('keyup', this.selectionListener);
      this.selectionListener = null;
    }
  }

  private subscribeMentionCacheEvents(): void {
    if (this.vaultEventRefs.length > 0) return;
    const vault = this.app.vault;
    const markStructureDirty = () => {
      this.mentionDataProvider.markFilesDirty();
      this.mentionDataProvider.markFoldersDirty();
    };
    this.vaultEventRefs = [
      vault.on('create', markStructureDirty),
      vault.on('delete', markStructureDirty),
      vault.on('rename', markStructureDirty),
      vault.on('modify', () => this.mentionDataProvider.markFilesDirty()),
    ];
  }

  private releaseMentionCacheEvents(): void {
    if (this.vaultEventRefs.length === 0) return;
    for (const ref of this.vaultEventRefs) this.app.vault.offref(ref);
    this.vaultEventRefs = [];
  }

  private cleanup() {
    this.releaseMentionCacheEvents();
    this.generation += 1;
    this.inlineEditService.cancel();
    this.inlineEditService.resetConversation();
    this.isConversing = false;
    this.removeSelectionListeners();
    if (this.escHandler) {
      this.getOwnerDocument().removeEventListener('keydown', this.escHandler);
    }
    this.slashCommandDropdown?.destroy();
    this.slashCommandDropdown = null;

    this.mentionDropdown?.destroy();
    this.mentionDropdown = null;
    this.dropdownHost?.remove();
    this.dropdownHost = null;

    if (activeController === this) {
      activeController = null;
    }
    this.editorView.dispatch({
      effects: hideInlineEdit.of(null),
    });
    this.hideSelectionHighlight?.();
    this.hideSelectionHighlight = null;
  }

  private isSourceUnchanged(): boolean {
    const snapshot = this.sourceSnapshot;
    if (!snapshot) {
      return false;
    }

    const currentDoc = this.editorView.state.doc;
    const currentLength = typeof currentDoc.length === 'number'
      ? currentDoc.length
      : Number.POSITIVE_INFINITY;
    return currentDoc === snapshot.doc
      && snapshot.from >= 0
      && snapshot.to >= snapshot.from
      && snapshot.to <= currentLength
      && this.getDocumentSlice(currentDoc, snapshot.from, snapshot.to) === snapshot.text;
  }

  private isGenerationActive(generation: number): boolean {
    return !this.settled && generation === this.generation;
  }

  private rejectStaleSource(): void {
    if (this.settled) {
      return;
    }
    new Notice(t('inlineEdit.sourceChanged'));
    this.settled = true;
    this.cleanup();
    this.focusEditor();
    this.resolve({ decision: 'reject' });
  }

  private getDocumentSlice(doc: Text, from: number, to: number): string {
    const documentWithSlice = doc as Text & { sliceString?: (start: number, end: number) => string };
    if (typeof documentWithSlice.sliceString === 'function') {
      return documentWithSlice.sliceString(from, to);
    }
    return from === this.selFrom && to === this.selTo ? this.selectedText : '';
  }

  private isKeyboardEventInContext(event: KeyboardEvent): boolean {
    const target = event.target as Node | null;
    if (!target) {
      return false;
    }
    return target === this.containerEl
      || this.containerEl?.contains(target) === true
      || target === this.editorView.dom
      || this.editorView.dom.contains(target);
  }

  private focusEditor(): void {
    const editorView = this.editorView as EditorView & { focus?: () => void };
    if (typeof editorView.focus === 'function') {
      editorView.focus();
    }
  }

  private handleKeydown(e: KeyboardEvent) {
    if (this.mentionDropdown?.handleKeydown(e)) {
      // An Escape that closed the mention menu ends there instead of also rejecting the edit.
      if (e.key === 'Escape') e.stopPropagation();
      return;
    }

    if (this.slashCommandDropdown?.handleKeydown(e)) {
      if (e.key === 'Escape') e.stopPropagation();
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      if (this.hasProposal && !this.inputEl?.value.trim()) this.accept();
      else void this.generate();
    }
  }

  private buildVaultPathLookup(): Map<string, string> {
    const pathLookup = new Map<string, string>();
    for (const file of this.mentionDataProvider.getCachedVaultFiles()) {
      // Normalize only the match key. Filesystem resolution would probe every vault file.
      const lookupKey = normalizeForPlatformLookup(normalizeMentionPath(file.path));
      if (lookupKey && !pathLookup.has(lookupKey)) pathLookup.set(lookupKey, file.path);
    }
    return pathLookup;
  }

  private resolveContextFilesFromMessage(message: string): string[] {
    if (!message.includes('@')) return [];

    let pathLookup: Map<string, string> | undefined;
    const resolved = new Set<string>();
    const externalEntries = buildExternalContextDisplayEntries(this.getExternalContexts())
      .sort((a, b) => b.displayNameLower.length - a.displayNameLower.length);
    const getExternalLookup = createExternalContextLookupGetter(
      contextRoot => externalContextScanner.scanPaths([contextRoot])
    );

    for (let index = 0; index < message.length; index++) {
      if (!isMentionStart(message, index)) continue;

      const externalMatch = resolveExternalMentionAtIndex(
        message, index, externalEntries, getExternalLookup
      );
      if (externalMatch) {
        resolved.add(externalMatch.resolvedPath);
        index = externalMatch.endIndex - 1;
        continue;
      }

      pathLookup ??= this.buildVaultPathLookup();
      const vaultMatch = findBestMentionLookupMatch(
        message, index + 1, pathLookup, normalizeMentionPath, normalizeForPlatformLookup
      );
      if (vaultMatch) {
        resolved.add(vaultMatch.resolvedPath);
        index = vaultMatch.endIndex - 1;
      }
    }

    return [...resolved];
  }

}
