import * as path from 'node:path';

import { normalizeImageMediaType } from '@/utils/imageAttachment';
import { forEachJSONLLine } from '@/utils/jsonlFile';

import { isWriteEditTool, TOOL_ASK_USER_QUESTION } from '../../../core/tools/toolNames';
import type {
  ChatMessage,
  ContentBlock,
  ImageAttachment,
  ToolCallInfo,
} from '../../../core/types';
import type { SDKToolUseResult } from '../../../core/types/diff';
import { extractDiffData } from '../../../utils/diff';
import type { AcpSessionNotification } from '../../acp';
import { extractAcpDiffToolUseResult } from '../../acp/AcpToolResultNormalization';
import { getGrokStopHookFeedback } from '../normalization/grokStopHook';
import {
  type GrokRawToolNameResolution,
  normalizeGrokToolCall,
  normalizeGrokToolUseResult,
  resolveGrokRawToolName,
} from '../normalization/grokToolNormalization';

const HISTORY_METHODS = new Set([
  '_x.ai/session/update',
  'session/update',
  'x.ai/session/update',
]);

export interface GrokHistoryUsage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
  [key: string]: unknown;
}

export interface ParsedGrokHistory {
  lastUsage?: GrokHistoryUsage;
  messages: ChatMessage[];
}

interface GrokHistoryRecord {
  method: string;
  params: Record<string, unknown>;
  timestamp: number;
}

interface StoredTool {
  id: string;
  input: Record<string, unknown>;
  name: string;
  output: string;
  rawInput: unknown;
  rawName: string;
  rawNameProvenance: GrokRawToolNameResolution['provenance'];
  rawOutput: unknown;
  status: ToolCallInfo['status'];
  toolUseResult?: SDKToolUseResult;
}

interface PendingTurn {
  assistantContent: string;
  assistantId?: string;
  blocks: ContentBlock[];
  images: ImageAttachment[];
  isInterjection: boolean;
  isWake?: boolean;
  promptIndex: number | null;
  timelinePromptIndex: number | null;
  startedAt: number;
  tools: Map<string, StoredTool>;
  toolOrder: string[];
  turnIndex: number;
  userContent: string;
  userId?: string;
}

interface CompletedTurn {
  messages: ChatMessage[];
  promptId?: string;
  promptIndex: number;
  usage?: GrokHistoryUsage;
}

/** Consumes native `updates.jsonl` lines one at a time; a false `pushLine` result means done. */
export interface GrokHistoryLineConsumer<T> {
  finish(): T;
  pushLine(line: string): boolean | void;
}

export function createGrokHistoryParser(
  sessionId: string,
  resumeAt?: string,
  includePending = false,
): GrokHistoryLineConsumer<ParsedGrokHistory> {
  const parser = createGrokHistoryRecordParser(sessionId, resumeAt, includePending, false);
  return { finish: parser.finish, pushLine: line => parser.pushRecord(parseRecord(line)) };
}

/** Grok 2.x does not persist updates.jsonl; session/load replays the transcript instead. */
export function parseGrokReplayHistory(
  sessionId: string,
  replay: readonly AcpSessionNotification[],
  resumeAt?: string,
): ParsedGrokHistory {
  return readGrokReplay(sessionId, replay, resumeAt).finish();
}

export function resolveGrokReplayPromptIndex(
  sessionId: string,
  replay: readonly AcpSessionNotification[],
  messageId: string,
): number | null {
  return readGrokReplay(sessionId, replay).locate(messageId);
}

export function resolveGrokUnansweredReplayPromptIndex(
  replay: readonly AcpSessionNotification[],
  promptId: string,
): number | null {
  const matchesPrompt = (update: AcpSessionNotification['update']): boolean => (
    update.sessionUpdate === 'user_message_chunk'
    && update._meta?.messageId === promptId
    && update._meta.hostTurn !== true
    && update._meta.hideFromScrollback !== true
  );
  const start = replay.findIndex(({ update }) => matchesPrompt(update));
  if (start < 0) return null;
  const promptIndex = readNonNegativeInteger(replay[start].update._meta?.promptIndex);
  if (promptIndex === null) return null;

  // The rendered history omits some native updates, including hidden host turns.
  // Require the exact native prompt to be the final turn in the replay.
  for (let index = start + 1; index < replay.length; index += 1) {
    const { update } = replay[index];
    const record = readRecord(update);
    if (matchesPrompt(update)) {
      const chunkPromptIndex = update._meta?.promptIndex;
      if (chunkPromptIndex !== undefined && chunkPromptIndex !== promptIndex) return null;
      continue;
    }
    switch (record?.sessionUpdate) {
      case 'turn_completed': {
        const completedId = record.prompt_id ?? record.promptId;
        if ((record.stop_reason ?? record.stopReason) !== 'cancelled'
          || (completedId !== undefined && completedId !== promptId)) return null;
        break;
      }
      case 'background_tasks':
        if (!Array.isArray(record.tasks) || !record.tasks.every(task => readRecord(task)?.status === 'completed')) {
          return null;
        }
        break;
      case 'available_commands_update':
      case 'config_option_update':
      case 'current_mode_update':
      case 'session_info_update':
      case 'usage_update':
        break;
      default:
        return null;
    }
  }

  return promptIndex;
}

export function grokReplyId(promptId: string): string {
  return `${promptId}:assistant`;
}

/** Unified hides the synthetic user message that opens an automatic turn. */
export function readGrokWakeReminder(update: unknown): { id?: string; content: string } | null {
  const record = readRecord(update);
  const meta = readRecord(record?._meta);
  if (record?.sessionUpdate !== 'user_message_chunk' || meta?.hideFromScrollback !== true) return null;
  return {
    id: readString(meta.messageId),
    content: extractContentText(record.content).trim()
      .replace(/^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/u, '$1'),
  };
}

function readGrokReplay(sessionId: string, replay: readonly AcpSessionNotification[], resumeAt?: string) {
  const parser = createGrokHistoryRecordParser(sessionId, resumeAt, false, true);
  for (const notification of replay) {
    const timestamp = readRecord(notification._meta)?.agentTimestampMs;
    parser.pushRecord({
      method: 'session/update',
      params: notification as unknown as Record<string, unknown>,
      timestamp: typeof timestamp === 'number' ? timestamp : 0,
    });
  }
  return parser;
}

function createGrokHistoryRecordParser(
  sessionId: string,
  resumeAt: string | undefined,
  includePending: boolean,
  replay: boolean,
) {
  let completedTurns: CompletedTurn[] = [];
  let pending: PendingTurn | null = null;
  let activePromptIndex: number | null = null;
  let nextFallbackPromptIndex = 0;
  let turnIndex = 0;
  let compacted = false;

  const commitPending = (
    turn: PendingTurn,
    promptId?: string,
    usage?: GrokHistoryUsage,
    interrupted = false,
  ): boolean => {
    if (replay && turn.userId) turn.assistantId ??= grokReplyId(turn.userId);
    const messages = finalizeTurn(turn, sessionId, promptId);
    if (messages.length === 0 || turn.timelinePromptIndex === null) return false;
    completedTurns.push({
      messages,
      promptId,
      promptIndex: turn.timelinePromptIndex,
      ...(usage ? { usage } : {}),
    });
    if (interrupted) {
      // Steers split one native prompt into several displayed replies.
      for (const segment of completedTurns.filter(item => item.promptIndex === turn.timelinePromptIndex)) {
        for (const message of segment.messages) {
          for (const tool of message.toolCalls ?? []) {
            if (tool.status === 'running') tool.status = 'error';
          }
        }
      }
    }
    turnIndex += 1;
    return true;
  };

  const pushRecord = (record: GrokHistoryRecord | null): void => {
    if (!record || !HISTORY_METHODS.has(record.method)) {
      return;
    }
    if (readString(record.params.sessionId) !== sessionId) {
      return;
    }
    const update = readRecord(record.params.update);
    if (!update) {
      return;
    }

    const updateType = readString(update.sessionUpdate) ?? readString(update.type);
    if (replay && updateType === 'compaction_recorded') {
      compacted = true;
      return;
    }
    if (updateType === 'rewind_marker') {
      const targetPromptIndex = readNonNegativeInteger(update.target_prompt_index)
        ?? readNonNegativeInteger(update.targetPromptIndex);
      pending = null;
      if (targetPromptIndex !== null) {
        completedTurns = completedTurns.filter(turn => turn.promptIndex < targetPromptIndex);
        activePromptIndex = completedTurns.at(-1)?.promptIndex ?? null;
        nextFallbackPromptIndex = targetPromptIndex;
        turnIndex = completedTurns.length;
      }
      return;
    }
    if (updateType === 'user_message_chunk') {
      const meta = readRecord(update._meta);
      if (replay && meta?.hostTurn === true) {
        if (pending) commitPending(pending);
        pending = null;
        return;
      }
      const reminder = replay ? readGrokWakeReminder(update) : null;
      if (reminder) {
        const { id, content } = reminder;
        if (!pending?.isWake || pending.userId !== id) {
          if (pending) commitPending(pending);
          pending = createPendingTurn(turnIndex, record.timestamp);
          pending.isWake = true;
          pending.timelinePromptIndex = activePromptIndex ?? nextFallbackPromptIndex;
          pending.userId = id;
        }
        if (content) pending.blocks.push({ type: 'task_notification', content });
        return;
      }
      const incomingUserId = (replay ? readString(meta?.messageId) : undefined) ?? resolveGrokUpdateMessageId(
        update,
        'user',
        record.params._meta,
      );
      const incomingPromptIndex = readPromptIndex(update);
      const hasPendingUserContent = Boolean(
        pending
        && (pending.userContent || pending.images.length > 0),
      );
      const startsEarlyInterjection = Boolean(
        pending
        && incomingPromptIndex === null
        && (
          pending.promptIndex !== null
          || (pending.isInterjection && hasPendingUserContent && isTextContent(update.content))
        ),
      );
      const startsNewTurn = pending && (
        pending.isWake
        || pending.assistantContent
        || pending.blocks.length > 0
        || startsEarlyInterjection
        || (
          hasPendingUserContent
          && pending.userId !== undefined
          && incomingUserId !== undefined
          && pending.userId !== incomingUserId
        )
      );
      if (pending && startsNewTurn) {
        if (
          replay
          || startsEarlyInterjection
          || pending.assistantContent
          || pending.blocks.length > 0
          || pending.tools.size > 0
        ) {
          commitPending(pending);
        }
        pending = createPendingTurn(
          turnIndex,
          record.timestamp,
          startsEarlyInterjection,
        );
      } else if (!pending) {
        pending = createPendingTurn(turnIndex, record.timestamp);
      }
      if (compacted) {
        pending.blocks.push({ type: 'context_compacted' });
        compacted = false;
      }
      if (incomingPromptIndex !== null) {
        pending.promptIndex ??= incomingPromptIndex;
        pending.timelinePromptIndex ??= incomingPromptIndex;
        activePromptIndex = incomingPromptIndex;
        nextFallbackPromptIndex = Math.max(
          nextFallbackPromptIndex,
          incomingPromptIndex + 1,
        );
      } else if (pending.timelinePromptIndex === null) {
        if (pending.isInterjection && activePromptIndex !== null) {
          pending.timelinePromptIndex = activePromptIndex;
        } else {
          pending.timelinePromptIndex = nextFallbackPromptIndex;
          activePromptIndex = nextFallbackPromptIndex;
          nextFallbackPromptIndex += 1;
        }
      }
      const text = extractContentText(update.content);
      pending.userContent += text;
      const image = extractImageAttachment(
        update.content,
        sessionId,
        pending.turnIndex,
        pending.images.length,
      );
      if (image) pending.images.push(image);
      pending.userId ??= incomingUserId;
      return;
    }

    if (!pending) {
      return;
    }

    const stopHookFeedback = getGrokStopHookFeedback(update);
    if (stopHookFeedback !== null) {
      pending.blocks.push({ type: 'stop_hook', content: stopHookFeedback });
      return;
    }

    if (updateType === 'agent_thought_chunk') {
      const text = extractContentText(update.content);
      appendContentBlock(pending.blocks, 'thinking', text);
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const text = extractContentText(update.content);
      pending.assistantContent += text;
      pending.assistantId ??= replay && pending.userId ? grokReplyId(pending.userId) : resolveGrokUpdateMessageId(
        update,
        'assistant',
        record.params._meta,
      );
      appendContentBlock(pending.blocks, 'text', text);
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      reconcileToolUpdate(pending, update);
      return;
    }

    if (updateType === 'turn_completed') {
      const promptId = readString(update.prompt_id) ?? readString(update.promptId);
      const usage = normalizeUsage(update.usage);
      const stopReason = readString(update.stop_reason) ?? readString(update.stopReason);
      commitPending(pending, promptId, usage, stopReason === 'cancelled');
      pending = null;
    }
  };

  const completeReplay = (): void => {
    if (replay && pending) {
      commitPending(pending);
      pending = null;
    }
  };
  const matches = (turn: CompletedTurn, id: string): boolean => (
    turn.promptId === id || turn.messages.some(message =>
      message.assistantMessageId === id || (replay && message.userMessageId === id),
    )
  );
  const finish = (): ParsedGrokHistory => {
    completeReplay();
    if (resumeAt !== undefined) {
      // Live checkpoints use prompt IDs, while stored messages retain their native IDs.
      const checkpointIndex = completedTurns.findIndex(turn => matches(turn, resumeAt));
      completedTurns = completedTurns.slice(0, checkpointIndex + 1);
    }

    const messages = completedTurns.flatMap(turn => turn.messages);
    if (includePending && pending) messages.push(...finalizeTurn(pending, sessionId));
    let lastUsage: GrokHistoryUsage | undefined;
    for (let index = completedTurns.length - 1; index >= 0; index -= 1) {
      if (completedTurns[index].usage) {
        lastUsage = completedTurns[index].usage;
        break;
      }
    }
    return {
      ...(lastUsage ? { lastUsage } : {}),
      messages,
    };
  };

  return {
    finish,
    locate: (id: string) => {
      completeReplay();
      return completedTurns.find(turn => matches(turn, id))?.promptIndex ?? null;
    },
    pushRecord,
  };
}

export function createGrokPromptIndexResolver(
  sessionId: string,
  resumeAt: string,
): GrokHistoryLineConsumer<number | null> {
  let activePromptIndex: number | null = null;
  let nextFallbackPromptIndex = 0;
  let resolved: number | null = null;
  const legacy = createGrokHistoryParser(sessionId);

  const pushLine = (line: string): boolean => {
    legacy.pushLine(line);
    const record = parseRecord(line);
    if (!record || !HISTORY_METHODS.has(record.method)) return true;
    if (readString(record.params.sessionId) !== sessionId) return true;
    const update = readRecord(record.params.update);
    if (!update) return true;
    const updateType = readString(update.sessionUpdate) ?? readString(update.type);

    if (updateType === 'rewind_marker') {
      const target = readNonNegativeInteger(update.target_prompt_index)
        ?? readNonNegativeInteger(update.targetPromptIndex);
      if (target !== null) nextFallbackPromptIndex = target;
      activePromptIndex = null;
      return true;
    }
    if (updateType === 'user_message_chunk') {
      const advertisedPromptIndex = readPromptIndex(update);
      if (advertisedPromptIndex !== null) {
        activePromptIndex = advertisedPromptIndex;
        nextFallbackPromptIndex = Math.max(
          nextFallbackPromptIndex,
          advertisedPromptIndex + 1,
        );
      } else if (activePromptIndex === null) {
        activePromptIndex = nextFallbackPromptIndex;
        nextFallbackPromptIndex += 1;
      }
      return true;
    }
    if (
      updateType === 'agent_message_chunk'
      && resolveGrokUpdateMessageId(update, 'assistant', record.params._meta) === resumeAt
      && activePromptIndex !== null
    ) {
      resolved = activePromptIndex + 1;
      return false;
    }
    if (updateType === 'turn_completed') {
      const promptId = readString(update.prompt_id) ?? readString(update.promptId);
      if (promptId === resumeAt && activePromptIndex !== null) {
        resolved = activePromptIndex + 1;
        return false;
      }
      activePromptIndex = null;
    }
    return true;
  };

  return { finish: () => {
    if (resolved !== null) return resolved;
    let count = 0;
    for (const message of legacy.finish().messages) {
      if (message.role === 'user' && message.userMessageId) count++;
      if (message.assistantMessageId === resumeAt) return count;
    }
    return null;
  }, pushLine };
}

export async function loadGrokHistory(
  sessionDirectory: string,
  sessionId: string,
  resumeAt?: string,
): Promise<ParsedGrokHistory> {
  return await readGrokUpdates(sessionDirectory, createGrokHistoryParser(sessionId, resumeAt))
    ?? { messages: [] };
}

export async function loadGrokLiveTranscript(
  sessionDirectory: string,
  sessionId: string,
): Promise<ChatMessage[] | null> {
  const history = await readGrokUpdates(sessionDirectory, createGrokHistoryParser(sessionId, undefined, true));
  return history?.messages ?? null;
}

export async function loadGrokPromptIndexAfterAssistant(
  sessionDirectory: string,
  sessionId: string,
  resumeAt: string,
): Promise<number | null> {
  try {
    return await readGrokUpdates(
      sessionDirectory,
      createGrokPromptIndexResolver(sessionId, resumeAt),
    );
  } catch {
    // Fork checkpoint resolution is best-effort; callers treat null as an unknown index.
    return null;
  }
}

/** Streams native updates; resolves null only when the session has no updates file. */
async function readGrokUpdates<T>(
  sessionDirectory: string,
  consumer: GrokHistoryLineConsumer<T>,
): Promise<T | null> {
  try {
    await forEachJSONLLine(
      path.join(sessionDirectory, 'updates.jsonl'),
      line => consumer.pushLine(line),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
    throw error;
  }
  return consumer.finish();
}

function createPendingTurn(
  turnIndex: number,
  timestamp: number,
  isInterjection = false,
): PendingTurn {
  return {
    assistantContent: '',
    blocks: [],
    images: [],
    isInterjection,
    promptIndex: null,
    timelinePromptIndex: null,
    startedAt: normalizeTimestamp(timestamp),
    tools: new Map(),
    toolOrder: [],
    turnIndex,
    userContent: '',
  };
}

function reconcileToolUpdate(turn: PendingTurn, update: Record<string, unknown>): void {
  const id = readString(update.toolCallId);
  if (!id) {
    return;
  }
  const current = turn.tools.get(id);
  const rawNameResolution = resolveGrokRawToolName(current ? {
    provenance: current.rawNameProvenance,
    rawName: current.rawName,
  } : undefined, {
    kind: readString(update.kind),
    title: readString(update.title),
  });
  const rawName = rawNameResolution.rawName;
  const rawInput = update.rawInput !== undefined && (update.rawInput !== null || !current) ? update.rawInput : current?.rawInput;
  const renderedContent = renderToolContent(update.content);
  const rawOutput = update.rawOutput !== undefined && (update.rawOutput !== null || !current)
    ? update.rawOutput
    : current?.rawOutput;
  const normalized = normalizeGrokToolCall({
    kind: readString(update.kind),
    rawInput,
    rawOutput,
    title: rawName,
  }, rawNameResolution);
  const status = normalizeToolStatus(readString(update.status), current?.status);
  const nativeToolUseResult = extractAcpDiffToolUseResult(update.content)
    ?? current?.toolUseResult;
  const output = renderedContent || (update.rawOutput == null
    ? current?.output || normalized.output
    : normalized.output || current?.output) || '';

  if (!current) {
    turn.toolOrder.push(id);
    turn.blocks.push({ toolId: id, type: 'tool_use' });
  }
  turn.tools.set(id, {
    id,
    input: normalized.input,
    name: normalized.name,
    output,
    rawInput,
    rawName,
    rawNameProvenance: rawNameResolution.provenance,
    rawOutput,
    status,
    ...(nativeToolUseResult ? { toolUseResult: nativeToolUseResult } : {}),
  });
}

function finalizeTurn(
  turn: PendingTurn,
  sessionId: string,
  promptId?: string,
): ChatMessage[] {
  if (!turn.isWake && !turn.userContent && turn.images.length === 0) {
    return [];
  }
  const scope = sanitizeId(sessionId);
  const userId = turn.userId ?? `grok-${scope}-turn-${turn.turnIndex}-user`;
  const assistantId = turn.assistantId
    ?? promptId
    ?? `grok-${scope}-turn-${turn.turnIndex}-assistant`;
  const user: ChatMessage = {
    content: turn.userContent,
    id: userId,
    role: 'user',
    timestamp: turn.startedAt,
    ...(!turn.isInterjection ? { userMessageId: userId } : {}),
    ...(turn.images.length > 0 ? { images: turn.images } : {}),
  };

  if (!turn.assistantContent && turn.blocks.length === 0 && turn.tools.size === 0) {
    return [user];
  }
  const toolCalls = turn.toolOrder.flatMap((id) => {
    const tool = turn.tools.get(id);
    if (!tool) {
      return [];
    }
    const providerToolUseResult = normalizeGrokToolUseResult(
      tool.rawName,
      tool.input,
      tool.rawOutput,
      tool.rawInput,
    );
    const toolUseResult: SDKToolUseResult = {
      ...tool.toolUseResult,
      ...providerToolUseResult,
    };
    const toolCall: ToolCallInfo = {
      id: tool.id,
      input: tool.input,
      name: tool.name,
      providerPayload: providerToolUseResult.providerPayload,
      ...(tool.output ? { result: tool.output } : {}),
      status: tool.status,
    };
    if (toolCall.name === TOOL_ASK_USER_QUESTION && providerToolUseResult.answers) {
      toolCall.resolvedAnswers = providerToolUseResult.answers;
    }
    if (toolCall.status === 'completed' && isWriteEditTool(toolCall.name)) {
      const diffData = extractDiffData(toolUseResult, toolCall);
      if (diffData) toolCall.diffData = diffData;
    }
    return [toolCall];
  });
  const assistant: ChatMessage = {
    assistantMessageId: assistantId,
    content: turn.assistantContent,
    ...(turn.blocks.length > 0 ? { contentBlocks: turn.blocks } : {}),
    id: assistantId,
    ...(turn.isWake ? { isAutomaticResponse: true } : {}),
    role: 'assistant',
    timestamp: turn.startedAt,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
  return turn.isWake ? [assistant] : [user, assistant];
}

function appendContentBlock(
  blocks: ContentBlock[],
  type: 'text' | 'thinking',
  content: string,
): void {
  if (!content) {
    return;
  }
  const previous = blocks[blocks.length - 1];
  if (previous?.type === type) {
    previous.content += content;
    return;
  }
  blocks.push({ content, type });
}

function normalizeToolStatus(
  value: string | undefined,
  fallback: ToolCallInfo['status'] | undefined,
): ToolCallInfo['status'] {
  if (value === 'completed') return 'completed';
  if (value === 'failed') return 'error';
  if (value === 'pending' || value === 'in_progress') return 'running';
  return fallback ?? 'running';
}

function extractContentText(value: unknown): string {
  const content = readRecord(value);
  if (!content) {
    return '';
  }
  if (content.type === 'text') {
    return typeof content.text === 'string' ? content.text : '';
  }
  const resource = readRecord(content.resource);
  return resource && typeof resource.text === 'string' ? resource.text : '';
}

function isTextContent(value: unknown): boolean {
  return readRecord(value)?.type === 'text';
}

function extractImageAttachment(
  value: unknown,
  sessionId: string,
  turnIndex: number,
  imageIndex: number,
): ImageAttachment | null {
  const content = readRecord(value);
  if (!content || content.type !== 'image') return null;
  const data = readString(content.data);
  const mediaType = normalizeImageMediaType(content.mimeType);
  if (!data || !mediaType) return null;
  const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.slice('image/'.length);
  return {
    data,
    id: `grok-${sanitizeId(sessionId)}-turn-${turnIndex}-image-${imageIndex}`,
    mediaType,
    name: `Grok image ${imageIndex + 1}.${extension}`,
    size: Buffer.from(data, 'base64').byteLength,
    source: 'file',
  };
}

function renderToolContent(value: unknown): string {
  if (!Array.isArray(value)) {
    return '';
  }
  return value.flatMap((entry) => {
    const record = readRecord(entry);
    if (!record) {
      return [];
    }
    if (record.type === 'content') {
      const text = extractContentText(record.content);
      return text ? [text] : [];
    }
    if (record.type === 'diff') {
      const targetPath = readString(record.path);
      return targetPath ? [`Diff: ${targetPath}`] : [];
    }
    if (record.type === 'terminal') {
      const terminalId = readString(record.terminalId);
      return terminalId ? [`Terminal: ${terminalId}`] : [];
    }
    return [];
  }).join('\n\n');
}

export function resolveGrokUpdateMessageId(
  value: unknown,
  role: 'assistant' | 'user',
  notificationMetadata?: unknown,
): string | undefined {
  const update = readRecord(value);
  if (!update) return undefined;
  const updateMetadata = readRecord(update._meta);
  const outerMetadata = readRecord(notificationMetadata);
  return readString(update.messageId)
    ?? readString(updateMetadata?.eventId)
    ?? readString(outerMetadata?.eventId)
    ?? readString(updateMetadata?.promptId)
    ?? readString(outerMetadata?.promptId)
    ?? (typeof updateMetadata?.promptIndex === 'number'
      ? `${role}-${updateMetadata.promptIndex}`
      : undefined);
}

/**
 * Live Grok chunks can have a fresh event ID per token, so prefer the turn ID.
 * History replay keeps using resolveGrokUpdateMessageId's event-first order.
 */
export function resolveGrokLiveMessageId(
  value: unknown,
  role: 'assistant' | 'user',
  notificationMetadata?: unknown,
): string | undefined {
  const update = readRecord(value);
  if (!update) return undefined;
  const updateMetadata = readRecord(update._meta);
  const outerMetadata = readRecord(notificationMetadata);
  return readString(update.messageId)
    ?? readTurnMessageId(role, updateMetadata, outerMetadata)
    ?? readString(updateMetadata?.eventId)
    ?? readString(outerMetadata?.eventId);
}

function readTurnMessageId(
  role: 'assistant' | 'user',
  updateMetadata: Record<string, unknown> | null,
  outerMetadata: Record<string, unknown> | null,
): string | undefined {
  return readString(updateMetadata?.promptId)
    ?? readString(outerMetadata?.promptId)
    ?? (typeof updateMetadata?.promptIndex === 'number'
      ? `${role}-${updateMetadata.promptIndex}`
      : undefined);
}

function readPromptIndex(update: Record<string, unknown>): number | null {
  const metadata = readRecord(update._meta);
  return readNonNegativeInteger(metadata?.promptIndex);
}

function readNonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function normalizeUsage(value: unknown): GrokHistoryUsage | undefined {
  const usage = readRecord(value);
  if (!usage) {
    return undefined;
  }
  const normalized: GrokHistoryUsage = {};
  for (const key of ['inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'] as const) {
    if (typeof usage[key] === 'number' && Number.isFinite(usage[key])) {
      normalized[key] = usage[key];
    }
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function parseRecord(line: string): GrokHistoryRecord | null {
  if (!line.trim()) {
    return null;
  }
  try {
    const parsed = JSON.parse(line) as unknown;
    const record = readRecord(parsed);
    const params = readRecord(record?.params);
    const method = readString(record?.method);
    if (!record || !params || !method) {
      return null;
    }
    return {
      method,
      params,
      timestamp: typeof record.timestamp === 'number' ? record.timestamp : 0,
    };
  } catch {
    return null;
  }
}

function normalizeTimestamp(value: number): number {
  return value > 0 && value < 1_000_000_000_000 ? value * 1_000 : value;
}

function sanitizeId(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 120) || 'session';
}

function readRecord(value: unknown): Record<string, unknown> | null {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseGrokHistoryContent(content: string, sessionId: string, resumeAt?: string): ParsedGrokHistory {
  const parser = createGrokHistoryParser(sessionId, resumeAt);
  for (const line of content.split(/\r?\n/)) parser.pushLine(line);
  return parser.finish();
}

export function resolveGrokPromptIndexAfterAssistant(content: string, sessionId: string, resumeAt: string): number | null {
  const parser = createGrokPromptIndexResolver(sessionId, resumeAt);
  for (const line of content.split(/\r?\n/)) if (parser.pushLine(line) === false) break;
  return parser.finish();
}
