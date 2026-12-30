import { Notice, Platform, setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

import type { TodoItem } from '../../../core/tools/todo';
import { getToolIcon, MCP_ICON_MARKER } from '../../../core/tools/toolIcons';
import { extractResolvedAnswersFromResultText } from '../../../core/tools/toolInput';
import {
  isAgentLifecycleTool,
  TOOL_APPLY_PATCH,
  TOOL_ASK_USER_QUESTION,
  TOOL_BASH,
  TOOL_CLOSE_AGENT,
  TOOL_EDIT,
  TOOL_ENTER_PLAN_MODE,
  TOOL_EXIT_PLAN_MODE,
  TOOL_GENERATE_IMAGE,
  TOOL_GLOB,
  TOOL_GREP,
  TOOL_LIST_AGENTS,
  TOOL_LS,
  TOOL_READ,
  TOOL_SEND_MESSAGE,
  TOOL_SKILL,
  TOOL_SPAWN_AGENT,
  TOOL_TODO_WRITE,
  TOOL_TOOL_SEARCH,
  TOOL_VIEW_IMAGE,
  TOOL_WEB_FETCH,
  TOOL_WEB_SEARCH,
  TOOL_WORKFLOW,
  TOOL_WRITE,
  TOOL_WRITE_STDIN,
} from '../../../core/tools/toolNames';
import type { AskUserQuestionItem, AskUserQuestionOption, ToolCallInfo, ToolResultImage } from '../../../core/types';
import type { DiffStats } from '../../../core/types/diff';
import { appendMcpIcon } from '../../../shared/icons';
import { parseApplyPatchDiffs, parseFileUpdateChangeDiffs } from '../../../utils/diff';
import { type FileReference,parseFileReference } from '../../../utils/FileReference';
import { bindImagePreview, tryOpenNativeMarkdownImage } from '../ui/ImagePreviewModal';
import { type CollapsibleState, expandElement, setupCollapsible } from './collapsible';
import { createDiffCardBudget, renderDiffContent, renderDiffStats } from './DiffRenderer';
import { renderTodoItems } from './todoUtils';
import { attachToolDuration } from './ToolDuration';

export function setToolIcon(el: HTMLElement, name: string): void {
  const icon = getToolIcon(name);
  if (icon === MCP_ICON_MARKER) {
    appendMcpIcon(el);
  } else {
    setIcon(el, icon);
  }
}

function stringifyToolValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';

  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function getInputText(input: Record<string, unknown>, key: string, fallback = ''): string {
  return stringifyToolValue(input[key]) || fallback;
}

export function getToolName(
  name: string,
  input: Record<string, unknown>,
  presentation?: ToolCallInfo['presentation'],
): string {
  const displayedName = presentation?.name ?? name;
  if (displayedName === TOOL_GENERATE_IMAGE) return t('chat.activity.generateImage');
  if (displayedName === TOOL_VIEW_IMAGE) return t('chat.activity.viewImage');
  if (presentation?.name) return presentation.name;
  switch (name) {
    case TOOL_SPAWN_AGENT:
      return t('chat.tools.startAgent');
    case TOOL_CLOSE_AGENT:
      return t('chat.tools.closeAgent');
    case TOOL_LIST_AGENTS:
      return t('chat.tools.listAgents');
    case TOOL_SEND_MESSAGE:
      return t('chat.tools.messageAgent');
    case TOOL_TODO_WRITE: {
      const todos = input.todos as Array<{ status: string }> | undefined;
      if (todos && Array.isArray(todos) && todos.length > 0) {
        const completed = todos.filter(t => t.status === 'completed').length;
        return `Tasks ${completed}/${todos.length}`;
      }
      return 'Tasks';
    }
    case TOOL_ENTER_PLAN_MODE:
      return 'Entering plan mode';
    case TOOL_EXIT_PLAN_MODE:
      return 'Plan complete';
    default:
      return name;
  }
}

export function getToolSummary(
  name: string,
  input: Record<string, unknown>,
  presentation?: ToolCallInfo['presentation'],
): string {
  if (presentation?.summary !== undefined) return presentation.summary;
  switch (name) {
    case TOOL_READ:
    case TOOL_WRITE:
    case TOOL_EDIT: {
      const filePath = getInputText(input, 'file_path');
      return fileNameOnly(filePath);
    }
    case TOOL_BASH: {
      const cmd = getInputText(input, 'command');
      return truncateText(cmd, 60);
    }
    case 'exec': {
      const source = getExecInputSource(input).text;
      const firstLine = source.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? '';
      return truncateText(firstLine, 60);
    }
    case TOOL_GLOB:
    case TOOL_GREP:
      return getInputText(input, 'pattern');
    case TOOL_WEB_SEARCH:
      return getWebSearchSummary(input, 60);
    case TOOL_WEB_FETCH:
      return truncateText(getInputText(input, 'url'), 60);
    case TOOL_LS:
      return fileNameOnly(getInputText(input, 'path', '.'));
    case TOOL_SKILL:
      return getInputText(input, 'skill');
    case TOOL_TOOL_SEARCH:
      return truncateText(parseToolSearchQuery(getInputText(input, 'query')), 60);
    case TOOL_TODO_WRITE:
      return '';
    case TOOL_APPLY_PATCH:
      return getApplyPatchSummary(input);
    case TOOL_WRITE_STDIN:
      return getWriteStdinSummary(input);
    case TOOL_WORKFLOW:
      return getInputText(input, 'title');
    default:
      if (isAgentLifecycleTool(name)) {
        return getAgentLifecycleSummary(name, input);
      }
      return '';
  }
}

/** Combined name+summary for ARIA labels (collapsible regions need a single descriptive phrase). */
export function getToolLabel(
  name: string,
  input: Record<string, unknown>,
  presentation?: ToolCallInfo['presentation'],
): string {
  if (presentation) {
    const summary = presentation.summary?.trim();
    const displayedName = getToolName(name, input, presentation);
    return summary ? `${displayedName}: ${summary}` : displayedName;
  }
  switch (name) {
    case TOOL_READ:
      return `Read: ${shortenPath(getInputText(input, 'file_path')) || 'file'}`;
    case TOOL_WRITE:
      return `Write: ${shortenPath(getInputText(input, 'file_path')) || 'file'}`;
    case TOOL_EDIT:
      return `Edit: ${shortenPath(getInputText(input, 'file_path')) || 'file'}`;
    case TOOL_BASH: {
      const cmd = getInputText(input, 'command', 'command');
      return `Bash: ${truncateText(cmd, 40)}`;
    }
    case TOOL_GLOB:
      return `Glob: ${getInputText(input, 'pattern', 'files')}`;
    case TOOL_GREP:
      return `Grep: ${getInputText(input, 'pattern', 'pattern')}`;
    case TOOL_WEB_SEARCH: {
      return getWebSearchLabel(input, 40);
    }
    case TOOL_WEB_FETCH: {
      const url = getInputText(input, 'url', 'url');
      return `WebFetch: ${truncateText(url, 40)}`;
    }
    case TOOL_LS:
      return `LS: ${shortenPath(getInputText(input, 'path')) || '.'}`;
    case TOOL_TODO_WRITE: {
      const todos = input.todos as Array<{ status: string }> | undefined;
      if (todos && Array.isArray(todos)) {
        const completed = todos.filter(t => t.status === 'completed').length;
        return `Tasks (${completed}/${todos.length})`;
      }
      return 'Tasks';
    }
    case TOOL_SKILL: {
      const skillName = getInputText(input, 'skill', 'skill');
      return `Skill: ${skillName}`;
    }
    case TOOL_TOOL_SEARCH: {
      const tools = parseToolSearchQuery(getInputText(input, 'query'));
      return `ToolSearch: ${tools || 'tools'}`;
    }
    case TOOL_ENTER_PLAN_MODE:
      return 'Entering plan mode';
    case TOOL_EXIT_PLAN_MODE:
      return 'Plan complete';
    case TOOL_APPLY_PATCH: {
      const summary = getApplyPatchSummary(input);
      return summary ? `apply_patch: ${summary}` : 'apply_patch';
    }
    case TOOL_WRITE_STDIN: {
      const summary = getWriteStdinSummary(input);
      return summary ? `write_stdin: ${summary}` : 'write_stdin';
    }
    case TOOL_GENERATE_IMAGE:
    case TOOL_VIEW_IMAGE:
      return getToolName(name, input);
    default:
      if (isAgentLifecycleTool(name)) {
        const summary = getAgentLifecycleSummary(name, input);
        const displayedName = getToolName(name, input);
        return summary ? `${displayedName}: ${summary}` : displayedName;
      }
      return name;
  }
}

export function fileNameOnly(filePath: string): string {
  if (!filePath) return '';
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.split('/').pop() ?? normalized;
}

function getApplyPatchSummary(input: Record<string, unknown>): string {
  // Extract file paths from patch text markers
  const patchText = typeof input.patch === 'string' ? input.patch : '';
  const patchFiles = [...patchText.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
    .map(m => m[1]?.trim() ?? '');

  // Also check changes array
  const changes = input.changes;
  const changeFiles = Array.isArray(changes)
    ? (changes as Array<{ path?: string }>)
        .map(c => c.path)
        .filter((p): p is string => !!p)
    : [];

  const files = [...new Set([...patchFiles, ...changeFiles])];
  if (files.length === 0) return patchText ? 'patch' : '';
  if (files.length === 1) return fileNameOnly(files[0]);
  return `${files.length} files`;
}

function getWriteStdinSummary(input: Record<string, unknown>): string {
  const sessionId = stringifyToolValue(input.session_id ?? input.sessionId);
  const chars = typeof input.chars === 'string' ? input.chars.replace(/\n/g, '\\n') : '';
  if (chars) {
    const preview = chars.length > 24 ? `${chars.slice(0, 24)}...` : chars;
    return sessionId ? `#${sessionId} ${preview}` : preview;
  }
  return sessionId ? `#${sessionId}` : '';
}

function getAgentLifecycleSummary(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case 'spawn_agent': {
      const msg = typeof input.message === 'string' ? input.message : '';
      return msg.length > 50 ? `${msg.slice(0, 50)}...` : msg;
    }
    case 'send_input':
    case 'send_message': {
      const msg = typeof input.message === 'string' ? input.message : '';
      return msg.length > 40 ? `${msg.slice(0, 40)}...` : msg;
    }
    case 'wait': {
      const ids = Array.isArray(input.ids) ? input.ids.length : 0;
      const timeoutMs = typeof input.timeout_ms === 'number' ? input.timeout_ms : undefined;
      const parts: string[] = [];
      if (ids > 0) parts.push(`${ids} agent${ids === 1 ? '' : 's'}`);
      if (timeoutMs !== undefined) parts.push(`${Math.round(timeoutMs / 1000)}s`);
      return parts.join(', ');
    }
    case 'resume_agent':
    case 'list_agents':
    case 'close_agent':
      return '';
    default:
      return '';
  }
}

function shortenPath(filePath: string | undefined): string {
  if (!filePath) return '';
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/');
  if (parts.length <= 3) return normalized;
  return '.../' + parts.slice(-2).join('/');
}

export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let end = maxLength;
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  if (before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF) end--;
  return text.substring(0, end) + '...';
}

function parseToolSearchQuery(query: string | undefined): string {
  if (!query) return '';
  const selectPrefix = 'select:';
  const body = query.startsWith(selectPrefix) ? query.slice(selectPrefix.length) : query;
  return body.split(',').map(s => s.trim()).filter(Boolean).join(', ');
}

interface WebSearchLink {
  title: string;
  url: string;
}

interface WebSearchActionDisplayData {
  actionType: string;
  query: string;
  queries: string[];
  url: string;
  pattern: string;
  linkId: string;
}

interface WebSearchDisplayData extends WebSearchActionDisplayData {
  actions: WebSearchActionDisplayData[];
}

function normalizeWebSearchDisplayData(input: Record<string, unknown>): WebSearchDisplayData {
  const actionData = normalizeWebSearchActionDisplayData(input);
  const actions = Array.isArray(input.actions)
    ? input.actions
        .filter((action): action is Record<string, unknown> => (
          action !== null && typeof action === 'object' && !Array.isArray(action)
        ))
        .map(normalizeWebSearchActionDisplayData)
    : [];

  return { ...actionData, actions };
}

function normalizeWebSearchActionDisplayData(input: Record<string, unknown>): WebSearchActionDisplayData {
  const queries = Array.isArray(input.queries)
    ? input.queries
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
        .map(entry => entry.trim())
    : [];

  const query = typeof input.query === 'string' && input.query.trim()
    ? input.query.trim()
    : queries[0] ?? '';
  const url = typeof input.url === 'string' && input.url.trim() ? input.url.trim() : '';
  const pattern = typeof input.pattern === 'string' && input.pattern.trim() ? input.pattern.trim() : '';
  const linkId = typeof input.linkId === 'string' && input.linkId.trim() ? input.linkId.trim() : '';

  const explicitActionType = typeof input.actionType === 'string' && input.actionType.trim()
    ? input.actionType.trim()
    : '';
  const actionType = explicitActionType
    || (url && pattern ? 'find_in_page' : url ? 'open_page' : (query || queries.length > 0) ? 'search' : '');

  return { actionType, query, queries, url, pattern, linkId };
}

function getWebSearchSummary(input: Record<string, unknown>, maxLength: number): string {
  const data = normalizeWebSearchDisplayData(input);
  const summary = getWebSearchActionSummary(data);
  const fullSummary = data.actions.length > 1
    ? `${summary} +${data.actions.length - 1} actions`
    : summary;
  return truncateText(fullSummary, maxLength);
}

function getWebSearchActionSummary(data: WebSearchActionDisplayData): string {
  switch (data.actionType) {
    case 'open_page':
      return `Open ${data.url || 'page'}`;
    case 'find_in_page': {
      const target = data.pattern ? t('chat.tools.find', { pattern: data.pattern }) : t('chat.tools.findPage');
      const suffix = data.url ? ` in ${data.url}` : '';
      return target + suffix;
    }
    case 'search':
      return data.query || data.queries[0] || '';
    default:
      return data.query || data.url || data.pattern || data.actionType;
  }
}

function getWebSearchLabel(input: Record<string, unknown>, maxLength: number): string {
  const summary = getWebSearchSummary(input, maxLength);
  return `WebSearch: ${summary || 'search'}`;
}

function appendToolLink(parent: HTMLElement, title: string, url: string): void {
  const linkEl = parent.createEl('a', { cls: 'claudian-tool-link' });
  linkEl.setAttribute('href', url);
  linkEl.setAttribute('target', '_blank');
  linkEl.setAttribute('rel', 'noopener noreferrer');

  const iconEl = linkEl.createSpan({ cls: 'claudian-tool-link-icon' });
  setIcon(iconEl, 'external-link');

  linkEl.createSpan({ cls: 'claudian-tool-link-title', text: title });
}

function isPlaceholderWebSearchResult(result: string | undefined): boolean {
  if (!result) return true;
  const normalized = result.trim().toLowerCase();
  return normalized === '' || normalized === 'search complete';
}

function parseWebSearchResult(result: string): { links: WebSearchLink[]; summary: string } | null {
  const linksMatch = result.match(/Links:\s*(\[[\s\S]*?\])(?:\r?\n|$)/);
  if (!linksMatch) return null;

  try {
    const parsed: unknown = JSON.parse(linksMatch[1]);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;

    const linksEndIndex = result.indexOf(linksMatch[0]) + linksMatch[0].length;
    const summary = result.slice(linksEndIndex).trim();
    const links = parsed.filter((entry): entry is WebSearchLink => {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false;
      const { title, url } = entry as Record<string, unknown>;
      return typeof title === 'string' && title.length > 0 && typeof url === 'string' && url.length > 0;
    });
    return { links, summary };
  } catch {
    return null;
  }
}

function renderWebSearchActionExpanded(container: HTMLElement, input: Record<string, unknown>): boolean {
  const data = normalizeWebSearchDisplayData(input);
  const hasStructuredData = Boolean(data.actionType || data.query || data.queries.length || data.url || data.pattern);
  if (!hasStructuredData && data.actions.length === 0) {
    return false;
  }

  const linesEl = container.createDiv({ cls: 'claudian-tool-lines' });
  if (data.actions.length > 0) {
    for (const action of data.actions) {
      renderWebSearchActionLines(linesEl, action);
    }
    return true;
  }

  renderWebSearchActionLines(linesEl, data);
  return true;
}

function renderWebSearchActionLines(
  linesEl: HTMLElement,
  data: WebSearchActionDisplayData,
): void {
  switch (data.actionType) {
    case 'open_page':
      linesEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.tools.openPage') });
      if (data.url) {
        appendToolLink(linesEl, data.url, data.url);
      } else {
        linesEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.tools.urlUnavailable') });
      }
      return;

    case 'find_in_page':
      linesEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.tools.findPage') });
      if (data.url) {
        appendToolLink(linesEl, data.url, data.url);
      } else {
        linesEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.tools.urlUnavailable') });
      }
      if (data.pattern) {
        linesEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.tools.pattern', { pattern: data.pattern }) });
      }
      return;

    case 'click':
      linesEl.createDiv({
        cls: 'claudian-tool-line',
        text: data.linkId ? `Click link ${data.linkId}` : 'Click link',
      });
      if (data.url) appendToolLink(linesEl, data.url, data.url);
      return;

    case 'search':
    {
      const primaryQuery = data.query || data.queries[0];
      linesEl.createDiv({
        cls: 'claudian-tool-line',
        text: primaryQuery ? `Query: ${primaryQuery}` : 'Search web',
      });

      const alternateQueries = data.queries.filter(query => query !== primaryQuery);
      for (const query of alternateQueries.slice(0, 4)) {
        linesEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.tools.altQuery', { query }) });
      }
      if (alternateQueries.length > 4) {
        linesEl.createDiv({
          cls: 'claudian-tool-truncated',
          text: `... ${alternateQueries.length - 4} more queries`,
        });
      }
      return;
    }

    default:
      if (data.actionType) {
        linesEl.createDiv({
          cls: 'claudian-tool-line',
          text: `${data.actionType.charAt(0).toUpperCase()}${data.actionType.slice(1)}`,
        });
      }
  }
}

function renderWebSearchExpanded(
  container: HTMLElement,
  input: Record<string, unknown>,
  result: string | undefined,
): void {
  const parsed = result ? parseWebSearchResult(result) : null;
  const data = normalizeWebSearchDisplayData(input);
  if (parsed && parsed.links.length > 0) {
    if (data.actions.length > 0) {
      renderWebSearchActionExpanded(container, input);
    }
    const linksEl = container.createDiv({ cls: 'claudian-tool-lines' });
    for (const link of parsed.links) {
      appendToolLink(linksEl, link.title, link.url);
    }

    if (parsed.summary) {
      const summaryEl = container.createDiv({ cls: 'claudian-tool-web-summary' });
      summaryEl.setText(parsed.summary.length > 800 ? parsed.summary.slice(0, 800) + '...' : parsed.summary);
    }
    return;
  }

  const shouldRenderAction = Boolean(data.actionType || data.query || data.queries.length || data.url || data.pattern)
    && (!result
      || isPlaceholderWebSearchResult(result)
      || data.actionType === 'open_page'
      || data.actionType === 'find_in_page');

  if (shouldRenderAction && renderWebSearchActionExpanded(container, input)) {
    if (result && !isPlaceholderWebSearchResult(result)) {
      renderLinesExpanded(container, result, 12);
    }
    return;
  }

  if (result) {
    renderLinesExpanded(container, result, 20);
    return;
  }

  if (renderWebSearchActionExpanded(container, input)) {
    return;
  }

  container.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.noResult') });
}

function renderFileSearchExpanded(container: HTMLElement, result: string): void {
  if (!result.trim()) {
    container.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.noMatches') });
    return;
  }
  renderLinesExpanded(container, result, 15, { hoverable: true });
}

/** Removes legacy Read gutters only when the entire result has consecutive line numbers. */
function stripLegacyReadGutters(result: string): string {
  const lines = result.split(/\r?\n/);
  const trailingNewline = lines.length > 1 && lines[lines.length - 1] === '';
  const contentLines = trailingNewline ? lines.slice(0, -1) : lines;
  const first = contentLines[0]?.match(/^\s*(\d+)→/);
  if (!first) return result;
  const start = Number(first[1]);
  const stripped = contentLines.map((line, index) => {
    const gutter = line.match(/^\s*(\d+)→/);
    return gutter && Number(gutter[1]) === start + index ? line.slice(gutter[0].length) : null;
  });
  if (stripped.some(line => line === null)) return result;
  return [...stripped, ...(trailingNewline ? [''] : [])].join('\n');
}

function renderLinesExpanded(
  container: HTMLElement,
  result: string,
  maxLines: number,
  { hoverable = false, stripLineNumberGutters = true, allowFullOutput = false, tail = false }: {
    hoverable?: boolean;
    stripLineNumberGutters?: boolean;
    allowFullOutput?: boolean;
    tail?: boolean;
  } = {},
): void {
  const allLines = tail ? result.split(/\r?\n/) : null;
  let lineCount = allLines ? allLines.length : 1;
  if (!allLines) {
    for (let offset = result.indexOf('\n'); offset !== -1; offset = result.indexOf('\n', offset + 1)) lineCount++;
  }
  const truncated = lineCount > maxLines;
  const displayLines = allLines
    ? (truncated ? allLines.slice(-maxLines) : allLines)
    : result.split(/\r?\n/, maxLines);

  const linesEl = container.createDiv({ cls: 'claudian-tool-lines' });
  for (const line of displayLines) {
    const stripped = stripLineNumberGutters ? line.replace(/^\s*\d+→/, '') : line;
    const lineEl = linesEl.createDiv({ cls: 'claudian-tool-line claudian-tool-line-wrap' });
    if (hoverable) lineEl.addClass('hoverable');
    lineEl.setText(stripped || ' ');
  }

  if (truncated && allowFullOutput) {
    addFullOutputToggle(container, linesEl, result, lineCount);
  } else if (truncated) {
    linesEl.createDiv({
      cls: 'claudian-tool-truncated',
      text: `... ${lineCount - maxLines} more lines`,
    });
  }
}

let nextFullOutputId = 0;

function addFullOutputToggle(container: HTMLElement, preview: HTMLElement, result: string, lineCount: number): void {
  const outputId = `claudian-tool-full-output-${nextFullOutputId++}`;
  const viewLabel = t('chat.tools.viewFullOutput', { count: lineCount });
  const button = container.createEl('button', {
    cls: 'claudian-tool-output-toggle',
    text: viewLabel,
    attr: { type: 'button', 'aria-expanded': 'false', 'aria-controls': outputId },
  });
  container.insertBefore(button, preview);
  const full = container.createEl('pre', { cls: 'claudian-tool-full-output claudian-hidden', attr: { id: outputId } });
  let expanded = false;
  button.addEventListener('click', () => {
    expanded = !expanded;
    button.setAttribute('aria-expanded', String(expanded));
    button.setText(expanded ? t('chat.tools.showOutputPreview') : viewLabel);
    preview.toggleClass('claudian-hidden', expanded);
    full.setText(expanded ? result : '');
    full.toggleClass('claudian-hidden', !expanded);
  });
}

function renderToolSearchExpanded(container: HTMLElement, result: string): void {
  let toolNames: string[] = [];
  try {
    const parsed = JSON.parse(result) as Array<{ type: string; tool_name: string }>;
    if (Array.isArray(parsed)) {
      toolNames = parsed
        .filter(item => item.type === 'tool_reference' && item.tool_name)
        .map(item => item.tool_name);
    }
  } catch {
    // Fall back to showing raw result
  }

  if (toolNames.length === 0) {
    renderLinesExpanded(container, result, 20);
    return;
  }

  for (const name of toolNames) {
    const lineEl = container.createDiv({ cls: 'claudian-tool-search-item' });
    const iconEl = lineEl.createSpan({ cls: 'claudian-tool-search-icon' });
    setToolIcon(iconEl, name);
    lineEl.createSpan({ text: name });
  }
}

function renderWebFetchExpanded(container: HTMLElement, result: string): void {
  const maxChars = 500;
  const linesEl = container.createDiv({ cls: 'claudian-tool-lines' });
  const lineEl = linesEl.createDiv({ cls: 'claudian-tool-line claudian-tool-line-wrap' });

  if (result.length > maxChars) {
    lineEl.setText(result.slice(0, maxChars));
    linesEl.createDiv({
      cls: 'claudian-tool-truncated',
      text: `... ${result.length - maxChars} more characters`,
    });
  } else {
    lineEl.setText(result);
  }
}

function renderApplyPatchExpanded(
  container: HTMLElement,
  input: Record<string, unknown>,
  result: string | undefined,
): void {
  const patchText = typeof input.patch === 'string' ? input.patch : '';
  const parsedDiffs = getApplyPatchFileDiffs(input);

  if (result && /verification failed|^[Ee]rror:/.test(result.trim())) {
    renderLinesExpanded(container, result, 20);
  }

  if (parsedDiffs.length > 0) {
    renderApplyPatchDiffSections(container, parsedDiffs);
    return;
  }

  const changes = Array.isArray(input.changes) ? input.changes : [];
  if (changes.length > 0) {
    const linesEl = container.createDiv({ cls: 'claudian-tool-lines' });
    for (const change of changes as unknown[]) {
      if (!change || typeof change !== 'object' || Array.isArray(change)) continue;
      const changeRecord = change as Record<string, unknown>;
      const path = typeof changeRecord.path === 'string' ? changeRecord.path : '';
      if (!path) continue;
      const movedTo = readMoveTarget(changeRecord.kind);
      const pathText = movedTo ? `${path} -> ${movedTo}` : path;
      linesEl.createDiv({ cls: 'claudian-tool-line', text: pathText });
    }
    return;
  }

  if (patchText) {
    renderLinesExpanded(container, patchText, 80);
    return;
  }

  if (result) {
    const fileMatches = [...result.matchAll(/(?:update|add|delete|create|modify|Applied:\s*)(?:\w+:\s*)?([^\n,]+)/gi)];
    if (fileMatches.length > 0) {
      const linesEl = container.createDiv({ cls: 'claudian-tool-lines' });
      for (const match of fileMatches) {
        const filePath = match[1]?.trim();
        if (filePath) {
          const lineEl = linesEl.createDiv({ cls: 'claudian-tool-line' });
          lineEl.setText(filePath);
        }
      }
      return;
    }
    renderLinesExpanded(container, result, 20);
    return;
  }

  container.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.noResult') });
}

// A streaming result replaces the children of the card body. Tool ids can repeat across cards.
const patchReveals = new WeakMap<HTMLElement, Map<string, { visibleRows: number }>>();

function renderApplyPatchDiffSections(
  container: HTMLElement,
  fileDiffs: ReturnType<typeof parseApplyPatchDiffs>,
): void {
  const budget = createDiffCardBudget();
  const previous = patchReveals.get(container);
  const current = new Map<string, { visibleRows: number }>();
  patchReveals.set(container, current);
  for (const fileDiff of fileDiffs) {
    const label = fileDiff.movedTo ? `${fileDiff.filePath} → ${fileDiff.movedTo}` : fileDiff.filePath;
    const sectionEl = container.createDiv({
      cls: 'claudian-tool-patch-section',
      attr: { role: 'group', 'aria-label': label },
    });
    if (fileDiffs.length > 1 || fileDiff.movedTo) {
      sectionEl.createDiv({ cls: 'claudian-tool-line claudian-tool-line-wrap', text: label });
    }

    if (fileDiff.operation === 'delete' && fileDiff.diffLines.length === 0) {
      sectionEl.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.fileDeleted') });
      continue;
    }

    if (fileDiff.diffLines.length === 0) {
      sectionEl.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.noDiff') });
      continue;
    }

    const diffRow = sectionEl.createDiv({ cls: 'claudian-write-edit-diff-row' });
    const diffEl = diffRow.createDiv({ cls: 'claudian-write-edit-diff' });
    const key = JSON.stringify([fileDiff.filePath, fileDiff.movedTo, fileDiff.operation]);
    const revealState = previous?.get(key) ?? { visibleRows: 0 };
    current.set(key, revealState);
    renderDiffContent(diffEl, fileDiff.diffLines, 3, undefined, budget.inline, budget, revealState);
  }
}

function readMoveTarget(kind: unknown): string | undefined {
  if (!kind || typeof kind !== 'object' || Array.isArray(kind)) {
    return undefined;
  }
  const record = kind as Record<string, unknown>;
  return typeof record.move_path === 'string' ? record.move_path : undefined;
}

function getApplyPatchFileDiffs(input: Record<string, unknown>): ReturnType<typeof parseApplyPatchDiffs> {
  const patchText = typeof input.patch === 'string' ? input.patch : '';
  const parsedDiffs = patchText ? parseApplyPatchDiffs(patchText) : [];
  return parsedDiffs.length > 0 ? parsedDiffs : parseFileUpdateChangeDiffs(input.changes);
}

function getApplyPatchDiffStats(input: Record<string, unknown>): DiffStats | undefined {
  const fileDiffs = getApplyPatchFileDiffs(input);
  if (fileDiffs.length === 0) return undefined;

  const stats = fileDiffs.reduce<DiffStats>(
    (acc, fileDiff) => ({
      added: acc.added + fileDiff.stats.added,
      removed: acc.removed + fileDiff.stats.removed,
    }),
    { added: 0, removed: 0 }
  );

  return stats.added > 0 || stats.removed > 0 ? stats : undefined;
}

function getDiffStatsAriaLabel(stats: DiffStats): string {
  return t('chat.tools.changes', { added: stats.added, removed: stats.removed });
}

/** `labelMessage` marks the message as the prompt a new agent starts from. */
function renderAgentLifecycleExpanded(
  container: HTMLElement,
  result: string,
  input: Record<string, unknown> = {},
  labelMessage = false,
): void {
  const target = getInputText(input, 'target');
  const message = getInputText(input, 'message');
  if (target || message) {
    const inputEl = container.createDiv({ cls: 'claudian-tool-lines' });
    if (target) inputEl.createDiv({ cls: 'claudian-tool-line', text: t('chat.agent', { agent: target }) });
    if (message) {
      inputEl.createDiv({
        cls: 'claudian-tool-line claudian-tool-line-wrap',
        text: labelMessage ? t('chat.promptLine', { prompt: message }) : message,
      });
    }
  }
  if (!result) {
    // The input already describes a settled call; only a bare call needs a placeholder.
    if (!(target || message)) contentFallback(container, t('chat.tools.noResult'));
    return;
  }
  // Try to parse as JSON for structured display
  const trimmed = result.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const linesEl = container.createDiv({ cls: 'claudian-tool-lines' });
      for (const [key, value] of Object.entries(parsed)) {
        const lineEl = linesEl.createDiv({ cls: 'claudian-tool-line' });
        const displayValue = formatToolDisplayValue(value);
        lineEl.setText(`${key}: ${displayValue}`);
      }
      return;
    } catch { /* fall through to plain text */ }
  }
  renderLinesExpanded(container, result, 20);
}

/** A workflow's script is the call's input, so its output alone would hide what ran. */
function renderWorkflowExpanded(container: HTMLElement, input: Record<string, unknown>, result: string): void {
  const title = getInputText(input, 'title');
  const code = getInputText(input, 'code');
  if (title) container.createDiv({ cls: 'claudian-tool-line', text: title });
  if (code) container.createEl('pre', { cls: 'claudian-tool-full-output', text: code });
  if (result.trim()) renderLinesExpanded(container, result, 20);
}

function formatToolDisplayValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return `${value}`;
  }
  if (value === null || value === undefined) {
    return '';
  }
  return JSON.stringify(value);
}

export function renderExpandedContent(
  container: HTMLElement,
  toolName: string,
  result: string | undefined,
  input: Record<string, unknown> = {},
  resultFormat?: ToolCallInfo['resultFormat'],
  resultImages: ToolResultImage[] = [],
  exitCode?: number,
): void {
  const hasImages = resultImages.length > 0;
  if (
    !result && !hasImages
    && toolName !== TOOL_WEB_SEARCH && toolName !== TOOL_BASH && toolName !== 'exec' && toolName !== TOOL_APPLY_PATCH
    && toolName !== TOOL_WORKFLOW && !isAgentLifecycleTool(toolName)
  ) {
    container.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.noResult') });
    return;
  }

  const resolvedResult = result ?? '';

  if (!resolvedResult && hasImages) {
    // Image-only results are rendered below without a text placeholder.
  } else if (isAgentLifecycleTool(toolName)) {
    renderAgentLifecycleExpanded(container, resolvedResult, input, toolName === TOOL_SPAWN_AGENT);
  } else if (toolName === TOOL_WORKFLOW) {
    renderWorkflowExpanded(container, input, resolvedResult);
  } else {
    switch (toolName) {
      case TOOL_BASH:
      case 'exec':
        renderBashContent(container, input, resolvedResult, undefined, false, exitCode, toolName === 'exec');
        break;
      case TOOL_WRITE_STDIN:
        renderLinesExpanded(container, resolvedResult, 20);
        break;
      case TOOL_READ:
        renderLinesExpanded(container, resultFormat === 'plain' ? resolvedResult : stripLegacyReadGutters(resolvedResult), 15, { stripLineNumberGutters: false });
        break;
      case TOOL_GLOB:
      case TOOL_GREP:
      case TOOL_LS:
        renderFileSearchExpanded(container, resolvedResult);
        break;
      case TOOL_WEB_SEARCH:
        renderWebSearchExpanded(container, input, result);
        break;
      case TOOL_WEB_FETCH:
        renderWebFetchExpanded(container, resolvedResult);
        break;
      case TOOL_TOOL_SEARCH:
        renderToolSearchExpanded(container, resolvedResult);
        break;
      case TOOL_APPLY_PATCH:
        renderApplyPatchExpanded(container, input, result);
        break;
      default:
        renderLinesExpanded(container, resolvedResult, 20);
        break;
    }
  }

  if (hasImages) renderResultImages(container, resultImages);
}

function resultImageSource(image: ToolResultImage): string {
  if (image.kind === 'data') return `data:${image.mediaType};base64,${image.data}`;
  const segments = image.path.replace(/\\/g, '/').replace(/^\/+/, '').split('/');
  return Platform.resourcePathPrefix + segments
    .map((segment, index) => (index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('/');
}

const toolImagePreviewHandlers = new WeakMap<HTMLElement, (image: HTMLImageElement) => void>();

function renderResultImages(container: HTMLElement, images: ToolResultImage[]): void {
  const imagesEl = container.createDiv({ cls: 'claudian-tool-result-images' });
  const onPreview = toolImagePreviewHandlers.get(container);
  for (const image of images) {
    const alt = image.alt ?? (image.kind === 'file' ? image.path.split(/[\\/]/).pop() ?? image.path : image.mediaType);
    const imageEl = imagesEl.createEl('img', {
      cls: 'claudian-tool-result-image',
      attr: { alt, loading: 'lazy', src: resultImageSource(image) },
    });
    if (onPreview) {
      bindImagePreview(imageEl, (target, event) => {
        if (!tryOpenNativeMarkdownImage(imagesEl, target, event)) onPreview(target);
      });
    }
  }
}

function getTodos(input: Record<string, unknown>): TodoItem[] | undefined {
  const todos = input.todos;
  if (!todos || !Array.isArray(todos)) return undefined;
  return todos as TodoItem[];
}

function getCurrentTask(input: Record<string, unknown>): TodoItem | undefined {
  const todos = getTodos(input);
  if (!todos) return undefined;
  return todos.find(t => t.status === 'in_progress');
}

function areAllTodosCompleted(input: Record<string, unknown>): boolean {
  const todos = getTodos(input);
  if (!todos) return false;
  return todos.every(t => t.status === 'completed');
}

function resetStatusElement(statusEl: HTMLElement, statusClass: string, ariaLabel: string): void {
  statusEl.className = 'claudian-tool-status';
  statusEl.empty();
  statusEl.addClass(statusClass);
  statusEl.setAttribute('aria-label', ariaLabel);
}

const STATUS_ICONS: Record<string, string> = {
  running: 'loader-2',
  completed: 'check',
  error: 'x',
  blocked: 'shield-off',
  cancelled: 'x',
  unknown: 'circle-help',
};

function setTodoWriteStatus(statusEl: HTMLElement, input: Record<string, unknown>): void {
  const isComplete = areAllTodosCompleted(input);
  const status = isComplete ? 'completed' : 'running';
  const ariaLabel = t('chat.bangBash.statusLabel', { status: t(isComplete ? 'chat.toolStatus.completed' : 'chat.toolStatus.inProgress') });
  resetStatusElement(statusEl, `status-${status}`, ariaLabel);
  if (isComplete) setIcon(statusEl, 'check');
}

function setToolStatus(
  statusEl: HTMLElement,
  status: ToolCallInfo['status'],
  labelOverride?: string,
): void {
  const label = labelOverride
    ?? (status === 'cancelled' ? t('chat.rendering.interrupted') : t(`chat.toolStatus.${status}`));
  resetStatusElement(statusEl, `status-${status}`, t('chat.bangBash.statusLabel', { status: label }));
  const icon = STATUS_ICONS[status];
  if (icon) setIcon(statusEl, icon);
  if (status !== 'completed') {
    statusEl.createSpan({ cls: 'claudian-tool-status-label', text: label });
  }
}

function setApplyPatchHeaderRight(statusEl: HTMLElement, toolCall: ToolCallInfo): void {
  const isError = toolCall.status === 'error' || toolCall.status === 'blocked' || toolCall.status === 'cancelled' || toolCall.status === 'unknown';
  const stats = isError ? undefined : getApplyPatchDiffStats(toolCall.input);
  if (!stats) {
    if (toolCall.status === 'blocked') {
      setToolStatus(statusEl, toolCall.status, t('chat.tools.patchRejected'));
      return;
    }
    if (toolCall.status === 'cancelled') {
      setToolStatus(statusEl, toolCall.status, t('chat.tools.patchStopped'));
      return;
    }
    setToolStatus(statusEl, toolCall.status);
    return;
  }

  statusEl.className = 'claudian-tool-status claudian-write-edit-stats';
  statusEl.empty();
  statusEl.setAttribute('aria-label', getDiffStatsAriaLabel(stats));
  renderDiffStats(statusEl, stats);
}

function setGenericToolHeaderRight(statusEl: HTMLElement, toolCall: ToolCallInfo): void {
  if (toolCall.name === TOOL_APPLY_PATCH) {
    setApplyPatchHeaderRight(statusEl, toolCall);
    return;
  }
  if (toolCall.name === TOOL_BASH && toolCall.status === 'error'
    && toolCall.exitCode !== undefined && toolCall.exitCode !== 0) {
    setToolStatus(statusEl, toolCall.status, t('chat.tools.exitCode', { code: toolCall.exitCode }));
    return;
  }

  setToolStatus(statusEl, toolCall.status);
}

export function renderTodoWriteResult(
  container: HTMLElement,
  input: Record<string, unknown>
): void {
  container.empty();
  container.addClass('claudian-todo-panel-content');
  container.addClass('claudian-todo-list-container');

  const todos = input.todos as TodoItem[] | undefined;
  if (!todos || !Array.isArray(todos)) {
    const item = container.createSpan({ cls: 'claudian-tool-result-item' });
    item.setText(t('chat.tools.tasksUpdated'));
    return;
  }

  renderTodoItems(container, todos);
}

interface ToolElementStructure {
  toolEl: HTMLElement;
  header: HTMLElement;
  iconEl: HTMLElement;
  nameEl: HTMLElement;
  summaryEl: HTMLElement;
  statusEl: HTMLElement;
  content: HTMLElement;
  currentTaskEl: HTMLElement | null;
  getAriaLabel: () => string;
  setExpanded: (expanded: boolean) => void;
}

const toolHeaderRefreshers = new WeakMap<HTMLElement, (tool: ToolCallInfo) => void>();

/** Updates input presentation without settling the tool or rendering its output. */
export function refreshToolCallHeader(toolEl: HTMLElement | undefined, tool: ToolCallInfo): void {
  if (toolEl) toolHeaderRefreshers.get(toolEl)?.(tool);
}

export interface ToolCallRenderOptions {
  initiallyExpanded?: boolean;
  onOpenFile?: (fileReference: FileReference) => void;
  onPreviewImage?: (image: HTMLImageElement) => void;
}

export function getToolFilePath(toolCall: ToolCallInfo): FileReference | undefined {
  const displayedName = toolCall.presentation?.name;
  const presentationFileTool = displayedName === TOOL_READ || displayedName === TOOL_WRITE || displayedName === TOOL_EDIT;
  const fileTools: string[] = [TOOL_READ, TOOL_WRITE, TOOL_EDIT];
  if (!presentationFileTool && !fileTools.includes(toolCall.name)) {
    return undefined;
  }
  const filePath = presentationFileTool ? toolCall.presentation?.summary : toolCall.input.file_path;
  return typeof filePath === 'string' && filePath.trim() ? parseFileReference(filePath) : undefined;
}

const fileSummaryBindings = new WeakMap<HTMLElement, {
  reference: FileReference | undefined;
  open: ((fileReference: FileReference) => void) | undefined;
}>();

export function makeFileSummaryInteractive(
  summaryEl: HTMLElement,
  fileReference: FileReference | undefined,
  onOpenFile: ((fileReference: FileReference) => void) | undefined,
): void {
  let binding = fileSummaryBindings.get(summaryEl);
  if (!binding) {
    if (!onOpenFile) return;
    binding = { reference: fileReference, open: onOpenFile };
    fileSummaryBindings.set(summaryEl, binding);
    const current = binding;
    const open = (event: Event) => {
      if (!current.reference || !current.open) return;
      event.stopPropagation();
      current.open(current.reference);
    };
    summaryEl.addEventListener('click', open);
    summaryEl.addEventListener('keydown', (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && current.reference && current.open) {
        event.preventDefault();
        open(event);
      }
    });
  }
  binding.reference = fileReference;
  binding.open = onOpenFile;
  if (!fileReference || !onOpenFile) {
    summaryEl.removeClass('claudian-tool-file-link');
    for (const name of ['role', 'tabindex', 'title']) summaryEl.removeAttribute(name);
    return;
  }

  summaryEl.addClass('claudian-tool-file-link');
  summaryEl.setAttribute('role', 'link');
  summaryEl.setAttribute('tabindex', '0');
  summaryEl.setAttribute('title', `Open ${fileReference.path}`);
}

function getToolDisclosureLabel(toolCall: ToolCallInfo): string {
  return getToolLabel(toolCall.name, toolCall.input, toolCall.presentation);
}

/** Normalized read/navigation summaries are compact unless backed by a terminal command. */
export function canExpandToolCall(toolCall: ToolCallInfo): boolean {
  if (toolCall.status === 'error' || toolCall.status === 'blocked' || toolCall.status === 'cancelled' || toolCall.status === 'unknown' || toolCall.resultImages?.length) return true;
  if (toolCall.name === TOOL_BASH && toolCall.status === 'completed' && toolCall.exploration?.actions?.length) return true;
  const name = toolCall.presentation?.name ?? toolCall.name;
  const summaryTools: string[] = [TOOL_READ, TOOL_GREP, TOOL_GLOB, TOOL_LS, TOOL_SKILL, 'Find', 'List'];
  return !summaryTools.includes(name);
}

const toolCollapseStates = new WeakMap<HTMLElement, CollapsibleState>();

export function syncToolDisclosure(
  toolEl: HTMLElement, header: HTMLElement, content: HTMLElement, toolCall: ToolCallInfo,
): void {
  const expandable = canExpandToolCall(toolCall);
  toolEl.toggleClass('claudian-tool-call--expandable', expandable);
  if (expandable) {
    header.setAttribute('role', 'button');
    header.setAttribute('tabindex', '0');
    header.setAttribute('aria-expanded', String(toolEl.hasClass('expanded')));
    header.setAttribute('aria-label', t(toolEl.hasClass('expanded') ? 'chat.rendering.collapse' : 'chat.rendering.expand', { label: getToolDisclosureLabel(toolCall) }));
  } else {
    for (const attribute of ['role', 'tabindex', 'aria-expanded', 'aria-label']) header.removeAttribute(attribute);
    toolEl.removeClass('expanded');
    content.addClass('claudian-hidden');
    const collapseState = toolCollapseStates.get(toolEl);
    if (collapseState) collapseState.isExpanded = false;
    toolCall.isExpanded = false;
  }
}

function createToolElementStructure(
  parentEl: HTMLElement,
  toolCall: ToolCallInfo,
  onOpenFile?: (fileReference: FileReference) => void,
  onPreviewImage?: (image: HTMLImageElement) => void,
): ToolElementStructure {
  let currentTool = toolCall;
  const toolEl = parentEl.createDiv({ cls: 'claudian-tool-call' });
  if (toolCall.name === TOOL_BASH) {
    toolEl.addClass('claudian-tool-call-bash');
  }

  const header = toolEl.createDiv({ cls: 'claudian-tool-header' });
  header.setAttribute('tabindex', '0');
  header.setAttribute('role', 'button');

  const iconEl = header.createSpan({ cls: 'claudian-tool-icon' });
  iconEl.setAttribute('aria-hidden', 'true');
  const nameEl = header.createSpan({ cls: 'claudian-tool-name' });
  const summaryEl = header.createSpan({ cls: 'claudian-tool-summary' });
  let currentIcon: string | undefined;
  const updateHeader = (tool: ToolCallInfo) => {
    const presentation = tool.presentation;
    const summary = getToolSummary(tool.name, tool.input, presentation);
    const name = getToolName(tool.name, tool.input, presentation);
    const icon = tool.name.startsWith('mcp__') ? tool.name
      : presentation?.name === 'Find' ? TOOL_GREP
        : presentation?.name === 'List' ? TOOL_LS : presentation?.name ?? tool.name;
    if (currentIcon !== icon) {
      iconEl.empty();
      setToolIcon(iconEl, icon);
      currentIcon = icon;
    }
    nameEl.setText(name);
    nameEl.setAttribute('title', name);
    summaryEl.setText(summary);
    header.toggleClass('claudian-tool-header--command', tool.name === TOOL_BASH && name === TOOL_BASH && !!summary.trim());
    makeFileSummaryInteractive(summaryEl, getToolFilePath(tool), onOpenFile);
  };
  updateHeader(toolCall);

  const currentTaskEl = toolCall.name === TOOL_TODO_WRITE
    ? createCurrentTaskPreview(header, toolCall.input)
    : null;

  const refreshDuration = attachToolDuration(header, toolCall);
  const statusEl = header.createSpan({ cls: 'claudian-tool-status' });

  const content = toolEl.createDiv({ cls: 'claudian-tool-content' });
  if (onPreviewImage) toolImagePreviewHandlers.set(content, onPreviewImage);

  const getAriaLabel = () => getToolDisclosureLabel(currentTool);
  toolHeaderRefreshers.set(toolEl, (tool) => {
    currentTool = tool;
    refreshDuration(tool);
    updateHeader(tool);
    syncToolDisclosure(toolEl, header, content, tool);
  });
  const setExpanded = (expanded: boolean) => { currentTool.isExpanded = expanded; };
  return { toolEl, header, iconEl, nameEl, summaryEl, statusEl, content, currentTaskEl, getAriaLabel, setExpanded };
}

function formatAnswer(raw: unknown): string {
  if (Array.isArray(raw)) return raw.join(', ');
  if (typeof raw === 'string') return raw;
  return '';
}

function resolveAskUserAnswers(toolCall: ToolCallInfo): Record<string, unknown> | undefined {
  if (toolCall.resolvedAnswers) return toolCall.resolvedAnswers;

  const parsed = extractResolvedAnswersFromResultText(toolCall.result);
  if (parsed) {
    toolCall.resolvedAnswers = parsed;
    return parsed;
  }

  return undefined;
}

function renderAskUserQuestionResult(container: HTMLElement, toolCall: ToolCallInfo): boolean {
  container.empty();
  const questions = toolCall.input.questions as AskUserQuestionItem[] | undefined;
  const answers = resolveAskUserAnswers(toolCall);
  if (!questions || !Array.isArray(questions) || !answers) return false;

  const reviewEl = container.createDiv({ cls: 'claudian-ask-review' });
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const answer = formatAnswer(
      (q.id && Object.hasOwn(answers, q.id) ? answers[q.id] : undefined)
        ?? (Object.hasOwn(answers, q.question) ? answers[q.question] : undefined)
    );
    const displayAnswer = q.isSecret === true && answer ? '••••••••' : answer;
    const pairEl = reviewEl.createDiv({ cls: 'claudian-ask-review-pair' });
    const bodyEl = pairEl.createDiv({ cls: 'claudian-ask-review-body' });
    bodyEl.createDiv({ text: q.question, cls: 'claudian-ask-review-q-text' });
    bodyEl.createDiv({
      text: displayAnswer || 'Not answered',
      cls: answer ? 'claudian-ask-review-a-text' : 'claudian-ask-review-empty',
    });
  }

  return true;
}

function renderAskUserQuestionFallback(container: HTMLElement, toolCall: ToolCallInfo, initialText?: string): void {
  container.empty();

  const questions = Array.isArray(toolCall.input.questions)
    ? toolCall.input.questions as AskUserQuestionItem[]
    : [];

  if (questions.length === 0) {
    contentFallback(container, initialText || toolCall.result || 'Waiting for answer...');
    return;
  }

  if (initialText || toolCall.result) {
    container.createDiv({
      cls: 'claudian-ask-review-prompt',
      text: initialText || toolCall.result || 'Waiting for answer...',
    });
  }

  for (let questionIndex = 0; questionIndex < questions.length; questionIndex++) {
    const question = questions[questionIndex];
    const reviewEl = container.createDiv({ cls: 'claudian-ask-review' });
    const pairEl = reviewEl.createDiv({ cls: 'claudian-ask-review-pair' });
    const bodyEl = pairEl.createDiv({ cls: 'claudian-ask-review-body' });
    bodyEl.createDiv({ text: question.question, cls: 'claudian-ask-review-q-text' });

    if (!Array.isArray(question.options) || question.options.length === 0) {
      bodyEl.createDiv({ cls: 'claudian-ask-review-empty', text: t('chat.tools.noOptions') });
      continue;
    }

    const listEl = bodyEl.createDiv({ cls: 'claudian-ask-list' });
    question.options.forEach((option) => {
      renderAskUserQuestionOption(listEl, option, question.multiSelect === true);
    });
  }
}

function renderAskUserQuestionOption(
  parentEl: HTMLElement,
  option: AskUserQuestionOption,
  isMultiSelect: boolean,
): void {
  const itemEl = parentEl.createDiv({ cls: 'claudian-ask-item is-disabled' });

  if (isMultiSelect) {
    itemEl.createDiv({ cls: 'claudian-ask-check', attr: { 'aria-hidden': 'true' } });
  } else {
    itemEl.createDiv({ cls: 'claudian-ask-radio', attr: { 'aria-hidden': 'true' } });
  }

  const contentEl = itemEl.createDiv({ cls: 'claudian-ask-item-content' });
  const labelRowEl = contentEl.createDiv({ cls: 'claudian-ask-label-row' });
  labelRowEl.createDiv({ cls: 'claudian-ask-item-label', text: option.label });

  if (option.description) {
    contentEl.createDiv({ cls: 'claudian-ask-item-desc', text: option.description });
  }
}

function contentFallback(container: HTMLElement, text: string): void {
  const resultRow = container.createDiv({ cls: 'claudian-tool-result-row' });
  const resultText = resultRow.createSpan({ cls: 'claudian-tool-result-text' });
  resultText.setText(text);
}

function createToolCopyButton(
  parentEl: HTMLElement,
  cls: string,
  text: string,
  label: string,
): HTMLButtonElement {
  const copyBtn = parentEl.createEl('button', {
    cls,
    attr: {
      type: 'button',
      'aria-label': label,
      'data-tooltip-position': 'top',
    },
  });
  setIcon(copyBtn, 'copy');
  let feedbackTimeout: number | undefined;
  copyBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const clipboard = copyBtn.ownerDocument.defaultView?.navigator.clipboard ?? navigator.clipboard;
    if (!clipboard) {
      new Notice(t('chat.tools.copyFailed'));
      return;
    }
    void clipboard.writeText(text).then(() => {
      copyBtn.empty();
      setIcon(copyBtn, 'check');
      copyBtn.setAttribute('aria-label', t('chat.rendering.copied'));
      copyBtn.classList.add('copied');
      const owner = copyBtn.ownerDocument.defaultView ?? window;
      if (feedbackTimeout) owner.clearTimeout(feedbackTimeout);
      feedbackTimeout = owner.setTimeout(() => {
        copyBtn.empty();
        setIcon(copyBtn, 'copy');
        copyBtn.setAttribute('aria-label', label);
        copyBtn.classList.remove('copied');
        feedbackTimeout = undefined;
      }, 1500);
    }, () => {
      new Notice(t('chat.tools.copyFailed'));
    });
  });
  return copyBtn;
}

const BASH_COMMAND_COLLAPSE_LINES = 3;
const BASH_COMMAND_COLLAPSE_CHARS = 180;

function isCollapsibleBashCommand(command: string): boolean {
  return command.length > BASH_COMMAND_COLLAPSE_CHARS
    || command.split('\n').length > BASH_COMMAND_COLLAPSE_LINES;
}

function getExecInputSource(input: Record<string, unknown>): { text: string; isShellCommand: boolean } {
  const shellCmd = getInputText(input, 'command') || getInputText(input, 'cmd');
  if (shellCmd) return { text: shellCmd, isShellCommand: true };
  const script = getInputText(input, 'raw') || getInputText(input, 'value') || getInputText(input, 'code');
  return { text: script, isShellCommand: false };
}

function renderBashContent(
  container: HTMLElement,
  input: Record<string, unknown>,
  result: string,
  initialText?: string,
  hasResultImages = false,
  exitCode?: number,
  isExecEnvelope = false,
): void {
  const resolved = isExecEnvelope
    ? getExecInputSource(input)
    : { text: (input.command as string) || '', isShellCommand: true };
  const command = resolved.text;
  const displayCommand = command
    ? (resolved.isShellCommand ? `$ ${command}` : command)
    : '';
  const cwd = (typeof input.cwd === 'string' && input.cwd.trim())
    || (typeof input.workdir === 'string' && input.workdir.trim())
    || '';
  if (command || cwd) {
    const cmdEl = container.createDiv({ cls: 'claudian-tool-bash-command' });
    const bodyEl = cmdEl.createDiv({ cls: 'claudian-tool-bash-command-body' });
    if (cwd) {
      bodyEl.createDiv({ cls: 'claudian-tool-bash-cwd', text: cwd });
    }
    if (command) {
      const collapsible = isCollapsibleBashCommand(command);
      const commandTextEl = bodyEl.createSpan({
        cls: `claudian-tool-bash-command-text${collapsible ? ' is-collapsed' : ''}`,
        text: displayCommand,
      });
      if (collapsible) {
        let expanded = false;
        const toggleBtn = bodyEl.createEl('button', {
          cls: 'claudian-tool-bash-command-toggle',
          text: t('chat.tools.showMore'),
          attr: { type: 'button', 'aria-expanded': 'false' },
        });
        toggleBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          expanded = !expanded;
          commandTextEl.toggleClass('is-collapsed', !expanded);
          toggleBtn.setAttribute('aria-expanded', String(expanded));
          toggleBtn.setText(t(expanded ? 'chat.tools.showLess' : 'chat.tools.showMore'));
        });
      }
      createToolCopyButton(cmdEl, 'claudian-tool-copy-command', command, t('chat.tools.copyCommand'));
    }
  }
  if (initialText) {
    contentFallback(container, initialText);
  } else if (result) {
    const outputEl = container.createDiv({ cls: 'claudian-tool-output-block' });
    createToolCopyButton(outputEl, 'claudian-tool-copy-output', result, t('chat.tools.copyOutput'));
    renderLinesExpanded(outputEl, result, 20, { allowFullOutput: true, tail: true });
  } else if (!hasResultImages) {
    container.createDiv({ cls: 'claudian-tool-empty', text: t('chat.tools.noResult') });
  }
  if (exitCode !== undefined) {
    const exitEl = container.createDiv({
      cls: 'claudian-tool-exit',
      text: exitCode === 0 ? t('chat.tools.exitSuccess') : t('chat.tools.exitCode', { code: exitCode }),
    });
    if (exitCode !== 0) exitEl.addClass('claudian-tool-exit--error');
  }
}

function createCurrentTaskPreview(
  header: HTMLElement,
  input: Record<string, unknown>
): HTMLElement {
  const currentTaskEl = header.createSpan({ cls: 'claudian-tool-current' });
  const currentTask = getCurrentTask(input);
  if (currentTask) {
    currentTaskEl.setText(currentTask.activeForm);
  }
  return currentTaskEl;
}

function createTodoToggleHandler(
  currentTaskEl: HTMLElement | null,
  statusEl: HTMLElement | null,
  onExpandChange?: (expanded: boolean) => void
): (expanded: boolean) => void {
  return (expanded: boolean) => {
    if (onExpandChange) onExpandChange(expanded);
    if (currentTaskEl) {
      currentTaskEl.toggleClass('claudian-hidden', expanded);
    }
    if (statusEl) {
      statusEl.toggleClass('claudian-hidden', expanded);
    }
  };
}

function renderToolContent(
  content: HTMLElement,
  toolCall: ToolCallInfo,
  initialText?: string
): void {
  if (toolCall.name === TOOL_TODO_WRITE) {
    content.addClass('claudian-tool-content-todo');
    renderTodoWriteResult(content, toolCall.input);
  } else if (toolCall.name === TOOL_ASK_USER_QUESTION) {
    content.addClass('claudian-tool-content-ask');
    if (toolCall.input.replyMode === 'user-message' && !toolCall.resolvedAnswers) {
      renderAskUserQuestionFallback(
        content,
        toolCall,
        toolCall.questionStatus === 'pending'
          ? 'Answer in the question panel below.'
          : toolCall.questionStatus === 'expired' ? 'Question expired.' : 'Question sent. Awaiting your reply.',
      );
    } else if (initialText) {
      renderAskUserQuestionFallback(content, toolCall, 'Waiting for answer...');
    } else if (!renderAskUserQuestionResult(content, toolCall)) {
      renderAskUserQuestionFallback(content, toolCall);
    }
  } else if (toolCall.name === TOOL_BASH || toolCall.name === 'exec') {
    renderBashContent(
      content,
      toolCall.input,
      toolCall.result ?? '',
      initialText,
      !!toolCall.resultImages?.length,
      toolCall.exitCode,
      toolCall.name === 'exec',
    );
    if (toolCall.resultImages?.length) renderResultImages(content, toolCall.resultImages);
  } else if (initialText) {
    contentFallback(content, initialText);
  } else {
    renderExpandedContent(
      content,
      toolCall.name,
      toolCall.result,
      toolCall.input,
      toolCall.resultFormat,
      toolCall.resultImages,
      toolCall.exitCode,
    );
  }
}

export function renderToolCall(
  parentEl: HTMLElement,
  toolCall: ToolCallInfo,
  toolCallElements: Map<string, HTMLElement>,
  options: ToolCallRenderOptions = {}
): HTMLElement {
  const { toolEl, header, statusEl, content, currentTaskEl, getAriaLabel, setExpanded } =
    createToolElementStructure(parentEl, toolCall, options.onOpenFile, options.onPreviewImage);

  toolEl.dataset.toolId = toolCall.id;
  toolCallElements.set(toolCall.id, toolEl);

  setGenericToolHeaderRight(statusEl, toolCall);

  renderToolContent(content, toolCall, 'Running...');

  const initiallyExpanded = canExpandToolCall(toolCall) && (options.initiallyExpanded ?? false);
  const state = { isExpanded: initiallyExpanded };
  toolCollapseStates.set(toolEl, state);
  toolCall.isExpanded = initiallyExpanded;
  const todoStatusEl = toolCall.name === TOOL_TODO_WRITE ? statusEl : null;
  setupCollapsible(toolEl, header, content, state, {
    initiallyExpanded,
    canToggle: () => toolEl.hasClass('claudian-tool-call--expandable'),
    onToggle: createTodoToggleHandler(currentTaskEl, todoStatusEl, setExpanded),
    baseAriaLabel: getAriaLabel,
  });

  syncToolDisclosure(toolEl, header, content, toolCall);
  return toolEl;
}

export function updateToolCallResult(
  toolId: string,
  toolCall: ToolCallInfo,
  toolCallElements: Map<string, HTMLElement>
) {
  const toolEl = toolCallElements.get(toolId);
  if (!toolEl) return;
  refreshToolCallHeader(toolEl, toolCall);
  const header = toolEl.querySelector<HTMLElement>('.claudian-tool-header');
  const details = toolEl.querySelector<HTMLElement>('.claudian-tool-content');
  if (header && details) syncToolDisclosure(toolEl, header, details, toolCall);

  if (toolCall.name === TOOL_TODO_WRITE) {
    const statusEl = toolEl.querySelector('.claudian-tool-status') as HTMLElement;
    if (statusEl) {
      if (toolCall.status === 'cancelled' || toolCall.status === 'error') setToolStatus(statusEl, toolCall.status);
      else setTodoWriteStatus(statusEl, toolCall.input);
    }
    const content = toolEl.querySelector('.claudian-tool-content') as HTMLElement;
    if (content) {
      renderTodoWriteResult(content, toolCall.input);
    }
    const nameEl = toolEl.querySelector('.claudian-tool-name') as HTMLElement;
    if (nameEl) {
      nameEl.setText(getToolName(toolCall.name, toolCall.input));
      nameEl.setAttribute('title', getToolName(toolCall.name, toolCall.input));
    }
    const currentTaskEl = toolEl.querySelector('.claudian-tool-current') as HTMLElement;
    if (currentTaskEl) {
      const currentTask = getCurrentTask(toolCall.input);
      currentTaskEl.setText(currentTask ? currentTask.activeForm : '');
    }
    return;
  }

  const statusEl = toolEl.querySelector('.claudian-tool-status') as HTMLElement;
  if (statusEl) {
    setGenericToolHeaderRight(statusEl, toolCall);
  }

  if (toolCall.name === TOOL_ASK_USER_QUESTION) {
    const content = toolEl.querySelector('.claudian-tool-content') as HTMLElement;
    if (content) {
      content.addClass('claudian-tool-content-ask');
      if (!renderAskUserQuestionResult(content, toolCall)) {
        renderAskUserQuestionFallback(content, toolCall);
      }
    }
    return;
  }

  const content = toolEl.querySelector<HTMLElement>('.claudian-tool-content');
  if (content) {
    content.empty();
    renderExpandedContent(
      content,
      toolCall.name,
      toolCall.result,
      toolCall.input,
      toolCall.resultFormat,
      toolCall.resultImages,
      toolCall.exitCode,
    );
    const failedBash = toolCall.name === TOOL_BASH
      && (toolCall.status === 'error' || (toolCall.exitCode !== undefined && toolCall.exitCode !== 0));
    if (failedBash && !toolEl.hasClass('expanded') && canExpandToolCall(toolCall) && header) {
      const collapseState = toolCollapseStates.get(toolEl);
      if (collapseState) {
        expandElement(toolEl, header, content, collapseState);
      } else {
        toolEl.addClass('expanded');
        content.removeClass('claudian-hidden');
      }
      toolCall.isExpanded = true;
      syncToolDisclosure(toolEl, header, content, toolCall);
    }
  }
}

/** For stored (non-streaming) tool calls — collapsed by default. */
export function renderStoredToolCall(
  parentEl: HTMLElement,
  toolCall: ToolCallInfo,
  options: ToolCallRenderOptions = {}
): HTMLElement {
  const { toolEl, header, statusEl, content, currentTaskEl, getAriaLabel, setExpanded } =
    createToolElementStructure(parentEl, toolCall, options.onOpenFile, options.onPreviewImage);
  toolEl.dataset.toolId = toolCall.id;

  if (toolCall.name === TOOL_TODO_WRITE && toolCall.status !== 'cancelled' && toolCall.status !== 'error') {
    setTodoWriteStatus(statusEl, toolCall.input);
  } else {
    setGenericToolHeaderRight(statusEl, toolCall);
  }

  let contentRendered = false;
  const renderContentOnce = () => {
    if (contentRendered) return;
    renderToolContent(content, toolCall);
    contentRendered = true;
  };
  const deferContent = toolCall.status !== 'running'
    && toolCall.name !== TOOL_ASK_USER_QUESTION
    && toolCall.name !== TOOL_TODO_WRITE;
  if (!deferContent || options.initiallyExpanded) renderContentOnce();

  const state = { isExpanded: false };
  toolCollapseStates.set(toolEl, state);
  const todoStatusEl = toolCall.name === TOOL_TODO_WRITE ? statusEl : null;
  setupCollapsible(toolEl, header, content, state, {
    initiallyExpanded: canExpandToolCall(toolCall) && (options.initiallyExpanded ?? false),
    canToggle: () => toolEl.hasClass('claudian-tool-call--expandable'),
    beforeToggle: (expanded) => {
      if (expanded) renderContentOnce();
    },
    onToggle: createTodoToggleHandler(currentTaskEl, todoStatusEl, setExpanded),
    baseAriaLabel: getAriaLabel,
  });

  syncToolDisclosure(toolEl, header, content, toolCall);
  return toolEl;
}
