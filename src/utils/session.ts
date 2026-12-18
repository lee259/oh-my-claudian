/**
 * Oh My Claudian - Session Utilities
 *
 * Session recovery and history reconstruction.
 */

import type { ChatMessage, ToolCallInfo } from '../core/types';
import { extractUserQuery, formatCurrentNote } from './context';

// ============================================
// Session Recovery
// ============================================

const SESSION_ERROR_PATTERNS = [
  'session expired',
  'session not found',
  'no conversation found with session id',
  'invalid session',
  'session invalid',
  'process exited with code',
] as const;

export function getMissingSessionId(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  const match = message.match(/no conversation found with session id:\s*([a-z0-9_-]+)/i);
  return match?.[1] ?? null;
}

export function isSessionMissingError(error: unknown, expectedSessionId?: string): boolean {
  const missingSessionId = getMissingSessionId(error);
  return !!missingSessionId
    && (!expectedSessionId || missingSessionId.toLowerCase() === expectedSessionId.toLowerCase());
}

const SESSION_ERROR_COMPOUND_PATTERNS = [
  { includes: ['session', 'expired'] },
  { includes: ['resume', 'failed'] },
  { includes: ['resume', 'error'] },
] as const;

export function isSessionExpiredError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : '';

  for (const pattern of SESSION_ERROR_PATTERNS) {
    if (msg.includes(pattern)) {
      return true;
    }
  }

  for (const { includes } of SESSION_ERROR_COMPOUND_PATTERNS) {
    if (includes.every(part => msg.includes(part))) {
      return true;
    }
  }

  return false;
}

// ============================================
// History Reconstruction
// ============================================

function sliceAtCodeUnitLimit(value: string, limit: number): string {
  const prefix = value.slice(0, limit);
  if (/[\uD800-\uDBFF]$/.test(prefix) && /^[\uDC00-\uDFFF]/.test(value.slice(limit))) {
    return prefix.slice(0, -1);
  }
  return prefix;
}

/**
 * Formats tool input for inclusion in rebuilt context.
 * Includes all non-null parameters, truncates long string values.
 */
function formatToolInput(input: Record<string, unknown>, maxLength = 200): string {
  if (!input || Object.keys(input).length === 0) return '';

  try {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined || value === null) continue;

      let valueStr: string;
      if (typeof value === 'string') {
        valueStr = value.length > 100 ? `${sliceAtCodeUnitLimit(value, 100)}...` : value;
      } else if (typeof value === 'object') {
        valueStr = '[object]';
      } else if (typeof value === 'function') {
        valueStr = '[function]';
      } else if (typeof value === 'symbol') {
        valueStr = value.description ? `[symbol:${value.description}]` : '[symbol]';
      } else if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
        valueStr = `${value}`;
      } else {
        valueStr = '[unknown]';
      }
      parts.push(`${key}=${valueStr}`);
    }

    const result = parts.join(', ');
    return result.length > maxLength ? `${sliceAtCodeUnitLimit(result, maxLength)}...` : result;
  } catch {
    return '[input formatting error]';
  }
}

/**
 * Formats a tool call for inclusion in rebuilt context.
 *
 * Strategy:
 * - Always include tool name and input (so Claude knows what was attempted)
 * - Only include results for failed tools (errors are important to remember)
 * - Successful tools can be re-executed if needed
 */
export function formatToolCallForContext(toolCall: ToolCallInfo, maxErrorLength = 500): string {
  const status = toolCall.status ?? 'completed';
  const isFailed = status === 'error' || status === 'blocked';
  const inputStr = formatToolInput(toolCall.input);
  const inputPart = inputStr ? ` input: ${inputStr}` : '';

  if (!isFailed) {
    return `[Tool ${toolCall.name}${inputPart} status=${status}]`;
  }

  const hasResult = typeof toolCall.result === 'string' && toolCall.result.trim().length > 0;
  if (!hasResult) {
    return `[Tool ${toolCall.name}${inputPart} status=${status}]`;
  }

  const errorMsg = truncateToolResult(toolCall.result as string, maxErrorLength);
  return `[Tool ${toolCall.name}${inputPart} status=${status}] error: ${errorMsg}`;
}

export function truncateToolResult(result: string, maxLength = 500): string {
  if (result.length > maxLength) {
    return `${sliceAtCodeUnitLimit(result, maxLength)}... (truncated)`;
  }
  return result;
}

export function formatContextLine(message: ChatMessage): string | null {
  if (!message.currentNote) {
    return null;
  }
  return formatCurrentNote(message.currentNote);
}

/**
 * Formats thinking blocks for inclusion in rebuilt context.
 * Just indicates that thinking occurred (content not included - Claude will think anew).
 */
function formatThinkingBlocks(message: ChatMessage): string[] {
  if (!message.contentBlocks) return [];

  const thinkingBlocks = message.contentBlocks.filter(
    (block): block is { type: 'thinking'; content: string; durationSeconds?: number } =>
      block.type === 'thinking'
  );

  if (thinkingBlocks.length === 0) return [];

  const totalDuration = thinkingBlocks.reduce(
    (sum, block) => sum + (block.durationSeconds ?? 0),
    0
  );

  const durationPart = totalDuration > 0 ? `, ${totalDuration.toFixed(1)}s total` : '';
  return [`[Thinking: ${thinkingBlocks.length} block(s)${durationPart}]`];
}

export function buildContextFromHistory(messages: ChatMessage[]): string {
  const parts: string[] = [];

  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') {
      continue;
    }

    if (message.isInterrupt && message.role === 'user') {
      continue;
    }

    if (message.role === 'assistant') {
      const hasContent = message.content && message.content.trim().length > 0;
      const hasToolCalls = message.toolCalls && message.toolCalls.length > 0;
      const hasThinking = message.contentBlocks?.some(b => b.type === 'thinking');
      if (!hasContent && !hasToolCalls && !hasThinking) {
        continue;
      }
    }

    const role = message.role === 'user' ? 'User' : 'Assistant';
    const lines: string[] = [];
    const content = message.content?.trim();
    const contextLine = formatContextLine(message);

    const userPayload = contextLine
      ? content
        ? `${contextLine}\n\n${content}`
        : contextLine
      : content;

    lines.push(userPayload ? `${role}: ${userPayload}` : `${role}:`);

    if (message.role === 'assistant') {
      const thinkingLines = formatThinkingBlocks(message);
      if (thinkingLines.length > 0) {
        lines.push(...thinkingLines);
      }
    }

    if (message.role === 'assistant' && message.toolCalls?.length) {
      const toolLines = message.toolCalls
        .map(tc => formatToolCallForContext(tc))
        .filter(Boolean);
      if (toolLines.length > 0) {
        lines.push(...toolLines);
      }
    }

    parts.push(lines.join('\n'));
  }

  return parts.join('\n\n');
}

export interface HistoryContextBudget {
  readonly maxCharacters: number;
  readonly maxAssistantCharacters?: number;
}

export const DEFAULT_HISTORY_REPLAY_BUDGET: Readonly<HistoryContextBudget> = Object.freeze({
  maxCharacters: 32_000,
  maxAssistantCharacters: 6_000,
});

export interface HistoryContextStats {
  readonly budgetCharacters: number;
  readonly originalCharacters: number;
  readonly finalCharacters: number;
  readonly totalTurns: number;
  readonly includedTurns: number;
  readonly omittedTurns: number;
  readonly truncatedMessages: number;
  readonly wasCompacted: boolean;
}

export interface HistoryContextCompilation {
  readonly text: string;
  readonly stats: HistoryContextStats;
}

const HISTORY_CONTEXT_OMISSION_MARKER = '[Earlier conversation omitted due to context budget.]';
const HISTORY_CONTEXT_TRUNCATION_MARKER = '[assistant content truncated]';

/**
 * Replay a contiguous suffix, counting markers and separators in the same UTF-16
 * units as the original text. Never send a partial user instruction. If even
 * the latest request cannot fit, empty replay lets the caller send its live input.
 */
export function compileHistoryContext(
  messages: ChatMessage[],
  budget: HistoryContextBudget,
): HistoryContextCompilation {
  const maxCharacters = Math.max(0, Math.floor(budget.maxCharacters));
  const assistantLimit = Math.max(0, Math.floor(budget.maxAssistantCharacters ?? Infinity));
  const included: { text: string; truncated: boolean }[] = [];
  let remaining = maxCharacters;
  let originalCharacters = 0;
  let totalTurns = 0;
  let omitted = false;

  for (const turn of newestHistoryTurns(messages)) {
    totalTurns++;
    const hasUser = turn[0].role === 'user';
    const user = hasUser ? buildContextFromHistory([turn[0]]) : '';
    const assistant = buildContextFromHistory(hasUser ? turn.slice(1) : turn);
    for (const part of [user, assistant]) {
      if (part) originalCharacters += (originalCharacters ? 2 : 0) + part.length;
    }

    // Continue measuring the source for diagnostics without materializing the full transcript.
    if (omitted) continue;
    const available = remaining - (included.length ? 2 : 0);
    if (user.length > available) {
      omitted = true;
      continue;
    }
    const limit = Math.min(assistantLimit, available - (user ? user.length + 2 : 0));
    const reply = truncateAssistant(assistant, limit);
    const text = [user, reply].filter(Boolean).join('\n\n');
    // Do not turn a previously answered request into an apparent open question.
    if (!text || (included.length && assistant && !reply)) {
      omitted = true;
      continue;
    }
    included.push({ text, truncated: reply !== assistant });
    remaining = available - text.length;
  }

  // Reserve space only when something was actually omitted. Prefer the latest
  // turn over a marker if a small budget cannot hold both.
  const markerCost = HISTORY_CONTEXT_OMISSION_MARKER.length + 2;
  if (omitted && maxCharacters >= markerCost + (included[0]?.text.length ?? 0)) {
    while (included.length > 1 && remaining < markerCost) {
      remaining += included.pop()!.text.length + 2;
    }
  }
  const parts = included.reverse().map(turn => turn.text);
  if (omitted && parts.length && remaining >= markerCost) parts.unshift(HISTORY_CONTEXT_OMISSION_MARKER);
  const text = parts.join('\n\n');
  const omittedTurns = totalTurns - included.length;
  const truncatedMessages = included.filter(turn => turn.truncated).length;
  return {
    text,
    stats: {
      budgetCharacters: maxCharacters,
      originalCharacters,
      finalCharacters: text.length,
      totalTurns,
      includedTurns: included.length,
      omittedTurns,
      truncatedMessages,
      wasCompacted: omittedTurns > 0 || truncatedMessages > 0,
    },
  };
}

function* newestHistoryTurns(messages: ChatMessage[]): Generator<ChatMessage[]> {
  let turn: ChatMessage[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'assistant') {
      turn.push(message);
    } else if (message.role === 'user' && !message.isInterrupt) {
      turn.push(message);
      yield turn.reverse();
      turn = [];
    }
  }
  if (turn.length) yield turn.reverse();
}

function truncateAssistant(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const suffix = '…' + HISTORY_CONTEXT_TRUNCATION_MARKER;
  if (limit < suffix.length) return '';
  let end = limit - suffix.length;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end) + suffix;
}

export function getLastUserMessage(messages: ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      return messages[i];
    }
  }
  return undefined;
}

/**
 * Builds a prompt with history context for session recovery.
 * Avoids duplicating the current prompt if it's already the last user message.
 */
export function buildPromptWithHistoryContext(
  historyContext: string | null,
  prompt: string,
  actualPrompt: string,
  conversationHistory: ChatMessage[]
): string {
  if (!historyContext) return prompt;

  const lastUserMessage = getLastUserMessage(conversationHistory);

  // Compare actual user queries, not XML-wrapped versions
  const lastUserQuery = lastUserMessage?.displayContent
    ?? extractUserQuery(lastUserMessage?.content ?? '');
  const currentUserQuery = extractUserQuery(actualPrompt);
  const lastUserContent = lastUserMessage?.content?.trim() ?? '';
  const currentPrompt = actualPrompt.trim();
  const currentContextIsAlreadyInHistory = !currentPrompt
    || lastUserContent === currentPrompt
    || lastUserContent.includes(currentPrompt);

  const shouldAppendPrompt = !lastUserMessage ||
    lastUserQuery.trim() !== currentUserQuery.trim()
    || !currentContextIsAlreadyInHistory;

  return shouldAppendPrompt
    ? `${historyContext}\n\nUser: ${prompt}`
    : historyContext;
}
