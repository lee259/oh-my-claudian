import { isWriteEditTool } from '@/core/tools/toolNames';
import type { ChatMessage, ImageAttachment, SubagentInfo, ToolCallInfo } from '@/core/types';
import { mapWithConcurrency } from '@/utils/concurrency';
import { extractDiffData } from '@/utils/diff';
import { toError } from '@/utils/error';

import { DeepSeekOutput, type DeepSeekOutputEvent, deepseekText } from '../normalization/DeepSeekOutput';
import { DeepSeekSubagents } from '../normalization/DeepSeekSubagents';
import { type DeepSeekReader,isRecord } from '../remote/DeepSeekRemoteClient';
import { encodeDeepSeekCheckpoint } from '../types';
import { materializeDeepSeekToolImages, readDeepSeekImages } from './DeepSeekImages';
import { type DeepSeekAddress, type DeepSeekRecord, readDeepSeekJournal, readDeepSeekProjection } from './DeepSeekJournal';

const HISTORY_READ_CONCURRENCY = 4;

function isReplayed(record: DeepSeekRecord): boolean {
  // Replacement copies change model context and failed attempts are native diagnostics.
  return (record.surfaceOp === undefined || record.surfaceOp === 'append')
    && record.type !== 'assistant/attempt';
}

function userMessageSource(record: DeepSeekRecord): unknown {
  return isRecord(record.data.source) ? record.data.source.kind : undefined;
}

function hasHistoryImages(record: DeepSeekRecord): boolean {
  if (!isReplayed(record)) return false;
  const content = record.type === 'user/message' && userMessageSource(record) === 'user'
    ? record.data.content
    : record.type === 'tool/result' && isRecord(record.data.message)
      ? record.data.message.content
      : undefined;
  return Array.isArray(content) && content.some(block => isRecord(block) && block.type === 'image');
}

type HistoryImageRead =
  | { kind: 'input'; images: ImageAttachment[] }
  | { kind: 'output'; record: DeepSeekRecord }
  | { kind: 'failure'; error: Error };

function prefetchHistoryImages(client: DeepSeekReader, sessionId: string, records: readonly DeepSeekRecord[]) {
  const imageRecords = records.filter(hasHistoryImages).values();
  const pending = new Map<DeepSeekRecord, Promise<HistoryImageRead>>();
  const abort = new AbortController();
  const reader: DeepSeekReader = {
    call: (method, args) => client.call(method, args, { signal: abort.signal }),
  };
  let failed = false;

  const startReads = (): void => {
    while (!failed && pending.size < HISTORY_READ_CONCURRENCY) {
      const next = imageRecords.next();
      if (next.done) return;
      const record = next.value;
      const read: Promise<HistoryImageRead> = record.type === 'user/message'
        ? readDeepSeekImages(reader, sessionId, record.data.content).then(images => ({ kind: 'input', images }))
        : materializeDeepSeekToolImages(reader, sessionId, record).then(output => ({ kind: 'output', record: output }));
      pending.set(record, read.catch((error: unknown) => {
        failed = true;
        return { kind: 'failure', error: toError(error, 'DeepSeek history image read failed.') };
      }));
    }
  };

  startReads();
  return async (record: DeepSeekRecord): Promise<HistoryImageRead | undefined> => {
    const read = pending.get(record);
    if (!read) return undefined;
    const result = await read;
    if (result.kind === 'failure') {
      abort.abort();
      throw result.error;
    }
    // Refill only after replay consumes a slot. Fast later reads cannot queue the rest of the transcript.
    pending.delete(record);
    startReads();
    return result;
  };
}

/** Native pages arrive newest first, with records already ordered within each page. */
async function collectJournalRecords(pages: AsyncIterable<DeepSeekRecord[]>): Promise<DeepSeekRecord[]> {
  const newestFirst: DeepSeekRecord[][] = [];
  for await (const page of pages) newestFirst.push(page);
  return newestFirst.reverse().flat();
}

export async function loadDeepSeekHistory(
  client: DeepSeekReader, sessionId: string, throughSeq: number,
  address?: Extract<DeepSeekAddress, { kind: 'subagent' }>,
): Promise<ChatMessage[]> {
  const records = await collectJournalRecords(readDeepSeekJournal(client, sessionId, throughSeq, address));
  const readImages = prefetchHistoryImages(client, sessionId, records);
  const messages: ChatMessage[] = [];
  let assistant: ChatMessage | undefined;
  let turnStart = 0;
  let turnStartIndex = 0;
  let output: DeepSeekOutput | undefined;
  let automatic = true;
  // The journal's turn number; records before any `turn/start` belong to no turn.
  let turnId: string | undefined;
  // Output events belong to the record being replayed; a steer starts a new reply mid-turn.
  let current: DeepSeekRecord | undefined;
  const pendingNotices: Array<{ type: 'task_notification'; content: string }> = [];
  const tools = new Map<string, ToolCallInfo>();
  const ensureAssistant = (record: DeepSeekRecord): ChatMessage => {
    if (!assistant) {
      assistant = { id: `deepseek:${sessionId}:assistant:${record.seq}`, role: 'assistant', content: '', timestamp: record.time,
        contentBlocks: pendingNotices.splice(0), toolCalls: [], ...(automatic ? { isAutomaticResponse: true } : {}),
        ...(turnId !== undefined ? { turnId } : {}),
      };
      messages.push(assistant);
    }
    return assistant;
  };
  for (const record of records) {
    current = record;
    if (!isReplayed(record)) continue;
    if (record.type === 'turn/start') {
      assistant = undefined; automatic = true; turnStart = record.time; turnStartIndex = messages.length; pendingNotices.length = 0;
      turnId = `deepseek:${sessionId}:turn:${typeof record.data.turn === 'number' ? record.data.turn : record.seq}`;
      output = new DeepSeekOutput(event => applyOutput(ensureAssistant(current!), tools, event));
      continue;
    }
    if (record.type === 'user/message') {
      const source = userMessageSource(record);
      if (source === 'user') {
        automatic = false;
        // User input claimed mid-turn is a steer: what follows is a new reply, as live steering renders it.
        assistant = undefined;
        const read = await readImages(record);
        const images = read?.kind === 'input' ? read.images : [];
        messages.push({ id: `deepseek:${sessionId}:user:${record.seq}`, role: 'user', timestamp: record.time,
          content: deepseekText(record.data.content), userMessageId: typeof record.data.id === 'string' ? record.data.id : undefined,
          ...(images.length ? { images } : {}),
        });
      } else if (source === 'tool-jobs' || source === 'subagent-settled') {
        // A native turn may consume pending notices before its queued user input.
        // Keep them for the reply so hydration matches live requested-turn attribution.
        (assistant?.contentBlocks ?? pendingNotices).push({ type: 'task_notification', content: deepseekText(record.data.content) });
      }
      continue;
    }
    if (record.type === 'turn/end') {
      const reason = isRecord(record.data.reason) ? record.data.reason.kind : undefined;
      // A stopped turn is interrupted, as live execution treats it: no completion timing or stats.
      // Cold reads can synthesize this closer beyond the durable log. Only native Stop is forkable.
      const repaired = reason === 'interrupted';
      const stopped = repaired || reason === 'aborted' || reason === 'cancelled';
      const failed = reason === 'error' || reason === 'blocked';
      // Unconsumed notices, or requested input stopped before any output, still end in a reply.
      if (pendingNotices.length || (stopped && !automatic)) ensureAssistant(record);
      // Failed turns keep committed output, but live execution gives them no completed checkpoint.
      if (assistant && !failed) {
        if (!repaired) assistant.assistantMessageId = encodeDeepSeekCheckpoint(record.seq);
        if (stopped) {
          assistant.isInterrupt = true;
        } else {
          const durationMs = Math.max(0, record.time - turnStart);
          assistant.durationSeconds = Math.floor(durationMs / 1000);
          assistant.turnStats = { outputTokens: output?.outputTokens ?? 0, durationMs };
        }
      }
      if (stopped) {
        // Steers split a turn into replies, but cancellation settles all its foreground calls.
        for (const message of messages.slice(turnStartIndex)) {
          if (message.role !== 'assistant') continue;
          for (const tool of message.toolCalls ?? []) {
            if (tool.status === 'running') tool.status = 'error';
          }
        }
      }
      output = undefined; assistant = undefined;
      continue;
    }
    if (record.type.startsWith('assistant/') || record.type.startsWith('tool/') || record.type === 'compaction/end' || record.type === 'request/context') {
      output ??= new DeepSeekOutput(event => applyOutput(ensureAssistant(current!), tools, event));
      const read = await readImages(record);
      output.record(read?.kind === 'output' ? read.record : record);
    }
  }
  if (pendingNotices.length && records.length) ensureAssistant(records.at(-1)!);
  await hydrateChildren(client, sessionId, records, messages);
  return messages;
}

function applyOutput(message: ChatMessage, tools: Map<string, ToolCallInfo>, event: DeepSeekOutputEvent): void {
  if (event.type === 'text_delta' || event.type === 'thinking_delta') {
    const type = event.type === 'text_delta' ? 'text' : 'thinking';
    const last = message.contentBlocks!.at(-1);
    if (last?.type === type) last.content += event.text;
    else message.contentBlocks!.push({ type, content: event.text });
    if (type === 'text') message.content += event.text;
  } else if (event.type === 'tool_started') {
    const tool: ToolCallInfo = { id: event.toolCallId, name: event.name, input: { ...event.input }, status: 'running', providerPayload: event.providerPayload };
    tools.set(tool.id, tool); message.toolCalls!.push(tool); message.contentBlocks!.push({ type: 'tool_use', toolId: tool.id });
  } else if (event.type === 'tool_completed' || event.type === 'tool_output') {
    const tool = tools.get(event.toolCallId);
    if (tool) {
      if (event.type === 'tool_completed') {
        tool.status = event.isError ? 'error' : 'completed'; tool.result = event.content;
        // A failed edit changed nothing; live turns likewise attach a diff only on success.
        if (!event.isError && isWriteEditTool(tool.name)) tool.diffData = extractDiffData(event.toolUseResult, tool);
        if (event.resultDetails?.resolvedAnswers) tool.resolvedAnswers = event.resultDetails.resolvedAnswers;
      }
      tool.resultFormat = event.resultDetails?.resultFormat;
      tool.resultImages = event.resultDetails?.resultImages;
      tool.resolvedAnswers = event.resultDetails?.resolvedAnswers;
    }

  } else if (event.type === 'context_compacted') {
    message.contentBlocks!.push({ type: 'context_compacted' });
  }
}


async function hydrateChildren(client: DeepSeekReader, root: string, records: DeepSeekRecord[], messages: ChatMessage[]): Promise<void> {
  const snapshots = new Map<string, SubagentInfo>();
  const tracker = new DeepSeekSubagents(info => snapshots.set(info.id, info));
  const queue = [{ id: root, records, depth: 0 }];
  const seen = new Set([root]);
  while (queue.length) {
    const parent = queue.shift()!;
    for (const event of parent.records) tracker.parent(event as unknown as Record<string, unknown>);
    if (parent.depth >= 3) continue;
    const children: Array<{ id: string; mode: 'continuable' | 'one-shot' }> = [];
    for (const event of parent.records) {
      const { childId, mode } = event.data;
      if (event.type !== 'subagent/catalog' || typeof childId !== 'string' || seen.has(childId) || (mode !== 'continuable' && mode !== 'one-shot')) continue;
      seen.add(childId);
      children.push({ id: childId, mode });
    }

    const loaded = await mapWithConcurrency(children, async ({ id: childId, mode }) => {
      try {
        const projection = await readDeepSeekProjection(client, childId);
        const childRecords = await collectJournalRecords(readDeepSeekJournal(client, childId, projection.asOfSeq, {
          kind: 'subagent', childSessionId: childId, parentSessionId: parent.id, mode,
        }));
        const materialized = [];
        for (const event of childRecords) materialized.push({ event: await materializeDeepSeekToolImages(client, childId, event) });
        return { childId, childRecords, materialized, cursor: projection.asOfSeq };
      } catch {
        // An unavailable child keeps its parent tool card.
        return null;
      }
    }, HISTORY_READ_CONCURRENCY);

    // The tracker and breadth-first queue consume snapshots in catalog order.
    for (const child of loaded) {
      if (!child) continue;
      try {
        tracker.child(child.childId, { type: 'snapshot', records: child.materialized, cursor: child.cursor });
        queue.push({ id: child.childId, records: child.childRecords, depth: parent.depth + 1 });
      } catch {
        // An unreadable child snapshot must not prevent replay of its siblings.
      }
    }
  }
  const attach = (tools: ToolCallInfo[], depth: number): void => {
    if (depth > 3) return;
    for (const tool of tools) {
      const info = snapshots.get(tool.id);
      if (!info) continue;
      tool.subagent = info;
      attach(info.toolCalls, depth + 1);
    }
  };
  for (const message of messages) attach(message.toolCalls ?? [], 0);
}
