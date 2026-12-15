import * as fs from 'node:fs';

import { extractResolvedAnswersFromResultText } from '../../../core/tools/toolInput';
import { isWriteEditTool, TOOL_ASK_USER_QUESTION } from '../../../core/tools/toolNames';
import type { ChatMessage, ContentBlock, ImageAttachment, ToolCallInfo } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { extractUserQuery } from '../../../utils/context';
import { extractDiffData } from '../../../utils/diff';
import {
  buildImageAttachmentFromBase64,
  parseImageDataUri,
} from '../../../utils/imageAttachment';
import { encodeOpencodeModelId } from '../models';
import {
  isOpencodeBashFailure,
  normalizeOpencodeToolInput,
  normalizeOpencodeToolName,
  normalizeOpencodeToolUseResult,
} from '../normalization/opencodeToolNormalization';
import { resolveExistingOpencodeDatabasePath } from '../runtime/OpencodePaths';
import { unwrapOpencodeRecoveryPrompt } from '../runtime/OpencodeRecoveryPrompt';
import type { OpencodeProviderState } from '../types';
import {
  loadOpencodeSessionRows,
  opencodeSessionExists,
  type StoredRow,
  type StoredSessionRows,
} from './OpencodeSqliteReader';
import { OpencodeTurnStats } from './OpencodeTurnStats';

export { OPENCODE_MESSAGE_ROW_SQL } from './OpencodeSqliteReader';

interface StoredMessage {
  info: StoredRow;
  parts: StoredRow[];
}

interface OpencodeHydrationDiagnosticContext {
  databasePath?: string;
  sessionId?: string;
}

const OPENCODE_HYDRATION_DIAGNOSTIC_ID_PREFIX = 'opencode-hydration-error';

export async function loadOpencodeSessionMessages(
  sessionId: string,
  providerState?: OpencodeProviderState,
  environment: NodeJS.ProcessEnv = process.env,
  throughReply?: string,
): Promise<ChatMessage[]> {
  const databasePath = providerState?.databasePath?.trim() || resolveExistingOpencodeDatabasePath(undefined, environment);
  if (!databasePath || databasePath === ':memory:' || !fs.existsSync(databasePath)) {
    return providerState?.databasePath ? [createOpencodeHydrationDiagnosticMessage({
      databasePath: databasePath ?? undefined, sessionId, reason: 'The recorded OpenCode database is unavailable.',
    })] : [];
  }

  let rows: StoredSessionRows;
  try {
    rows = await loadOpencodeSessionRows(databasePath, sessionId, {
      environment,
      nativeVersion: providerState?.nativeVersion ?? 'auto',
    });
    if (!rows.messageRows.length) {
      const exists = await opencodeSessionExists(databasePath, sessionId, {
        environment, nativeVersion: rows.nativeVersion ?? providerState?.nativeVersion ?? 1,
      });
      if (exists !== true) return [createOpencodeHydrationDiagnosticMessage({
        databasePath, sessionId, reason: exists === false
          ? 'The recorded OpenCode session is missing.'
          : 'The recorded OpenCode session could not be verified.',
      })];
    }
  } catch (error) {
    return [createOpencodeHydrationDiagnosticMessage({
      databasePath,
      reason: formatUnknownError(error),
      sessionId,
    })];
  }

  const messageRows = sliceThroughReply(rows.messageRows, throughReply);
  if (!messageRows) {
    return [createOpencodeHydrationDiagnosticMessage({
      databasePath, sessionId, reason: 'OpenCode fork checkpoint not found. Reload the source and try again.',
    })];
  }
  return mapOpencodeMessages(
    hydrateStoredMessages(messageRows, rows.partRows),
    { databasePath, sessionId },
  );
}

export async function loadOpencodeSessionModel(
  sessionId: string,
  providerState?: OpencodeProviderState,
  environment: NodeJS.ProcessEnv = process.env,
  throughReply?: string,
): Promise<string | null> {
  const databasePath = providerState?.databasePath?.trim() || resolveExistingOpencodeDatabasePath(undefined, environment);
  if (!databasePath || databasePath === ':memory:' || !fs.existsSync(databasePath)) {
    return null;
  }

  const rows = await loadOpencodeSessionRows(databasePath, sessionId, {
    includeParts: false,
    environment,
    nativeVersion: providerState?.nativeVersion ?? 'auto',
  }).catch(() => null);
  let rawModelId: string | null = null;
  for (const row of sliceThroughReply(rows?.messageRows ?? [], throughReply) ?? []) {
    const data = parseJsonObject(row.data);
    const providerId = getString(row.provider_id) ?? getString(data?.providerID);
    const modelId = getString(row.model_id) ?? getString(data?.modelID);
    if (providerId && modelId) {
      rawModelId = `${providerId}/${modelId}`;
    }
  }
  return rawModelId ? encodeOpencodeModelId(rawModelId) : null;
}

function sliceThroughReply(rows: StoredRow[], replyId?: string): StoredRow[] | null {
  if (replyId === undefined) return rows;
  const index = rows.findIndex(row => row.type === 'assistant' && row.id === replyId);
  return index === -1 ? null : rows.slice(0, index + 1);
}

export function mapOpencodeMessages(
  messages: StoredMessage[],
  context: OpencodeHydrationDiagnosticContext = {},
): ChatMessage[] {
  const mappedMessages: ChatMessage[] = [];
  const turnStats = new OpencodeTurnStats();
  let previousAssistant: ChatMessage | undefined;

  for (const message of messages) {
    try {
      const mappedMessage = mapStoredMessage(message, context);
      if (mappedMessage) {
        if (mappedMessage.role === 'user') previousAssistant = undefined;
        else {
          if (previousAssistant) delete previousAssistant.turnStats;
          previousAssistant = mappedMessage;
        }
        const messageTurnStats = turnStats.add(message.info);
        if (messageTurnStats) mappedMessage.turnStats = messageTurnStats;
        mappedMessages.push(mappedMessage);
      }
    } catch (error) {
      turnStats.reset();
      previousAssistant = undefined;
      mappedMessages.push(createOpencodeHydrationDiagnosticMessage({
        ...context,
        messageId: getString(message.info.id) ?? undefined,
        reason: formatUnknownError(error),
      }));
    }
  }

  return mergeAdjacentAssistantMessages(mappedMessages);
}

function hydrateStoredMessages(
  messageRows: StoredRow[],
  partRows: StoredRow[],
): StoredMessage[] {
  const partsByMessage = new Map<string, StoredRow[]>();
  let currentUserMessageId: string | undefined;

  for (const row of partRows) {
    const messageId = getString(row.message_id);
    const id = getString(row.id);
    const data = parseJsonObject(row.data);
    if (!messageId || (!id && typeof row.ordinal !== 'number') || !data) {
      continue;
    }

    const parts = partsByMessage.get(messageId) ?? [];
    parts.push(id ? { ...data, id } : data);
    partsByMessage.set(messageId, parts);
  }

  return messageRows.flatMap((row) => {
    const id = getString(row.id);
    if (!id) {
      return [];
    }

    const data = parseJsonObject(row.data);
    const isV2 = typeof row.type === 'string';
    const role = isV2 ? row.type : getString(data?.role);
    if (role === 'user') currentUserMessageId = id;
    return [{
      info: data
        ? {
            ...data,
            ...(isV2 ? {
              role,
              ...(role === 'assistant' && currentUserMessageId
                ? { parentID: currentUserMessageId }
                : {}),
            } : {}),
            id,
            time_created: row.time_created,
          }
        : {
            data_time_completed: row.data_time_completed,
            data_time_created: row.data_time_created,
            data_valid: row.data_valid,
            id,
            role: row.role,
            time_created: row.time_created,
          },
      parts: isV2
        ? buildV2MessageParts(row.type, data, partsByMessage.get(id))
        : partsByMessage.get(id) ?? [],
    }];
  });
}

export function mapOpencodeV2Messages(messages: StoredRow[], sessionId: string): ChatMessage[] {
  let parentID: string | undefined;
  return mapOpencodeMessages(messages.map(message => {
    const role = message.type;
    if (role === 'user') parentID = getString(message.id) ?? undefined;
    return {
      info: { ...message, role, ...(role === 'assistant' && parentID ? { parentID } : {}) },
      parts: buildV2MessageParts(role, message),
    };
  }), { sessionId });
}

function buildV2MessageParts(type: unknown, data: StoredRow | null, parts: StoredRow[] = []): StoredRow[] {
  if (!data) return [];
  if (type === 'user') {
    const text = getString(data.text);
    return text ? [{ text, type: 'text' }] : [];
  }
  if (type !== 'assistant') return [];
  const content = Array.isArray(data.content) && data.content.length ? data.content : parts;
  return content.flatMap((value): StoredRow[] => {
    const part = getObject(value);
    if (!part) return [];
    const partType = getString(part.type);
    if (partType === 'reasoning' || partType === 'text') {
      if (partType !== 'reasoning') return [{ ...part }];
      const time = getObject(part.time);
      return [{
        ...part,
        ...(time ? {
          time: {
            ...time,
            start: time.created,
            end: time.completed,
          },
        } : {}),
      }];
    }
    if (partType !== 'tool') return [];

    const state = getObject(part.state);
    const content = Array.isArray(state?.content)
      ? state.content.filter(isPlainObject).flatMap(item => getString(item.text) ?? [])
      : [];
    return [{
      callID: part.id,
      state: {
        ...(state ?? {}),
        ...(content.length > 0 ? { output: content.join('\n') } : {}),
      },
      tool: part.name,
      type: 'tool',
    }];
  });
}

function mapStoredMessage(
  message: StoredMessage,
  context: OpencodeHydrationDiagnosticContext,
): ChatMessage | null {
  const role = getString(message.info.role);
  const id = getString(message.info.id);
  if (!id) {
    return null;
  }
  if (isInvalidStoredMessageData(message.info)) {
    return createOpencodeHydrationDiagnosticMessage({
      ...context,
      messageId: id,
      reason: 'OpenCode message metadata is not valid JSON.',
    });
  }
  if (role !== 'user' && role !== 'assistant') {
    return null;
  }

  const createdAt = getMessageCreatedAt(message.info)
    ?? Date.now();

  if (role === 'user') {
    const promptText = extractUserQuery(unwrapOpencodeRecoveryPrompt(getJoinedTextParts(message.parts)));
    const images = buildUserImages(message.parts, id);
    return {
      assistantMessageId: undefined,
      content: promptText,
      id,
      ...(images.length > 0 ? { images } : {}),
      role: 'user',
      timestamp: createdAt,
      userMessageId: id,
    };
  }

  const contentBlocks = buildAssistantContentBlocks(message.parts);
  const toolCalls = buildAssistantToolCalls(message.parts);
  const completedAt = getMessageCompletedAt(message.info);
  const durationSeconds = completedAt && completedAt >= createdAt
    ? Math.max(0, (completedAt - createdAt) / 1_000)
    : undefined;

  return {
    assistantMessageId: id,
    content: contentBlocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map((block) => block.content)
      .join(''),
    contentBlocks: contentBlocks.length > 0 ? contentBlocks : undefined,
    durationSeconds,
    id,
    role: 'assistant',
    timestamp: createdAt,
    toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
  };
}

function mergeAdjacentAssistantMessages(messages: ChatMessage[]): ChatMessage[] {
  const merged: ChatMessage[] = [];

  for (const message of messages) {
    const previous = merged[merged.length - 1];
    if (
      message.role === 'assistant'
      && previous?.role === 'assistant'
      && !message.isInterrupt
      && !previous.isInterrupt
      && !isOpencodeHydrationDiagnosticMessage(message)
      && !isOpencodeHydrationDiagnosticMessage(previous)
    ) {
      previous.content += message.content;
      previous.assistantMessageId = message.assistantMessageId ?? previous.assistantMessageId;
      previous.durationFlavorWord = message.durationFlavorWord ?? previous.durationFlavorWord;
      previous.durationSeconds = mergeAssistantDurationSeconds(previous, message);
      previous.turnStats = message.turnStats;
      previous.toolCalls = mergeOptionalArrays(previous.toolCalls, message.toolCalls);
      previous.contentBlocks = mergeOptionalArrays(previous.contentBlocks, message.contentBlocks);
      continue;
    }

    merged.push(message);
  }

  return merged;
}

function mergeOptionalArrays<T>(left?: T[], right?: T[]): T[] | undefined {
  if (!left?.length && !right?.length) {
    return undefined;
  }

  return [
    ...(left ?? []),
    ...(right ?? []),
  ];
}

function mergeAssistantDurationSeconds(
  first: ChatMessage,
  next: ChatMessage,
): number | undefined {
  const firstEnd = getMessageCompletionTime(first);
  const nextEnd = getMessageCompletionTime(next);
  if (firstEnd === null && nextEnd === null) {
    return undefined;
  }

  const end = Math.max(firstEnd ?? first.timestamp, nextEnd ?? next.timestamp);
  return Math.max(0, (end - first.timestamp) / 1_000);
}

function getMessageCompletionTime(message: ChatMessage): number | null {
  if (typeof message.durationSeconds !== 'number') {
    return null;
  }

  return message.timestamp + (message.durationSeconds * 1_000);
}

function getMessageCreatedAt(info: StoredRow): number | null {
  return getNestedNumber(info, ['time', 'created'])
    ?? getNumber(info.data_time_created)
    ?? getNumber(info.time_created);
}

function getMessageCompletedAt(info: StoredRow): number | null {
  return getNestedNumber(info, ['time', 'completed'])
    ?? getNumber(info.data_time_completed);
}

function isInvalidStoredMessageData(info: StoredRow): boolean {
  return getNumber(info.data_valid) === 0;
}

export function createOpencodeHydrationDiagnosticMessage(params: {
  databasePath?: string;
  messageId?: string;
  reason: string;
  sessionId?: string;
}): ChatMessage {
  const detailLines = [
    'Failed to hydrate OpenCode session.',
    'provider: OpenCode',
    ...(params.sessionId ? [`sessionId: ${params.sessionId}`] : []),
    ...(params.databasePath ? [`databasePath: ${params.databasePath}`] : []),
    ...(params.messageId ? [`messageId: ${params.messageId}`] : []),
    `reason: ${params.reason}`,
  ];
  const details = detailLines.join('\n');
  const fenceLength = (details.match(/`+/g) ?? [])
    .reduce((length, run) => Math.max(length, run.length + 1), 3);
  const fence = '`'.repeat(fenceLength);
  const content = `${t('chat.historyRecoveryUnavailable')}\n\n${fence}text\n${details}\n${fence}`;

  return {
    assistantMessageId: undefined,
    content,
    contentBlocks: [{ content, type: 'text' }],
    id: buildOpencodeHydrationDiagnosticId(params),
    role: 'assistant',
    timestamp: Date.now(),
  };
}

function buildOpencodeHydrationDiagnosticId(params: {
  messageId?: string;
  sessionId?: string;
}): string {
  const scope = params.messageId ? 'message' : 'session';
  const rawId = params.messageId ?? params.sessionId ?? String(Date.now());
  const safeId = rawId.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 120) || String(Date.now());
  return `${OPENCODE_HYDRATION_DIAGNOSTIC_ID_PREFIX}-${scope}-${safeId}`;
}

export function isOpencodeSessionHydrationDiagnosticMessage(message: ChatMessage): boolean {
  return message.id.startsWith(`${OPENCODE_HYDRATION_DIAGNOSTIC_ID_PREFIX}-session-`);
}

export function isOpencodeHydrationDiagnosticMessage(message: ChatMessage): boolean {
  return message.id.startsWith(OPENCODE_HYDRATION_DIAGNOSTIC_ID_PREFIX);
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildAssistantContentBlocks(parts: StoredRow[]): ContentBlock[] {
  const blocks: ContentBlock[] = [];

  for (const part of parts) {
    switch (getString(part.type)) {
      case 'reasoning': {
        const text = getString(part.text)?.trim();
        if (!text) {
          break;
        }
        blocks.push({
          content: text,
          durationSeconds: getDurationSeconds(part),
          type: 'thinking',
        });
        break;
      }
      case 'text': {
        const text = getString(part.text);
        if (!text || getBoolean(part.ignored)) {
          break;
        }
        blocks.push({
          content: text,
          type: 'text',
        });
        break;
      }
      case 'tool': {
        const toolId = getString(part.callID);
        if (!toolId) {
          break;
        }
        blocks.push({
          toolId,
          type: 'tool_use',
        });
        break;
      }
    }
  }

  return blocks;
}

function buildAssistantToolCalls(parts: StoredRow[]): ToolCallInfo[] {
  return parts.flatMap((part) => {
    if (getString(part.type) !== 'tool') {
      return [];
    }

    const id = getString(part.callID);
    const rawName = getString(part.tool);
    const state = getObject(part.state);
    const status = mapToolStatus(getString(state?.status));
    if (!id || !rawName || !status) {
      return [];
    }

    const input = normalizeOpencodeToolInput(rawName, getObject(state?.input) ?? {});
    const name = normalizeOpencodeToolName(rawName);
    const result = getString(state?.output) ?? getString(state?.error) ?? undefined;
    const toolUseResult = normalizeOpencodeToolUseResult(rawName, input, {
      ...(result ? { output: result } : {}),
      ...(getObject(state?.metadata) ? { metadata: getObject(state?.metadata) } : {}),
    });

    const toolCall: ToolCallInfo = {
      id,
      input,
      name,
      result,
      status: status === 'completed' && isOpencodeBashFailure(rawName, state) ? 'error' : status,
      ...(toolUseResult?.resultFormat === 'plain' ? { resultFormat: 'plain' as const } : {}),
    };

    if (name === TOOL_ASK_USER_QUESTION) {
      toolCall.resolvedAnswers = toolUseResult?.answers as ToolCallInfo['resolvedAnswers']
        ?? extractResolvedAnswersFromResultText(result);
    }

    if (status === 'completed' && isWriteEditTool(name)) {
      const diffData = extractDiffData(toolUseResult, toolCall);
      if (diffData) {
        toolCall.diffData = diffData;
      }
    }

    return [toolCall];
  });
}

function getJoinedTextParts(parts: StoredRow[]): string {
  return parts
    .filter((part) => getString(part.type) === 'text' && !getBoolean(part.ignored))
    .map((part) => getString(part.text) ?? '')
    .join('');
}

function buildUserImages(parts: StoredRow[], messageId: string): ImageAttachment[] {
  const images: ImageAttachment[] = [];

  for (const part of parts) {
    if (getString(part.type) !== 'file') {
      continue;
    }

    const parsed = parseImageDataUri(getString(part.url));
    const mime = getString(part.mime);
    const mediaType = parsed?.mediaType ?? mime;
    const data = parsed?.data;
    if (!data || !mediaType) {
      continue;
    }

    const image = buildImageAttachmentFromBase64({
      data,
      id: `opencode-img-${messageId}-${images.length}`,
      mediaType,
      name: getString(part.filename) ?? getString(part.name) ?? `image-${images.length + 1}.${String(mediaType).split('/')[1] ?? 'img'}`,
    });
    if (image) {
      images.push(image);
    }
  }

  return images;
}

function getDurationSeconds(part: StoredRow): number | undefined {
  const start = getNestedNumber(part, ['time', 'start']);
  const end = getNestedNumber(part, ['time', 'end']);
  if (start === null || end === null || end < start) {
    return undefined;
  }

  return Math.max(0, (end - start) / 1_000);
}

function mapToolStatus(status: string | null): ToolCallInfo['status'] | null {
  switch (status) {
    case 'pending':
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'error':
      return 'error';
    default:
      return null;
  }
}

function parseJsonObject(value: unknown): StoredRow | null {
  if (typeof value !== 'string') {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getBoolean(value: unknown): boolean {
  return value === true;
}

function getObject(value: unknown): StoredRow | null {
  return isPlainObject(value) ? value : null;
}

function getString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function getNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

function getNestedNumber(
  value: StoredRow,
  keys: string[],
): number | null {
  let current: unknown = value;
  for (const key of keys) {
    if (!isPlainObject(current)) {
      return null;
    }
    current = current[key];
  }
  return getNumber(current);
}
