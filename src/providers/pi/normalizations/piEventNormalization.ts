import type { StreamChunk } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import {
  extractPiToolTextContent,
  getPiToolId,
  getPiToolName,
  normalizePiToolInput,
  normalizePiToolUseResult,
} from './piToolNormalization';

export interface PiEventNormalizationState {
  /**
   * Tool calls shown so far, with the name and input last emitted. A call stays `streamed` until it runs or its reply
   * ends without running it.
   */
  emittedTools: Map<string, { name: string; input: string; phase: 'streamed' | 'resolved' }>;
  divergedToolOutputIds: Set<string>;
  toolOutputs: Map<string, string>;
}

export function createPiEventNormalizationState(): PiEventNormalizationState {
  return {
    divergedToolOutputIds: new Set<string>(),
    emittedTools: new Map(),
    toolOutputs: new Map<string, string>(),
  };
}

export function normalizePiRpcEvent(
  event: Record<string, unknown>,
  state: PiEventNormalizationState,
): StreamChunk[] {
  switch (event.type) {
    case 'agent_start':
      return [];
    case 'message_update':
      return normalizeMessageUpdate(event, state);
    case 'toolcall_end':
      return normalizeToolUse(getNestedRecord(event, 'toolCall') ?? event, state, 'resolved');
    case 'tool_execution_start':
      return normalizeToolUse(getNestedRecord(event, 'toolCall') ?? event, state, 'resolved');
    case 'tool_execution_update':
      return normalizeToolOutput(event, state);
    case 'tool_execution_end':
      return normalizeToolResult(event, state);
    case 'message_end':
    case 'turn_end':
      return normalizeTerminalError(event);
    case 'compaction_end': {
      if (event.aborted === true) return [];
      const error = getString(event.errorMessage)?.trim();
      return error
        ? [{ type: 'notice', level: 'warning', content: error }]
        : [{ type: 'context_compacted' }];
    }
    case 'compaction_start':
      // A manual compaction is the user's own request; automatic ones can take minutes.
      return event.reason === 'threshold' || event.reason === 'overflow'
        ? [{ type: 'notice', content: t('chat.pi.compacting'), level: 'info' }]
        : [];
    case 'auto_retry_start':
      return [{ type: 'notice', content: formatPiRetryNotice(event), level: 'warning' }];
    case 'auto_retry_end':
      // A failed final attempt reaches the transcript through its terminal error.
      return event.success === false ? [] : [{ type: 'notice', content: t('chat.pi.retryFinished'), level: 'info' }];
    case 'extension_error':
      return [{ type: 'notice', content: getString(event.error) ?? 'Pi extension error.', level: 'warning' }];
    default:
      return [];
  }
}

function formatPiRetryNotice(event: Record<string, unknown>): string {
  const attempt = event.attempt;
  const maxAttempts = event.maxAttempts;
  if (typeof attempt !== 'number' || typeof maxAttempts !== 'number') return t('chat.pi.retryingUnknownAttempt');
  const reason = getString(event.errorMessage);
  const notice = t('chat.pi.retrying', { attempt, maxAttempts });
  return reason ? `${notice} ${reason}` : notice;
}

export function getPiTerminalErrorMessage(event: Record<string, unknown>): string | null {
  if (event.type !== 'message_end' && event.type !== 'turn_end') {
    return null;
  }

  const terminalEvent = getNestedRecord(event, 'assistantMessageEvent')
    ?? getNestedRecord(event, 'assistant_message_event')
    ?? getNestedRecord(event, 'message')
    ?? event;
  const records = terminalEvent === event ? [event] : [terminalEvent, event];
  const stopReason = getStringField(records, ['stopReason', 'stop_reason']);
  if (stopReason?.toLowerCase() !== 'error') {
    return null;
  }

  return getStringField(records, ['errorMessage', 'error_message', 'error', 'message'])
    ?? getNestedStringField(records, 'error', ['message'])
    ?? 'Pi turn failed.';
}

function normalizeMessageUpdate(event: Record<string, unknown>, state: PiEventNormalizationState): StreamChunk[] {
  const assistantEvent = getNestedRecord(event, 'assistantMessageEvent')
    ?? getNestedRecord(event, 'assistant_message_event')
    ?? event;
  // A streamed call shows from its start; its arguments arrive complete at its end.
  if (assistantEvent.type === 'toolcall_start') return normalizeToolUse(assistantEvent, state, 'streamed');
  if (assistantEvent.type === 'toolcall_end') {
    const toolCall = getNestedRecord(assistantEvent, 'toolCall');
    return toolCall ? normalizeToolUse(toolCall, state, 'streamed') : [];
  }
  const textDelta = getString(assistantEvent.text_delta)
    ?? getString(assistantEvent.textDelta)
    ?? (
      assistantEvent.type === 'text_delta'
        ? getString(assistantEvent.delta)
        : null
    );
  if (textDelta) {
    return [{ type: 'text', content: textDelta }];
  }

  const thinkingDelta = getString(assistantEvent.thinking_delta)
    ?? getString(assistantEvent.thinkingDelta)
    ?? (
      assistantEvent.type === 'thinking_delta'
        ? getString(assistantEvent.delta)
        : null
    );
  if (thinkingDelta) {
    return [{ type: 'thinking', content: thinkingDelta }];
  }

  return [];
}

function normalizeTerminalError(event: Record<string, unknown>): StreamChunk[] {
  const message = getPiTerminalErrorMessage(event);
  return message ? [{ type: 'error', content: message }] : [];
}

/**
 * Pi runs no tool call of an assistant reply that ended in an error or abort. Returns the failed result those
 * calls show, or null when they may run. A stopped reply is an interruption, so only an error explains it.
 */
export function getPiUnrunToolResult(message: Record<string, unknown>): string | null {
  if (message.stopReason === 'error') return getString(message.errorMessage) ?? '';
  return message.stopReason === 'aborted' ? '' : null;
}

/**
 * Fails the streamed calls of a reply Pi will not run. Callers apply this to every message_end, including
 * the terminal errors they report themselves.
 */
export function settlePiUnrunStreamedTools(event: Record<string, unknown>, state: PiEventNormalizationState): StreamChunk[] {
  const message = getNestedRecord(event, 'message');
  const content = message?.role === 'assistant' ? getPiUnrunToolResult(message) : null;
  if (content === null) return [];
  const chunks: StreamChunk[] = [];
  for (const [id, tool] of state.emittedTools) {
    if (tool.phase !== 'streamed') continue;
    tool.phase = 'resolved';
    chunks.push({ type: 'tool_result', id, content, isError: true });
  }
  return chunks;
}

function normalizeToolUse(
  event: Record<string, unknown>,
  state: PiEventNormalizationState,
  phase: 'streamed' | 'resolved',
): StreamChunk[] {
  const id = getPiToolId(event);
  if (!id) {
    return [];
  }

  const name = getPiToolName(event);
  const input = normalizePiToolInput(event.input ?? event.arguments ?? event.args, name);
  const emitted = state.emittedTools.get(id);
  const serialized = JSON.stringify(input);
  if (emitted) {
    if (emitted.phase === 'streamed') emitted.phase = phase;
    // Repeated starts add nothing unless they carry another name or arguments; a stream can name a call late.
    const renamed = emitted.name !== name;
    if (!renamed && (emitted.input === serialized || Object.keys(input).length === 0)) return [];
    emitted.name = name;
    if (Object.keys(input).length > 0) emitted.input = serialized;
  } else {
    state.emittedTools.set(id, { input: serialized, name, phase });
  }
  return [{
    type: 'tool_use',
    id,
    input,
    name,
  }];
}

function normalizeToolOutput(
  event: Record<string, unknown>,
  state: PiEventNormalizationState,
): StreamChunk[] {
  const id = getPiToolId(event);
  if (!id) {
    return [];
  }

  const content = extractPiToolTextContent(event.partialResult ?? event.output ?? event.result ?? event.content);
  if (!content) {
    return [];
  }

  const previous = state.toolOutputs.get(id) ?? '';
  state.toolOutputs.set(id, content);
  if (state.divergedToolOutputIds.has(id)) return [];
  if (!content.startsWith(previous)) {
    state.divergedToolOutputIds.add(id);
    return [];
  }

  const delta = content.slice(previous.length);
  return delta ? [{ type: 'tool_output', id, content: delta }] : [];
}

function normalizeToolResult(
  event: Record<string, unknown>,
  state: PiEventNormalizationState,
): StreamChunk[] {
  const id = getPiToolId(event);
  if (!id) {
    return [];
  }

  const result = event.result ?? event.output ?? event.content;
  // Pi can explicitly clear a progress preview with an empty final result.
  const content = result === undefined ? state.toolOutputs.get(id) ?? '' : extractPiToolTextContent(result);
  state.toolOutputs.delete(id);
  state.divergedToolOutputIds.delete(id);
  const toolUseResult = normalizePiToolUseResult(getPiToolName(event), result);
  return [{
    type: 'tool_result',
    content,
    id,
    isError: event.isError === true || event.error === true || event.success === false,
    ...(toolUseResult ? { toolUseResult } : {}),
  }];
}

function getNestedRecord(
  event: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const value = event[key];
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function getString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function getStringField(
  records: Array<Record<string, unknown>>,
  keys: string[],
): string | null {
  for (const record of records) {
    for (const key of keys) {
      const value = getString(record[key]);
      if (value) {
        return value;
      }
    }
  }
  return null;
}

function getNestedStringField(
  records: Array<Record<string, unknown>>,
  parentKey: string,
  keys: string[],
): string | null {
  for (const record of records) {
    const nested = getNestedRecord(record, parentKey);
    if (!nested) {
      continue;
    }
    const value = getStringField([nested], keys);
    if (value) {
      return value;
    }
  }
  return null;
}
