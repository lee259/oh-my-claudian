import { setIcon } from 'obsidian';

import { getToolIcon } from '../../../core/tools/toolIcons';
import { TOOL_SUBAGENT } from '../../../core/tools/toolNames';
import type { SubagentInfo, SubagentProgress, ToolCallInfo } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { formatDurationMmSs } from '../../../utils/date';
import type { FileReference } from '../../../utils/FileReference';
import { OPEN_SUBAGENT_TRANSCRIPT_EVENT, type OpenSubagentTranscriptDetail } from '../OpenSubagentTranscriptEvent';
import { setupCollapsible } from './collapsible';
import {
  canExpandToolCall,
  getToolFilePath,
  getToolLabel,
  getToolName,
  getToolSummary,
  makeFileSummaryInteractive,
  renderExpandedContent,
  setToolIcon,
  syncToolDisclosure,
  truncateText,
} from './ToolCallRenderer';

export interface SubagentRenderOptions {
  onOpenFile?: (fileReference: FileReference) => void;
  onStateCreated?: (state: SubagentState | AsyncSubagentState) => void;
}

interface SubagentToolView {
  collapseState: { isExpanded: boolean };
  currentToolCall: ToolCallInfo;
  wrapperEl: HTMLElement;
  nameEl: HTMLElement;
  summaryEl: HTMLElement;
  statusEl: HTMLElement;
  contentEl: HTMLElement;
}

interface SubagentSection {
  wrapperEl: HTMLElement;
  bodyEl: HTMLElement;
}

export interface SubagentState {
  wrapperEl: HTMLElement;
  contentEl: HTMLElement;
  headerEl: HTMLElement;
  labelEl: HTMLElement;
  resultSummaryEl: HTMLElement;
  statusTextEl: HTMLElement;
  statusEl: HTMLElement;
  progressEl: HTMLElement | null;
  progress?: SubagentProgress;
  promptSectionEl: HTMLElement;
  promptBodyEl: HTMLElement;
  toolsContainerEl: HTMLElement;
  resultSectionEl: HTMLElement | null;
  resultBodyEl: HTMLElement | null;
  toolElements: Map<string, SubagentToolView>;
  info: SubagentInfo;
  onOpenFile?: (fileReference: FileReference) => void;
}

const SUBAGENT_TOOL_STATUS_ICONS: Partial<Record<ToolCallInfo['status'], string>> = {
  completed: 'check',
  error: 'x',
  blocked: 'shield-off',
  cancelled: 'x',
};

const RESULT_SUMMARY_MAX_LENGTH = 120;

function summarizeResult(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= RESULT_SUMMARY_MAX_LENGTH) return normalized;
  return `${normalized.slice(0, RESULT_SUMMARY_MAX_LENGTH - 1).trimEnd()}…`;
}

function updateResultSummary(summaryEl: HTMLElement, result: string): void {
  const summary = summarizeResult(result);
  summaryEl.setText(summary);
  summaryEl.toggleClass('claudian-hidden', summary.length === 0);
  if (summary.length > 0) {
    summaryEl.setAttribute('title', summary);
  } else {
    summaryEl.removeAttribute('title');
  }
}

function extractTaskDescription(input: Record<string, unknown>): string {
  return (input.description as string) || t('chat.subagent.task');
}

function extractTaskPrompt(input: Record<string, unknown>): string {
  return (input.prompt as string) || '';
}

function truncateDescription(description: string, maxLength = 40): string {
  return truncateText(description, maxLength);
}

function createSection(parentEl: HTMLElement, title: string, bodyClass?: string): SubagentSection {
  const wrapperEl = parentEl.createDiv({ cls: 'claudian-subagent-section' });

  const headerEl = wrapperEl.createDiv({ cls: 'claudian-subagent-section-header' });
  headerEl.setAttribute('tabindex', '0');
  headerEl.setAttribute('role', 'button');

  const titleEl = headerEl.createDiv({ cls: 'claudian-subagent-section-title' });
  titleEl.setText(title);

  const bodyEl = wrapperEl.createDiv({ cls: 'claudian-subagent-section-body' });
  if (bodyClass) bodyEl.addClass(bodyClass);

  const state = { isExpanded: false };
  setupCollapsible(wrapperEl, headerEl, bodyEl, state, {
    baseAriaLabel: title,
  });

  return { wrapperEl, bodyEl };
}

function setPromptText(promptBodyEl: HTMLElement, prompt: string): void {
  promptBodyEl.empty();
  const textEl = promptBodyEl.createDiv({ cls: 'claudian-subagent-prompt-text' });
  textEl.setText(prompt || t('chat.subagent.noPrompt'));
}

function updateTaskLabel(header: HTMLElement, info: SubagentInfo, background: boolean): void {
  const { description } = info;
  const label = background
    ? t('chat.subagent.backgroundHeader', { description, status: getAsyncStatusLabel(info.asyncStatus) })
    : t('chat.subagent.header', { description, status: t(`chat.toolStatus.${info.status}`) });
  const expanded = header.getAttribute('aria-expanded') === 'true';
  header.setAttribute('aria-label', t(expanded ? 'chat.rendering.collapse' : 'chat.rendering.expand', { label }));
}

function updateSyncHeaderAria(state: SubagentState): void {
  updateTaskLabel(state.headerEl, state.info, false);
  state.statusEl.setAttribute('aria-label', t('chat.bangBash.statusLabel', { status: t(`chat.toolStatus.${state.info.status}`) }));
}

function renderSubagentToolContent(contentEl: HTMLElement, toolCall: ToolCallInfo): void {
  contentEl.empty();

  if (!toolCall.result && toolCall.status === 'running') {
    const emptyEl = contentEl.createDiv({ cls: 'claudian-subagent-tool-empty' });
    emptyEl.setText(t('chat.rendering.running'));
    return;
  }

  renderExpandedContent(contentEl, toolCall.name, toolCall.result, toolCall.input);
}

function setSubagentToolStatus(view: SubagentToolView, status: ToolCallInfo['status']): void {
  view.statusEl.className = 'claudian-subagent-tool-status';
  view.statusEl.addClass(`status-${status}`);
  view.statusEl.empty();
  view.statusEl.setAttribute('aria-label', t('chat.bangBash.statusLabel', { status: status === 'cancelled' ? t('chat.rendering.interrupted') : t(`chat.toolStatus.${status}`) }));

  const statusIcon = SUBAGENT_TOOL_STATUS_ICONS[status];
  if (statusIcon) {
    setIcon(view.statusEl, statusIcon);
  }
}

function updateSubagentToolView(view: SubagentToolView, toolCall: ToolCallInfo): void {
  for (const status of ['running', 'completed', 'error', 'blocked', 'cancelled']) {
    view.wrapperEl.toggleClass(`claudian-subagent-tool-${status}`, toolCall.status === status);
  }
  const header = view.wrapperEl.querySelector<HTMLElement>('.claudian-subagent-tool-header');
  if (header) syncToolDisclosure(view.wrapperEl, header, view.contentEl, toolCall);
  if (!canExpandToolCall(toolCall)) view.collapseState.isExpanded = false;
  view.nameEl.setText(getToolName(toolCall.name, toolCall.input, toolCall.presentation));
  view.summaryEl.setText(getToolSummary(toolCall.name, toolCall.input, toolCall.presentation));
  setSubagentToolStatus(view, toolCall.status);
  view.currentToolCall = toolCall;
  if (view.collapseState.isExpanded && canExpandToolCall(toolCall)) {
    renderSubagentToolContent(view.contentEl, toolCall);
  }
}

function createSubagentToolView(
  parentEl: HTMLElement,
  toolCall: ToolCallInfo,
  onOpenFile?: (fileReference: FileReference) => void,
): SubagentToolView {
  const wrapperEl = parentEl.createDiv({
    cls: `claudian-subagent-tool-item claudian-subagent-tool-${toolCall.status}`,
  });
  wrapperEl.dataset.toolId = toolCall.id;

  const headerEl = wrapperEl.createDiv({ cls: 'claudian-subagent-tool-header' });
  headerEl.setAttribute('tabindex', '0');
  headerEl.setAttribute('role', 'button');

  const iconEl = headerEl.createDiv({ cls: 'claudian-subagent-tool-icon' });
  iconEl.setAttribute('aria-hidden', 'true');
  setToolIcon(iconEl, toolCall.name);

  const nameEl = headerEl.createDiv({ cls: 'claudian-subagent-tool-name' });
  const summaryEl = headerEl.createDiv({ cls: 'claudian-subagent-tool-summary' });
  const statusEl = headerEl.createDiv({ cls: 'claudian-subagent-tool-status' });
  makeFileSummaryInteractive(summaryEl, getToolFilePath(toolCall), onOpenFile);

  const contentEl = wrapperEl.createDiv({ cls: 'claudian-subagent-tool-content' });

  const collapseState = { isExpanded: toolCall.isExpanded ?? false };
  const view: SubagentToolView = {
    collapseState,
    currentToolCall: toolCall,
    wrapperEl,
    nameEl,
    summaryEl,
    statusEl,
    contentEl,
  };
  setupCollapsible(wrapperEl, headerEl, contentEl, collapseState, {
    initiallyExpanded: canExpandToolCall(toolCall) && (toolCall.isExpanded ?? false),
    canToggle: () => wrapperEl.hasClass('claudian-tool-call--expandable'),
    onToggle: expanded => {
      view.currentToolCall.isExpanded = expanded;
      if (expanded) renderSubagentToolContent(contentEl, view.currentToolCall);
    },
    baseAriaLabel: getToolLabel(toolCall.name, toolCall.input),
  });
  updateSubagentToolView(view, toolCall);

  return view;
}

function ensureResultSection(state: SubagentState): SubagentSection {
  if (state.resultSectionEl && state.resultBodyEl) {
    return { wrapperEl: state.resultSectionEl, bodyEl: state.resultBodyEl };
  }

  const section = createSection(state.contentEl, t('chat.subagent.result'), 'claudian-subagent-result-body');
  section.wrapperEl.addClass('claudian-subagent-section-result');
  state.resultSectionEl = section.wrapperEl;
  state.resultBodyEl = section.bodyEl;
  return section;
}

function setResultText(state: SubagentState, text: string): void {
  const section = ensureResultSection(state);
  section.bodyEl.empty();
  const resultEl = section.bodyEl.createDiv({ cls: 'claudian-subagent-result-output' });
  resultEl.setText(text);
}

function hydrateSyncSubagentStateFromStored(state: SubagentState, subagent: SubagentInfo): void {
  state.info.description = subagent.description;
  state.info.prompt = subagent.prompt;
  state.info.mode = subagent.mode;
  state.info.status = subagent.status;
  state.info.result = subagent.result;

  state.labelEl.setText(truncateDescription(subagent.description));
  setPromptText(state.promptBodyEl, subagent.prompt || '');

  for (const originalToolCall of subagent.toolCalls) {
    const toolCall: ToolCallInfo = {
      ...originalToolCall,
      input: { ...originalToolCall.input },
    };
    addSubagentToolCall(state, toolCall);
    if (toolCall.status !== 'running' || toolCall.result) {
      updateSubagentToolResult(state, toolCall.id, toolCall);
    }
  }

  if (subagent.status === 'completed' || subagent.status === 'error') {
    const fallback = subagent.status === 'error' ? t('chat.rendering.errorResult') : t('chat.rendering.done');
    finalizeSubagentBlock(state, subagent.result || fallback, subagent.status === 'error');
  } else {
    state.statusEl.className = 'claudian-subagent-status status-running';
    state.statusEl.empty();
    updateSyncHeaderAria(state);
  }
}

export function createSubagentBlock(
  parentEl: HTMLElement,
  taskToolId: string,
  taskInput: Record<string, unknown>,
  options: SubagentRenderOptions = {},
): SubagentState {
  const description = extractTaskDescription(taskInput);
  const prompt = extractTaskPrompt(taskInput);

  const info: SubagentInfo = {
    id: taskToolId,
    description,
    prompt,
    status: 'running',
    toolCalls: [],
    isExpanded: false,
  };

  const wrapperEl = parentEl.createDiv({ cls: 'claudian-subagent-list' });
  wrapperEl.dataset.subagentId = taskToolId;

  const headerEl = wrapperEl.createDiv({ cls: 'claudian-subagent-header' });
  headerEl.setAttribute('tabindex', '0');
  headerEl.setAttribute('role', 'button');

  const iconEl = headerEl.createDiv({ cls: 'claudian-subagent-icon' });
  iconEl.setAttribute('aria-hidden', 'true');
  setIcon(iconEl, getToolIcon(TOOL_SUBAGENT));

  const labelEl = headerEl.createDiv({ cls: 'claudian-subagent-label' });
  labelEl.setText(truncateDescription(description));

  const resultSummaryEl = headerEl.createDiv({
    cls: 'claudian-subagent-result-summary claudian-hidden',
  });

  const statusTextEl = headerEl.createDiv({ cls: 'claudian-subagent-status-text' });
  statusTextEl.setText(t('chat.history.running'));

  const statusEl = headerEl.createDiv({ cls: 'claudian-subagent-status status-running' });
  statusEl.setAttribute('aria-label', t('chat.bangBash.statusLabel', { status: t('chat.toolStatus.running') }));

  const contentEl = wrapperEl.createDiv({ cls: 'claudian-subagent-content' });

  const promptSection = createSection(contentEl, t('common.prompt'), 'claudian-subagent-prompt-body');
  promptSection.wrapperEl.addClass('claudian-subagent-section-prompt');
  setPromptText(promptSection.bodyEl, prompt);

  const toolsContainerEl = contentEl.createDiv({ cls: 'claudian-subagent-tools' });

  setupCollapsible(wrapperEl, headerEl, contentEl, info, {
    onToggle: () => updateTaskLabel(headerEl, info, false),
  });

  const state: SubagentState = {
    wrapperEl,
    contentEl,
    headerEl,
    labelEl,
    resultSummaryEl,
    statusTextEl,
    statusEl,
    progressEl: null,
    promptSectionEl: promptSection.wrapperEl,
    promptBodyEl: promptSection.bodyEl,
    toolsContainerEl,
    resultSectionEl: null,
    resultBodyEl: null,
    toolElements: new Map<string, SubagentToolView>(),
    onOpenFile: options.onOpenFile,
    info,
  };

  updateSyncHeaderAria(state);
  return state;
}

export function addSubagentToolCall(
  state: SubagentState,
  toolCall: ToolCallInfo
): void {
  const existingIndex = state.info.toolCalls.findIndex(tc => tc.id === toolCall.id);
  if (existingIndex >= 0) {
    const existingToolCall = state.info.toolCalls[existingIndex];
    const mergedToolCall: ToolCallInfo = {
      ...existingToolCall,
      ...toolCall,
      input: {
        ...existingToolCall.input,
        ...toolCall.input,
      },
      result: toolCall.result ?? existingToolCall.result,
      isExpanded: toolCall.isExpanded ?? existingToolCall.isExpanded,
    };

    state.info.toolCalls[existingIndex] = mergedToolCall;

    const existingView = state.toolElements.get(toolCall.id);
    if (existingView) {
      updateSubagentToolView(existingView, mergedToolCall);
    }

    updateSyncHeaderAria(state);
    return;
  }

  state.info.toolCalls.push(toolCall);

  const toolView = createSubagentToolView(state.toolsContainerEl, toolCall, state.onOpenFile);
  state.toolElements.set(toolCall.id, toolView);

  updateSyncHeaderAria(state);
}

export function updateSubagentToolResult(
  state: SubagentState,
  toolId: string,
  toolCall: ToolCallInfo
): void {
  const idx = state.info.toolCalls.findIndex(tc => tc.id === toolId);
  if (idx !== -1) {
    state.info.toolCalls[idx] = toolCall;
  }

  const toolView = state.toolElements.get(toolId);
  if (!toolView) {
    return;
  }

  updateSubagentToolView(toolView, toolCall);
}

export function finalizeSubagentBlock(
  state: SubagentState,
  result: string,
  isError: boolean
): void {
  clearSubagentProgress(state);
  state.info.status = isError ? 'error' : 'completed';
  state.info.result = result;

  state.labelEl.setText(truncateDescription(state.info.description));

  state.statusEl.className = 'claudian-subagent-status';
  state.statusEl.addClass(`status-${state.info.status}`);
  state.statusEl.empty();
  state.statusTextEl.setText(isError ? t('common.error') : t('chat.subagentTranscript.completedLabel'));
  if (state.info.status === 'completed') {
    setIcon(state.statusEl, 'check');
    state.wrapperEl.removeClass('error');
    state.wrapperEl.addClass('done');
  } else {
    setIcon(state.statusEl, 'x');
    state.wrapperEl.removeClass('done');
    state.wrapperEl.addClass('error');
  }

  const finalText = result?.trim() ? result : (isError ? t('chat.rendering.errorResult') : t('chat.rendering.done'));
  setResultText(state, finalText);
  updateResultSummary(state.resultSummaryEl, finalText);

  updateSyncHeaderAria(state);
}

export function renderStoredSubagent(
  parentEl: HTMLElement,
  subagent: SubagentInfo,
  options: SubagentRenderOptions = {},
): HTMLElement {
  const state = createSubagentBlock(parentEl, subagent.id, {
    description: subagent.description,
    prompt: subagent.prompt,
  }, options);

  hydrateSyncSubagentStateFromStored(state, subagent);
  options.onStateCreated?.(state);
  return state.wrapperEl;
}

export interface AsyncSubagentState {
  wrapperEl: HTMLElement;
  contentEl: HTMLElement;
  headerRowEl: HTMLElement;
  headerEl: HTMLElement;
  labelEl: HTMLElement;
  resultSummaryEl: HTMLElement;
  progressEl: HTMLElement | null;
  progress?: SubagentProgress;
  statusTextEl: HTMLElement;  // Running / Completed / Error / Orphaned
  statusEl: HTMLElement;
  openTranscriptBtnEl?: HTMLElement | null;
  info: SubagentInfo;
  onOpenFile?: (fileReference: FileReference) => void;
}

/**
 * Adds (or returns) an "open full conversation" button to an async card header.
 * The button is a sibling of the collapse toggle inside the header row, so the
 * toggle button never nests another interactive control.
 */
function ensureOpenTranscriptButton(state: AsyncSubagentState): HTMLElement | null {
  if (state.openTranscriptBtnEl) return state.openTranscriptBtnEl;
  const btnEl = createOpenTranscriptButton(state.headerRowEl, state.wrapperEl, state.info);
  state.openTranscriptBtnEl = btnEl;
  return btnEl;
}

function createOpenTranscriptButton(
  containerEl: HTMLElement,
  wrapperEl: HTMLElement,
  info: SubagentInfo,
): HTMLElement | null {
  if (!info.agentId) return null;

  const btnEl = containerEl.createDiv({ cls: 'claudian-subagent-open-transcript' });
  btnEl.setAttribute('aria-label', t('chat.subagent.openConversation', { description: truncateDescription(info.description) }));
  btnEl.setAttribute('role', 'button');
  btnEl.setAttribute('tabindex', '0');
  setIcon(btnEl, 'external-link');

  const dispatchOpen = () => {
    const status = (['running', 'completed', 'error', 'orphaned'] as const)
      .find(candidate => wrapperEl.hasClass(candidate));
    const detail: OpenSubagentTranscriptDetail = {
      taskToolId: info.id,
      agentId: info.agentId,
      description: info.description,
      status,
    };
    wrapperEl.dispatchEvent(new CustomEvent(OPEN_SUBAGENT_TRANSCRIPT_EVENT, {
      bubbles: true,
      detail,
    }));
  };

  btnEl.addEventListener('click', (event: Event) => {
    event.stopPropagation();
    event.preventDefault?.();
    dispatchOpen();
  });
  btnEl.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault?.();
      event.stopPropagation();
      dispatchOpen();
    }
  });

  return btnEl;
}

function setAsyncWrapperStatus(wrapperEl: HTMLElement, status: string): void {
  const classes = ['pending', 'running', 'awaiting', 'completed', 'error', 'orphaned', 'async'];
  classes.forEach(cls => wrapperEl.removeClass(cls));
  wrapperEl.addClass('async');
  wrapperEl.addClass(status);
}

function setAsyncRunningIcon(statusEl: HTMLElement, ariaStatus: string): void {
  statusEl.className = 'claudian-subagent-status status-running';
  statusEl.empty();
  statusEl.setAttribute('aria-label', t('chat.bangBash.statusLabel', { status: ariaStatus === 'running' ? t('chat.toolStatus.running') : getAsyncStatusLabel(ariaStatus) }));
  setIcon(statusEl, 'loader-2');
}

function getAsyncDisplayStatus(asyncStatus: string | undefined): 'running' | 'completed' | 'error' | 'orphaned' {
  switch (asyncStatus) {
    case 'completed': return 'completed';
    case 'error': return 'error';
    case 'orphaned': return 'orphaned';
    default: return 'running';
  }
}

/**
 * Async card status label, shared by the visible status text and the
 * screen-reader label. Localized through the transcript status keys so the
 * async card and the transcript overlay describe the same status in the same
 * words.
 */
function getAsyncStatusLabel(asyncStatus: string | undefined): string {
  switch (asyncStatus) {
    case 'pending': return t('chat.subagentTranscript.pendingLabel');
    case 'completed': return t('chat.subagentTranscript.completedLabel');
    case 'error': return t('chat.subagentTranscript.errorLabel');
    case 'orphaned': return t('chat.subagentTranscript.orphanedLabel');
    default: return t('chat.subagentTranscript.runningLabel');
  }
}

function updateAsyncLabel(state: AsyncSubagentState): void {
  state.labelEl.setText(truncateDescription(state.info.description));

  updateTaskLabel(state.headerEl, state.info, true);
}

interface AsyncContentSections {
  toolsContainerEl: HTMLElement;
  toolViews: Map<string, SubagentToolView>;
  resultBodyEl: HTMLElement | null;
  resultOutputEl: HTMLElement | null;
  onOpenFile?: (fileReference: FileReference) => void;
}

/**
 * Per-content-element async card sections. Keyed by the async card's content
 * element so repeated status publishes reconcile in place instead of tearing
 * down and rebuilding the whole card (prompt + every tool view + result).
 */
const asyncContentSections = new WeakMap<HTMLElement, AsyncContentSections>();

function getOrCreateAsyncContentSections(
  contentEl: HTMLElement,
  subagent: SubagentInfo,
  onOpenFile?: (fileReference: FileReference) => void,
): AsyncContentSections {
  const existing = asyncContentSections.get(contentEl);
  if (existing) return existing;

  contentEl.empty();

  const promptSection = createSection(contentEl, t('common.prompt'), 'claudian-subagent-prompt-body');
  promptSection.wrapperEl.addClass('claudian-subagent-section-prompt');
  setPromptText(promptSection.bodyEl, subagent.prompt || '');

  const toolsContainerEl = contentEl.createDiv({ cls: 'claudian-subagent-tools' });
  const sections: AsyncContentSections = {
    toolsContainerEl,
    toolViews: new Map(),
    resultBodyEl: null,
    resultOutputEl: null,
    onOpenFile,
  };
  asyncContentSections.set(contentEl, sections);
  return sections;
}

function updateAsyncToolViews(sections: AsyncContentSections, subagent: SubagentInfo): void {
  const currentIds = new Set<string>();
  for (const toolCall of subagent.toolCalls) {
    currentIds.add(toolCall.id);
    const existing = sections.toolViews.get(toolCall.id);
    if (existing) updateSubagentToolView(existing, toolCall);
    else sections.toolViews.set(toolCall.id, createSubagentToolView(sections.toolsContainerEl, toolCall, sections.onOpenFile));
  }
  for (const [id, view] of sections.toolViews) {
    if (currentIds.has(id)) continue;
    view.wrapperEl.remove();
    sections.toolViews.delete(id);
  }
}

function ensureAsyncResultSection(contentEl: HTMLElement, sections: AsyncContentSections): HTMLElement {
  if (!sections.resultBodyEl) {
    const resultSection = createSection(contentEl, t('chat.subagent.result'), 'claudian-subagent-result-body');
    resultSection.wrapperEl.addClass('claudian-subagent-section-result');
    sections.resultBodyEl = resultSection.bodyEl;
  }
  if (!sections.resultOutputEl) {
    sections.resultOutputEl = sections.resultBodyEl.createDiv({ cls: 'claudian-subagent-result-output' });
  }
  return sections.resultOutputEl;
}

function renderAsyncContentLikeSync(
  contentEl: HTMLElement,
  subagent: SubagentInfo,
  displayStatus: 'running' | 'completed' | 'error' | 'orphaned',
  onOpenFile?: (fileReference: FileReference) => void,
): void {
  const sections = getOrCreateAsyncContentSections(contentEl, subagent, onOpenFile);
  updateAsyncToolViews(sections, subagent);

  if (displayStatus === 'running') {
    return;
  }

  const resultEl = ensureAsyncResultSection(contentEl, sections);

  if (displayStatus === 'orphaned') {
    resultEl.setText((!subagent.result || subagent.result === 'Conversation ended before task completed') ? t('chat.subagent.orphaned') : subagent.result);
    return;
  }

  const fallback = displayStatus === 'error' ? t('chat.rendering.errorResult') : t('chat.rendering.done');
  const finalText = subagent.result?.trim() ? subagent.result : fallback;
  resultEl.setText(finalText);
}

/**
 * Create an async subagent block for a background Agent tool call.
 * Expandable to show the task prompt. Collapsed by default.
 *
 * The transcript entry button must not nest inside the collapsible toggle
 * button (interactive content inside interactive content is invalid ARIA), so
 * the header is split: a plain flex row holds the toggle button and, once the
 * provider agent id is known, the transcript button as siblings.
 */
export function createAsyncSubagentBlock(
  parentEl: HTMLElement,
  taskToolId: string,
  taskInput: Record<string, unknown>,
  options: SubagentRenderOptions = {},
): AsyncSubagentState {
  const description = (taskInput.description as string) || t('chat.subagent.background');
  const prompt = (taskInput.prompt as string) || '';

  const info: SubagentInfo = {
    id: taskToolId,
    description,
    prompt,
    mode: 'async',
    status: 'running',
    toolCalls: [],
    isExpanded: false,
    asyncStatus: 'pending',
  };

  const wrapperEl = parentEl.createDiv({ cls: 'claudian-subagent-list' });
  setAsyncWrapperStatus(wrapperEl, 'pending');
  wrapperEl.dataset.asyncSubagentId = taskToolId;

  const headerRowEl = wrapperEl.createDiv({ cls: 'claudian-subagent-header-row' });

  const headerEl = headerRowEl.createDiv({ cls: 'claudian-subagent-header' });
  headerEl.setAttribute('tabindex', '0');
  headerEl.setAttribute('role', 'button');
  headerEl.setAttribute('aria-expanded', 'false');

  const iconEl = headerEl.createDiv({ cls: 'claudian-subagent-icon' });
  iconEl.setAttribute('aria-hidden', 'true');
  setIcon(iconEl, getToolIcon(TOOL_SUBAGENT));

  const labelEl = headerEl.createDiv({ cls: 'claudian-subagent-label' });
  labelEl.setText(truncateDescription(description));

  const resultSummaryEl = headerEl.createDiv({
    cls: 'claudian-subagent-result-summary claudian-hidden',
  });

  const statusTextEl = headerEl.createDiv({ cls: 'claudian-subagent-status-text' });
  statusTextEl.setText(getAsyncStatusLabel('pending'));

  const statusEl = headerEl.createDiv({ cls: 'claudian-subagent-status status-running' });
  statusEl.setAttribute('aria-label', t('chat.bangBash.statusLabel', { status: t('chat.toolStatus.running') }));
  setIcon(statusEl, 'loader-2');

  const contentEl = wrapperEl.createDiv({ cls: 'claudian-subagent-content' });
  const progressEl = wrapperEl.createDiv({ cls: 'claudian-subagent-progress claudian-hidden' });
  renderAsyncContentLikeSync(contentEl, info, 'running', options.onOpenFile);

  setupCollapsible(wrapperEl, headerEl, contentEl, info, {
    onToggle: () => updateTaskLabel(headerEl, info, true),
  });
  updateTaskLabel(headerEl, info, true);

  return {
    wrapperEl,
    contentEl,
    headerRowEl,
    headerEl,
    labelEl,
    resultSummaryEl,
    progressEl,
    statusTextEl,
    statusEl,
    info,
    onOpenFile: options.onOpenFile,
  };
}

export function updateAsyncSubagentProgress(
  state: AsyncSubagentState,
  progress: SubagentProgress,
): void {
  if (state.info.asyncStatus !== 'running' && state.info.asyncStatus !== 'pending') return;
  updateSubagentProgress(state, progress);
}

export function updateSubagentProgress(
  state: SubagentState | AsyncSubagentState,
  update: SubagentProgress,
): void {
  state.progress = { ...state.progress, ...update };
  const progress = state.progress;
  const parts = [
    progress.summary,
    progress.lastToolName ? `Using ${progress.lastToolName}` : undefined,
    formatSubagentProgressMeta(progress) || undefined,
  ].filter((part): part is string => Boolean(part));
  if (parts.length === 0) {
    clearSubagentProgress(state);
    return;
  }
  let progressEl = state.progressEl;
  if (!progressEl) {
    progressEl = state.wrapperEl.createDiv({ cls: 'claudian-subagent-progress' });
    state.wrapperEl.insertBefore(progressEl, state.contentEl);
    state.progressEl = progressEl;
  }
  progressEl.setText(parts.join(' · '));
  progressEl.removeClass('claudian-hidden');
}

function formatSubagentProgressMeta(progress: SubagentProgress): string {
  const parts: string[] = [];
  if (typeof progress.toolUses === 'number' && Number.isFinite(progress.toolUses) && progress.toolUses >= 0) {
    parts.push(t(progress.toolUses === 1 ? 'chat.subagent.toolOne' : 'chat.subagent.toolMany', { count: progress.toolUses }));
  }
  if (typeof progress.totalTokens === 'number' && Number.isFinite(progress.totalTokens) && progress.totalTokens > 0) {
    parts.push(formatSubagentTokenCount(progress.totalTokens));
  }
  if (typeof progress.durationMs === 'number' && Number.isFinite(progress.durationMs) && progress.durationMs > 0) {
    parts.push(formatDurationMmSs(Math.round(progress.durationMs / 1_000)));
  }
  return parts.join(' · ');
}

function formatSubagentTokenCount(tokens: number): string {
  if (tokens < 1_000) return t('chat.subagent.tokens', { count: tokens });
  const thousands = tokens / 1_000;
  const value = thousands >= 100 ? String(Math.round(thousands)) : thousands.toFixed(1).replace(/\.0$/, '');
  return t('chat.subagent.tokens', { count: `${value}k` });
}

function clearSubagentProgress(state: SubagentState | AsyncSubagentState): void {
  state.progress = undefined;
  state.progressEl?.remove();
  state.progressEl = null;
}

export function updateAsyncSubagentRunning(
  state: AsyncSubagentState,
  agentId: string
): void {
  state.info.asyncStatus = 'running';
  state.info.agentId = agentId;

  setAsyncWrapperStatus(state.wrapperEl, 'running');
  updateAsyncLabel(state);

  state.statusTextEl.setText(getAsyncStatusLabel('running'));
  setAsyncRunningIcon(state.statusEl, 'running');

  ensureOpenTranscriptButton(state);

  renderAsyncContentLikeSync(state.contentEl, state.info, 'running', state.onOpenFile);
}

export function finalizeAsyncSubagent(
  state: AsyncSubagentState,
  result: string,
  isError: boolean
): void {
  clearSubagentProgress(state);
  state.info.asyncStatus = isError ? 'error' : 'completed';
  state.info.status = isError ? 'error' : 'completed';
  state.info.result = result;

  setAsyncWrapperStatus(state.wrapperEl, isError ? 'error' : 'completed');
  updateAsyncLabel(state);

  // A completion notification can arrive before the launch result. In that
  // ordering the card never passes through updateAsyncSubagentRunning(), even
  // though the notification supplies an agent id for transcript replay.
  ensureOpenTranscriptButton(state);

  state.statusTextEl.setText(getAsyncStatusLabel(isError ? 'error' : 'completed'));

  state.statusEl.className = 'claudian-subagent-status';
  state.statusEl.addClass(`status-${isError ? 'error' : 'completed'}`);
  state.statusEl.empty();
  if (isError) {
    setIcon(state.statusEl, 'x');
  } else {
    setIcon(state.statusEl, 'check');
  }

  if (isError) {
    state.wrapperEl.addClass('error');
  } else {
    state.wrapperEl.addClass('done');
  }

  updateResultSummary(state.resultSummaryEl, result?.trim() ? result : (isError ? t('chat.rendering.errorResult') : t('chat.rendering.done')));

  renderAsyncContentLikeSync(state.contentEl, state.info, isError ? 'error' : 'completed', state.onOpenFile);
}

export function markAsyncSubagentOrphaned(state: AsyncSubagentState): void {
  clearSubagentProgress(state);
  state.info.asyncStatus = 'orphaned';
  state.info.status = 'error';
  state.info.result = 'Conversation ended before task completed';

  setAsyncWrapperStatus(state.wrapperEl, 'orphaned');
  updateAsyncLabel(state);

  state.statusTextEl.setText(getAsyncStatusLabel('orphaned'));

  state.statusEl.className = 'claudian-subagent-status status-error';
  state.statusEl.empty();
  setIcon(state.statusEl, 'alert-circle');

  state.wrapperEl.addClass('error');
  state.wrapperEl.addClass('orphaned');

  updateResultSummary(state.resultSummaryEl, t('chat.subagent.orphaned'));

  renderAsyncContentLikeSync(state.contentEl, state.info, 'orphaned', state.onOpenFile);
}

/**
 * Render a stored async subagent from conversation history.
 * Expandable to show the task prompt. Collapsed by default.
 */
export function renderStoredAsyncSubagent(
  parentEl: HTMLElement,
  subagent: SubagentInfo,
  options: SubagentRenderOptions = {},
): HTMLElement {
  const wrapperEl = parentEl.createDiv({ cls: 'claudian-subagent-list' });
  const displayStatus = getAsyncDisplayStatus(subagent.asyncStatus);
  setAsyncWrapperStatus(wrapperEl, displayStatus);

  if (displayStatus === 'completed') {
    wrapperEl.addClass('done');
  } else if (displayStatus === 'error' || displayStatus === 'orphaned') {
    wrapperEl.addClass('error');
  }
  wrapperEl.dataset.asyncSubagentId = subagent.id;

  const statusLabel = getAsyncStatusLabel(subagent.asyncStatus);

  // Transcript entry and the collapse toggle must be sibling interactive
  // controls, so the header row is a plain container (see
  // createAsyncSubagentBlock for the same structure on live cards).
  const headerRowEl = wrapperEl.createDiv({ cls: 'claudian-subagent-header-row' });

  const headerEl = headerRowEl.createDiv({ cls: 'claudian-subagent-header' });
  headerEl.setAttribute('tabindex', '0');
  headerEl.setAttribute('role', 'button');
  headerEl.setAttribute('aria-expanded', 'false');

  const iconEl = headerEl.createDiv({ cls: 'claudian-subagent-icon' });
  iconEl.setAttribute('aria-hidden', 'true');
  setIcon(iconEl, getToolIcon(TOOL_SUBAGENT));

  const labelEl = headerEl.createDiv({ cls: 'claudian-subagent-label' });
  labelEl.setText(truncateDescription(subagent.description));

  // Mirror the live async card header: a collapsed result summary between the
  // label and the status. Kept hidden until a terminal result is available so
  // live and replayed cards of the same task look the same.
  const resultSummaryEl = headerEl.createDiv({
    cls: 'claudian-subagent-result-summary claudian-hidden',
  });
  if (displayStatus === 'completed' || displayStatus === 'error' || displayStatus === 'orphaned') {
    const fallback = displayStatus === 'error'
      ? t('chat.rendering.errorResult')
      : displayStatus === 'orphaned'
        ? t('chat.subagent.orphaned')
        : t('chat.rendering.done');
    updateResultSummary(resultSummaryEl, displayStatus === 'orphaned' && subagent.result === 'Conversation ended before task completed'
      ? fallback
      : subagent.result?.trim() ? subagent.result : fallback);
  }

  const statusTextEl = headerEl.createDiv({ cls: 'claudian-subagent-status-text' });
  statusTextEl.setText(statusLabel);

  let statusIconClass: string;
  switch (displayStatus) {
    case 'error':
    case 'orphaned':
      statusIconClass = 'status-error';
      break;
    case 'completed':
      statusIconClass = 'status-completed';
      break;
    default:
      statusIconClass = 'status-running';
  }
  const statusEl = headerEl.createDiv({ cls: `claudian-subagent-status ${statusIconClass}` });
  statusEl.setAttribute('aria-label', t('chat.bangBash.statusLabel', { status: statusLabel }));

  switch (displayStatus) {
    case 'completed':
      setIcon(statusEl, 'check');
      break;
    case 'error':
      setIcon(statusEl, 'x');
      break;
    case 'orphaned':
      setIcon(statusEl, 'alert-circle');
      break;
    case 'running':
      setIcon(statusEl, 'loader-2');
      break;
  }

  const contentEl = wrapperEl.createDiv({ cls: 'claudian-subagent-content' });
  renderAsyncContentLikeSync(contentEl, subagent, displayStatus, options.onOpenFile);

  createOpenTranscriptButton(headerRowEl, wrapperEl, subagent);

  const state = { isExpanded: false };
  setupCollapsible(wrapperEl, headerEl, contentEl, state, {
    onToggle: () => updateTaskLabel(headerEl, subagent, true),
  });
  updateTaskLabel(headerEl, subagent, true);
  options.onStateCreated?.({ wrapperEl, contentEl, headerRowEl, headerEl, labelEl, resultSummaryEl,
    progressEl: null, statusTextEl, statusEl, info: subagent, onOpenFile: options.onOpenFile });

  return wrapperEl;
}
