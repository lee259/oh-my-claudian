/**
 * Shared Codex tool normalization layer.
 *
 * Used by both live execution normalization and CodexHistoryStore (history reload)
 * to ensure tool identity parity between live and restored conversations.
 */

import { extractToolResultContent } from '@/core/tools/toolResultContent';
import type { ToolCallPresentation } from '@/core/types';

import { presentCodexImageTool } from './CodexToolPresentation';

// ---------------------------------------------------------------------------
// Tool name normalization
// ---------------------------------------------------------------------------

const TOOL_NAME_MAP: Record<string, string> = {
  command_execution: 'Bash',
  shell_command: 'Bash',
  shell: 'Bash',
  exec_command: 'Bash',
  update_plan: 'TodoWrite',
  request_user_input: 'AskUserQuestion',
  request_user_input_async: 'AskUserQuestion',
  view_image: 'Read',
  web_search: 'WebSearch',
  web_search_call: 'WebSearch',
  file_change: 'apply_patch',
};

/** Native Codex tools that should NOT be remapped. */
const NATIVE_TOOLS = new Set([
  'apply_patch',
  'write_stdin',
  'spawn_agent',
  'send_input',
  'wait',
  'wait_agent',
  'resume_agent',
  'close_agent',
]);

const INTERNAL_TOOL_NAMESPACES = new Set(['history', 'notes']);
const INTERNAL_TOOL_NAMES = new Set(['new_context', 'get_context_remaining']);

/** Returns whether an app-server tool call belongs to Codex's private context machinery. */
export function isCodexInternalToolCall(rawName: string | undefined, namespace?: unknown): boolean {
  if (typeof namespace === 'string' && INTERNAL_TOOL_NAMESPACES.has(namespace)) return true;
  return INTERNAL_TOOL_NAMES.has(rawName ?? '');
}

/** Compares a decoded script request with the native app-server item that completes it. */
export function codexToolRequestsMatch(
  name: string,
  requested: Record<string, unknown>,
  native: Record<string, unknown>,
): boolean {
  if (name !== 'WebSearch') return stableValueKey(requested) === stableValueKey(native);
  if (Array.isArray(requested.actions) && requested.actions.length > 1) {
    return requested.actions.some(action => (
      action !== null && typeof action === 'object' && !Array.isArray(action)
      && codexToolRequestsMatch(name, action as Record<string, unknown>, native)
    ));
  }

  const requestedWeb = normalizeComparedWebInput(requested);
  const nativeWeb = normalizeComparedWebInput(native);
  if (nativeWeb.actionType === 'other'
    && (requestedWeb.actionType === 'open_page' || requestedWeb.actionType === 'click')) return true;
  if (nativeWeb.actionType === 'find_in_page' && !nativeWeb.url) delete requestedWeb.url;
  return stableValueKey(requestedWeb) === stableValueKey(nativeWeb);
}

function normalizeComparedWebInput(input: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...input };
  if (normalized.actionType === 'open_page' || normalized.actionType === 'find_in_page') {
    delete normalized.query;
    delete normalized.queries;
  } else if (Array.isArray(normalized.queries) && normalized.queries.length > 0) {
    normalized.query = normalized.queries[0];
    if (normalized.queries.length === 1) delete normalized.queries;
  }
  return normalized;
}

function stableValueKey(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValueKey).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableValueKey(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** Formats safe native web search sources for the existing tool-result link renderer. */
export function formatCodexWebSearchResults(results: unknown): string | undefined {
  if (!Array.isArray(results)) return undefined;

  const links = results.flatMap(result => {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return [];
    const item = result as Record<string, unknown>;
    if (typeof item.title !== 'string' || typeof item.url !== 'string') return [];

    const title = item.title.trim();
    const url = item.url.trim();
    if (!title || !url) return [];

    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return [];
      return [{ title, url }];
    } catch {
      return [];
    }
  });

  return links.length > 0 ? `Links: ${JSON.stringify(links)}` : undefined;
}

export function normalizeCodexToolName(rawName: string | undefined): string {
  if (!rawName) return 'tool';
  if (NATIVE_TOOLS.has(rawName)) return rawName;
  return Object.hasOwn(TOOL_NAME_MAP, rawName) ? TOOL_NAME_MAP[rawName] : rawName;
}

export interface NormalizedCodexToolCall {
  name: string;
  input: Record<string, unknown>;
  presentation?: ToolCallPresentation;
}

export interface DecodedCodexExecEnvelopeCall extends NormalizedCodexToolCall {
  rawName: string;
  rawInput: Record<string, unknown>;
}

export function normalizeCodexToolCall(
  rawName: string | undefined,
  rawInput: Record<string, unknown>,
): NormalizedCodexToolCall {
  const nestedCalls = rawName === 'exec' ? decodeCodexExecEnvelope(rawInput) : null;
  if (nestedCalls?.length === 1) {
    return nestedCalls[0];
  }

  const presentation = presentCodexImageTool(rawName);
  return {
    name: normalizeCodexToolName(rawName),
    input: normalizeCodexToolInput(rawName, rawInput),
    ...(presentation ? { presentation } : {}),
  };
}

export function decodeCodexExecEnvelope(
  input: Record<string, unknown>,
): NormalizedCodexToolCall[] | null {
  return decodeCodexExecEnvelopeCalls(input)?.map(({ name, input: normalizedInput, presentation }) => ({
    name,
    input: normalizedInput,
    ...(presentation ? { presentation } : {}),
  })) ?? null;
}

export function decodeCodexExecEnvelopeCalls(
  input: Record<string, unknown>,
): DecodedCodexExecEnvelopeCall[] | null {
  const source = firstNonEmptyString(input.raw, input.value);
  if (!source) return null;

  const tokens = tokenizeExecEnvelope(source);
  if (!tokens) return null;

  const calls = findExecEnvelopeToolCalls(tokens);
  if (!calls || calls.length === 0) return null;

  const decodedCalls: DecodedCodexExecEnvelopeCall[] = [];
  for (const call of calls) {
    const rawInput = decodeExecEnvelopeToolInput(tokens, call);
    if (!rawInput) return null;
    const presentation = presentCodexImageTool(call.name);
    decodedCalls.push({
      rawName: call.name,
      rawInput,
      name: normalizeCodexToolName(call.name),
      input: normalizeCodexToolInput(call.name, rawInput),
      ...(presentation ? { presentation } : {}),
    });
  }

  return decodedCalls;
}

type JavaScriptTokenKind = 'identifier' | 'number' | 'string' | 'punctuation';

interface JavaScriptToken {
  kind: JavaScriptTokenKind;
  value: string;
}

interface ExecEnvelopeToolCall {
  name: string;
  toolTokenIndex: number;
  openParenTokenIndex: number;
}

function tokenizeExecEnvelope(source: string): JavaScriptToken[] | null {
  const tokens: JavaScriptToken[] = [];

  for (let index = 0; index < source.length;) {
    const char = source[index] ?? '';
    const next = source[index + 1] ?? '';

    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (char === '/' && next === '/') {
      const lineEnd = source.indexOf('\n', index + 2);
      index = lineEnd === -1 ? source.length : lineEnd + 1;
      continue;
    }

    if (char === '/' && next === '*') {
      const commentEnd = source.indexOf('*/', index + 2);
      if (commentEnd === -1) return null;
      index = commentEnd + 2;
      continue;
    }

    if (char === '"' || char === "'") {
      const stringToken = readJavaScriptStringToken(source, index);
      if (!stringToken) return null;
      tokens.push({ kind: 'string', value: stringToken.value });
      index = stringToken.end;
      continue;
    }

    if (char === '`') {
      const template = readStaticTemplateToken(source, index);
      if (!template) return null;
      tokens.push({ kind: 'string', value: template.value });
      index = template.end;
      continue;
    }

    // Slash expressions require a full JavaScript lexer.
    if (char === '/') return null;

    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[\w$]/.test(source[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'identifier', value: source.slice(index, end) });
      index = end;
      continue;
    }

    if (/\d/.test(char)) {
      const numberMatch = source.slice(index).match(/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (!numberMatch) return null;
      tokens.push({ kind: 'number', value: numberMatch[0] });
      index += numberMatch[0].length;
      continue;
    }

    tokens.push({ kind: 'punctuation', value: char });
    index += 1;
  }

  return tokens;
}

function readStaticTemplateToken(source: string, startIndex: number): { value: string; end: number } | null {
  // Decode literal templates only. Interpolation and unsupported escapes stay opaque.
  const match = /^`((?:[^`\\$]|\$(?!\{)|\\[`\\$])*)`/.exec(source.slice(startIndex));
  if (!match) return null;

  return {
    value: match[1].replace(/\r\n?/g, '\n').replace(/\\([`\\$])/g, '$1'),
    end: startIndex + match[0].length,
  };
}

function readJavaScriptStringToken(
  source: string,
  startIndex: number,
): { value: string; end: number } | null {
  const quote = source[startIndex];
  if (quote !== '"' && quote !== "'") return null;

  for (let index = startIndex + 1; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] !== quote) continue;

    const literal = source.slice(startIndex, index + 1);
    if (quote === '"') {
      try {
        const parsed = JSON.parse(literal) as unknown;
        return typeof parsed === 'string' ? { value: parsed, end: index + 1 } : null;
      } catch {
        return null;
      }
    }

    return {
      value: decodeSingleQuotedString(literal.slice(1, -1)),
      end: index + 1,
    };
  }

  return null;
}

function findExecEnvelopeToolCalls(
  tokens: readonly JavaScriptToken[],
): ExecEnvelopeToolCall[] | null {
  const calls: ExecEnvelopeToolCall[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const toolsToken = tokens[index];
    const previousToken = tokens[index - 1];
    if (
      toolsToken?.kind !== 'identifier'
      || toolsToken.value !== 'tools'
      || previousToken?.value === '.'
    ) {
      continue;
    }

    const dotToken = tokens[index + 1];
    const nameToken = tokens[index + 2];
    const openParenToken = tokens[index + 3];
    if (
      dotToken?.value !== '.'
      || nameToken?.kind !== 'identifier'
      || openParenToken?.value !== '('
    ) {
      return null;
    }

    calls.push({
      name: nameToken.value,
      toolTokenIndex: index,
      openParenTokenIndex: index + 3,
    });
  }

  return calls;
}

function decodeExecEnvelopeToolInput(
  tokens: readonly JavaScriptToken[],
  call: ExecEnvelopeToolCall,
): Record<string, unknown> | null {
  const closeParenTokenIndex = findMatchingToken(tokens, call.openParenTokenIndex, '(', ')');
  if (closeParenTokenIndex === null) return null;
  if (call.name === 'apply_patch') {
    // Only one complete literal or identifier is a supported patch argument.
    if (closeParenTokenIndex !== call.openParenTokenIndex + 2) return null;
    const patch = extractApplyPatch(tokens, call);
    return patch ? { patch } : null;
  }

  if (call.openParenTokenIndex + 1 === closeParenTokenIndex) return {};

  const parsedArgument = parseStaticJavaScriptValue(tokens, call.openParenTokenIndex + 1);
  if (!parsedArgument || parsedArgument.nextTokenIndex !== closeParenTokenIndex) return null;

  if (
    parsedArgument.value
    && typeof parsedArgument.value === 'object'
    && !Array.isArray(parsedArgument.value)
  ) {
    return parsedArgument.value as Record<string, unknown>;
  }

  return { value: parsedArgument.value };
}

interface ParsedStaticJavaScriptValue {
  value: unknown;
  nextTokenIndex: number;
}

function parseStaticJavaScriptValue(
  tokens: readonly JavaScriptToken[],
  tokenIndex: number,
): ParsedStaticJavaScriptValue | null {
  const token = tokens[tokenIndex];
  if (!token) return null;

  if (token.kind === 'string') {
    return { value: token.value, nextTokenIndex: tokenIndex + 1 };
  }

  if (token.kind === 'number') {
    const value = Number(token.value);
    return Number.isFinite(value)
      ? { value, nextTokenIndex: tokenIndex + 1 }
      : null;
  }

  if (token.kind === 'identifier') {
    if (token.value === 'true') return { value: true, nextTokenIndex: tokenIndex + 1 };
    if (token.value === 'false') return { value: false, nextTokenIndex: tokenIndex + 1 };
    if (token.value === 'null') return { value: null, nextTokenIndex: tokenIndex + 1 };
    return null;
  }

  if (token.value === '-') {
    const numberToken = tokens[tokenIndex + 1];
    if (numberToken?.kind !== 'number') return null;
    const value = -Number(numberToken.value);
    return Number.isFinite(value)
      ? { value, nextTokenIndex: tokenIndex + 2 }
      : null;
  }

  if (token.value === '{') {
    return parseStaticJavaScriptObject(tokens, tokenIndex);
  }

  if (token.value === '[') {
    return parseStaticJavaScriptArray(tokens, tokenIndex);
  }

  return null;
}

function parseStaticJavaScriptObject(
  tokens: readonly JavaScriptToken[],
  openTokenIndex: number,
): ParsedStaticJavaScriptValue | null {
  const value: Record<string, unknown> = {};
  let tokenIndex = openTokenIndex + 1;

  while (tokenIndex < tokens.length) {
    const token = tokens[tokenIndex];
    if (token?.value === '}') {
      return { value, nextTokenIndex: tokenIndex + 1 };
    }
    if (token?.kind !== 'identifier' && token?.kind !== 'string') return null;
    if (tokens[tokenIndex + 1]?.value !== ':') return null;

    const parsedValue = parseStaticJavaScriptValue(tokens, tokenIndex + 2);
    if (!parsedValue) return null;
    value[token.value] = parsedValue.value;
    tokenIndex = parsedValue.nextTokenIndex;

    const separator = tokens[tokenIndex]?.value;
    if (separator === ',') {
      tokenIndex += 1;
      continue;
    }
    if (separator !== '}') return null;
  }

  return null;
}

function parseStaticJavaScriptArray(
  tokens: readonly JavaScriptToken[],
  openTokenIndex: number,
): ParsedStaticJavaScriptValue | null {
  const value: unknown[] = [];
  let tokenIndex = openTokenIndex + 1;

  while (tokenIndex < tokens.length) {
    if (tokens[tokenIndex]?.value === ']') {
      return { value, nextTokenIndex: tokenIndex + 1 };
    }

    const parsedValue = parseStaticJavaScriptValue(tokens, tokenIndex);
    if (!parsedValue) return null;
    value.push(parsedValue.value);
    tokenIndex = parsedValue.nextTokenIndex;

    const separator = tokens[tokenIndex]?.value;
    if (separator === ',') {
      tokenIndex += 1;
      continue;
    }
    if (separator !== ']') return null;
  }

  return null;
}

function extractApplyPatch(
  tokens: readonly JavaScriptToken[],
  call: ExecEnvelopeToolCall,
): string | null {
  const argumentToken = tokens[call.openParenTokenIndex + 1];
  if (argumentToken?.kind === 'string') return argumentToken.value;
  if (argumentToken?.kind !== 'identifier') return null;

  // Recognize only a straight-line literal initializer and literal appends.
  // Anything else (including conditional writes and shadowing) needs the original script.
  const name = argumentToken.value;
  let patch: string | null = null;
  let statementStart = 0;
  for (let i = 0; i < call.toolTokenIndex; i++) {
    const token = tokens[i];
    if (token.kind === 'punctuation' && (token.value === '{' || token.value === '}')) return null;
    if (token.kind !== 'identifier' || token.value !== name) continue;
    const previous = tokens[i - 1];
    if (previous?.kind === 'identifier' && ['const', 'let', 'var'].includes(previous.value)) {
      if (patch !== null || (i > 1 && tokens[i - 2].value !== ';')) return null;
      if (tokens[i + 1]?.value !== '=' || tokens[i + 2]?.kind !== 'string'
        || tokens[i + 3]?.value !== ';') return null;
      patch = tokens[i + 2].value;
      i += 3;
    } else if (patch !== null) {
      if (i !== statementStart || tokens[i + 1]?.value !== '+' || tokens[i + 2]?.value !== '='
        || tokens[i + 3]?.kind !== 'string' || tokens[i + 4]?.value !== ';') return null;
      patch += tokens[i + 3].value;
      i += 4;
    }
    statementStart = i + 1;
  }
  return patch;
}

function findMatchingToken(
  tokens: readonly JavaScriptToken[],
  openTokenIndex: number,
  open: string,
  close: string,
): number | null {
  let depth = 0;

  for (let index = openTokenIndex; index < tokens.length; index += 1) {
    if (tokens[index]?.kind !== 'punctuation') continue;
    const value = tokens[index].value;
    if (value === open) {
      depth += 1;
    } else if (value === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return null;
}

function decodeSingleQuotedString(value: string): string {
  return value.replace(/\\([\\'"nrtbfv0])/g, (_match, escaped: string) => {
    const escapes: Record<string, string> = {
      '\\': '\\',
      "'": "'",
      '"': '"',
      n: '\n',
      r: '\r',
      t: '\t',
      b: '\b',
      f: '\f',
      v: '\v',
      0: '\0',
    };
    return escapes[escaped] ?? escaped;
  });
}

// ---------------------------------------------------------------------------
// Tool input normalization
// ---------------------------------------------------------------------------

export function normalizeCodexToolInput(
  rawName: string | undefined,
  input: Record<string, unknown>,
): Record<string, unknown> {
  switch (rawName) {
    case 'command_execution':
    case 'shell_command':
    case 'shell':
    case 'exec_command':
      return { command: normalizeCommandValue(input.command ?? input.cmd ?? '') };

    case 'update_plan':
      return { todos: normalizeUpdatePlanTodos(input) };

    case 'request_user_input':
      return { questions: normalizeQuestions(input) };

    case 'request_user_input_async':
      return {
        questions: normalizeQuestions(input).map((question, index) => ({
          ...question,
          id: String(index),
          isOther: true,
        })),
        replyMode: 'user-message',
      };

    case 'view_image':
      return {
        ...input,
        file_path: stringifyCodexValue(input.path ?? input.file_path),
      };

    case 'web_search':
    case 'web_search_call':
      return normalizeWebSearchInput(input);

    case 'apply_patch':
      return normalizeApplyPatchInput(input);

    default:
      return input;
  }
}

function normalizeUpdatePlanTodos(input: Record<string, unknown>): Array<Record<string, unknown>> {
  const plan = input.plan;
  if (!Array.isArray(plan)) return [];

  return plan.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return { id: '', title: '', status: 'pending' };
    const item = entry as Record<string, unknown>;
    const text = stringifyCodexValue(item.step ?? item.title ?? item.content);
    return {
      id: stringifyCodexValue(item.id),
      content: text,
      activeForm: text,
      status: stringifyCodexValue(item.status) || 'pending',
    };
  });
}

function normalizeQuestions(input: Record<string, unknown>): Array<Record<string, unknown>> {
  const questions = input.questions;
  if (!Array.isArray(questions)) return [];

  return questions.map((entry: unknown, index: number) => {
    if (!entry || typeof entry !== 'object') {
      return {
        question: `Question ${index + 1}`,
        header: `Q${index + 1}`,
        options: [],
        multiSelect: false,
      };
    }
    const item = entry as Record<string, unknown>;
    const options = Array.isArray(item.options)
      ? item.options
          .map((option: unknown) => {
            if (typeof option === 'string') {
              return { label: option, description: '' };
            }
            if (!option || typeof option !== 'object') {
              return null;
            }
            const raw = option as Record<string, unknown>;
            const label = typeof raw.label === 'string' ? raw.label : '';
            const description = typeof raw.description === 'string' ? raw.description : '';
            if (!label) return null;
            return { label, description };
          })
          .filter((option): option is { label: string; description: string } => option !== null)
      : [];

    return {
      question: firstNonEmptyString(item.question, item.title) || `Question ${index + 1}`,
      ...(item.id ? { id: stringifyCodexValue(item.id) } : {}),
      header: typeof item.header === 'string' && item.header.trim()
        ? String(item.header)
        : `Q${index + 1}`,
      options,
      multiSelect: Boolean(item.multiSelect ?? item.multi_select),
      ...(item.isSecret === true ? { isSecret: true } : {}),
    };
  });
}

function normalizeCommandValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map(stringifyCodexValue)
      .filter(Boolean)
      .join(' ')
      .trim();
  }
  return stringifyCodexValue(value);
}

function stringifyCodexValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null || value === undefined) return '';

  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function normalizeWebSearchInput(input: Record<string, unknown>): Record<string, unknown> {
  const action = input.action && typeof input.action === 'object'
    ? input.action as Record<string, unknown>
    : {};

  const searchQueries = Array.isArray(input.search_query)
    ? input.search_query.flatMap(entry => (
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? [firstNonEmptyString((entry as Record<string, unknown>).q)]
        : []
    ))
    : [];
  const queries = normalizeStringArray(action.queries ?? input.queries ?? searchQueries);
  const query = firstNonEmptyString(action.query, input.query, queries[0]);
  const url = firstNonEmptyString(action.url, input.url);
  const pattern = firstNonEmptyString(action.pattern, input.pattern);
  const explicitType = firstNonEmptyString(action.type, input.actionType, input.action_type);

  const actionType = explicitType
    || (url && pattern ? 'find_in_page' : url ? 'open_page' : (query || queries.length > 0) ? 'search' : '');

  const normalized: Record<string, unknown> = {};
  if (actionType) normalized.actionType = actionType;
  if (query) normalized.query = query;
  if (queries.length > 0) normalized.queries = queries;
  if (url) normalized.url = url;
  if (pattern) normalized.pattern = pattern;
  return normalized;
}

function normalizeApplyPatchInput(input: Record<string, unknown>): Record<string, unknown> {
  const patch = firstNonEmptyString(input.patch, input.raw, input.value);
  if (!patch) return input;

  const normalized: Record<string, unknown> = { ...input, patch };
  delete normalized.raw;
  delete normalized.value;
  return normalized;
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return '';
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const uniqueValues = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    uniqueValues.add(trimmed);
  }

  return [...uniqueValues];
}

// ---------------------------------------------------------------------------
// MCP tool normalization
// ---------------------------------------------------------------------------

interface CodexMcpResultPart {
  type?: string;
  text?: string;
}

interface CodexMcpResultPayload {
  content?: CodexMcpResultPart[] | null;
  structuredContent?: unknown;
}

export interface NormalizedCodexMcpToolState {
  isTerminal: boolean;
  isError: boolean;
  status: 'running' | 'completed' | 'error';
  result?: string;
}

export function normalizeCodexMcpToolName(server: unknown, tool: unknown): string {
  const serverName = typeof server === 'string' ? server : '';
  const toolName = typeof tool === 'string' ? tool : '';
  if (!serverName && !toolName) return 'tool';
  return `mcp__${serverName}__${toolName}`;
}

/** Code Mode calls MCP tools by identifier-safe names, e.g. `github.fetch` as `github_fetch`. */
export function codexScriptToolNamesMatch(requested: string, native: string): boolean {
  const scriptName = (name: string) => (name.startsWith('mcp__')
    ? name.replace(/[^A-Za-z0-9_]/g, '_')
    : name);
  return scriptName(requested) === scriptName(native);
}

export function normalizeCodexMcpToolInput(rawArguments: unknown): Record<string, unknown> {
  if (typeof rawArguments === 'string') {
    return parseCodexArguments(rawArguments);
  }

  if (rawArguments && typeof rawArguments === 'object' && !Array.isArray(rawArguments)) {
    return rawArguments as Record<string, unknown>;
  }

  return {};
}

export function normalizeCodexMcpToolState(
  rawStatus: unknown,
  resultPayload?: unknown,
  rawError?: unknown,
): NormalizedCodexMcpToolState {
  const status = typeof rawStatus === 'string' ? rawStatus : '';
  const error = typeof rawError === 'string' ? rawError
    : rawError !== null && typeof rawError === 'object' && !Array.isArray(rawError)
      && typeof (rawError as Record<string, unknown>).message === 'string'
      ? (rawError as { message: string }).message
      : '';
  const resultText = extractCodexMcpResultText(resultPayload);
  const isTerminalStatus = status === 'completed'
    || status === 'failed'
    || status === 'error'
    || status === 'cancelled';
  const isTerminal = isTerminalStatus || Boolean(error) || Boolean(resultText);
  const isError = Boolean(error) || status === 'failed' || status === 'error' || status === 'cancelled';

  let result = error || resultText;
  if (!result && isTerminalStatus) {
    result = status === 'completed' ? 'Completed' : 'Failed';
  }

  return {
    isTerminal,
    isError,
    status: isTerminal ? (isError ? 'error' : 'completed') : 'running',
    ...(result ? { result } : {}),
  };
}

/** The visible result of a completed MCP item, live or persisted. */
export function normalizeCodexMcpToolCompletion(
  rawStatus: unknown,
  resultPayload?: unknown,
  rawError?: unknown,
): { result: string; isError: boolean } {
  const state = normalizeCodexMcpToolState(rawStatus, resultPayload, rawError);
  return { result: state.result ?? 'Failed', isError: state.isError };
}

function extractCodexMcpResultText(resultPayload?: unknown): string {
  if (!resultPayload || typeof resultPayload !== 'object') return '';

  const { content, structuredContent } = resultPayload as CodexMcpResultPayload;
  const text = Array.isArray(content) ? content
    .map(item => (typeof item?.text === 'string' ? item.text : ''))
    .filter(Boolean)
    .join('\n') : '';
  const structured = extractToolResultContent(structuredContent, { fallbackIndent: 2 });
  // A server that sends `structuredContent: {}` serializes to '{}'; do not append that to the text.
  if (text && structured && structured !== '{}') return `${text}\n\n${structured}`;
  return text || structured;
}

// ---------------------------------------------------------------------------
// Tool result normalization
// ---------------------------------------------------------------------------

/**
 * Tools whose results should get terminal-style unwrapping.
 * Uses normalized names only — callers always pass through normalizeCodexToolName first.
 */
const TERMINAL_RESULT_TOOLS = new Set([
  'Bash',
  'write_stdin',
]);

export function normalizeCodexToolResult(
  normalizedName: string,
  rawResult: string,
): string {
  if (!rawResult) return rawResult;
  if (normalizedName === 'exec') {
    // Preserve emitted values verbatim; only the outer script header is transport metadata.
    const marker = 'Output:\n';
    const index = rawResult.startsWith('Script ') ? rawResult.indexOf(marker) : -1;
    return index >= 0 ? rawResult.slice(index + marker.length) : rawResult;
  }
  if (normalizedName === 'AskUserQuestion') {
    try {
      const parsed: unknown = JSON.parse(rawResult);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && (parsed as Record<string, unknown>).accepted === true
        && Object.keys(parsed).length === 1) {
        return 'Question sent. Awaiting your reply.';
      }
    } catch {
      // Preserve provider output when the tool result is not JSON.
    }
  }
  if (!TERMINAL_RESULT_TOOLS.has(normalizedName)) return rawResult;
  return unwrapTerminalResult(rawResult);
}

function isImageContentPart(part: unknown): boolean {
  return !!part && typeof part === 'object' && !Array.isArray(part)
    && (part as Record<string, unknown>).type === 'input_image';
}

export function stringifyCodexToolOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';

  if (Array.isArray(value)) {
    const textParts = value
      .map(part => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) return '';
        const text = (part as Record<string, unknown>).text;
        return typeof text === 'string' ? text : '';
      })
      .filter(Boolean);
    if (textParts.length > 0) return textParts.join('');
    // Image payloads have no text projection; stringifying them would copy base64 into result text.
    const nonImageParts = value.filter(part => !isImageContentPart(part));
    if (nonImageParts.length < value.length) {
      return nonImageParts.length > 0 ? stringifyCodexToolOutput(nonImageParts) : '';
    }
  }

  try {
    const result = JSON.stringify(value);
    return typeof result === 'string' ? result : String(value);
  } catch {
    return String(value);
  }
}

export function extractCodexExecCellId(output: string): string | undefined {
  const match = output.trimStart().match(/^Script running with cell ID\s+([^\n]+)/i);
  return match?.[1]?.trim() || undefined;
}

export function readCodexExecCellIdArgument(
  input: Record<string, unknown>,
): string | undefined {
  const value = input.cell_id ?? input.cellId;
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function appendCodexCommandOutput(previous: string | undefined, next: string): string {
  if (!next) return previous ?? '';
  if (!previous) return next;
  if (previous.endsWith('\n') || next.startsWith('\n')) return previous + next;
  return `${previous}\n${next}`;
}

function unwrapTerminalResult(raw: string): string {
  let result = raw;

  // Unwrap JSON { output: "..." } wrapper
  const trimmed = result.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { output?: unknown };
      if (typeof parsed.output === 'string') {
        result = parsed.output;
      }
    } catch { /* not JSON, keep as-is */ }
  }

  // Strip "Output:\n" prefix
  const outputMarker = 'Output:\n';
  const markerIndex = result.indexOf(outputMarker);
  if (markerIndex >= 0) {
    result = result.slice(markerIndex + outputMarker.length);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Error detection
// ---------------------------------------------------------------------------

export function isCodexToolOutputError(output: string): boolean {
  const exitCodeMatch = output.match(/(?:Exit code:|Process exited with code)\s*(\d+)/i);
  if (exitCodeMatch) {
    return Number(exitCodeMatch[1]) !== 0;
  }

  const trimmed = output.trim();

  // Detect "Error:" / "error:" prefix or Codex Code Mode script failures
  if (/^[Ee]rror:/.test(trimmed)) return true;
  if (/^Script failed\b/i.test(trimmed) || /^Script error:/im.test(trimmed)) return true;

  // Detect JSON { "error": ... } wrapper
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if ('error' in parsed) return true;
    } catch { /* not JSON */ }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

export function parseCodexArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}
