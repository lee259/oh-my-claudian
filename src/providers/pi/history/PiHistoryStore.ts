import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { forEachJSONLLine, type JSONLFileReadOptions } from '@/utils/jsonlFile';

import { isWriteEditTool } from '../../../core/tools/toolNames';
import type { ChatMessage, ContentBlock, ImageAttachment, ToolCallInfo, TurnStats } from '../../../core/types';
import { createTurnStats, isTokenCount } from '../../../core/types';
import { extractUserQuery } from '../../../utils/context';
import { extractDiffData } from '../../../utils/diff';
import { buildImageAttachmentFromBase64 } from '../../../utils/imageAttachment';
import { encodePiModelId } from '../models';
import { getPiTerminalErrorMessage } from '../normalizations/piEventNormalization';
import {
  extractPiToolTextContent,
  normalizePiToolInput,
  normalizePiToolName,
  normalizePiToolUseResult,
} from '../normalizations/piToolNormalization';
import type { PiTreeCursor } from '../types';
import { decodePiRecoveryPrompt } from './PiRecoveryPromptCodec';

export const PI_VIRTUAL_MODEL_API = 'pi-virtual';

export interface PiSessionEntry {
  id?: string;
  message?: Record<string, unknown>;
  parentId?: string;
  raw: Record<string, unknown>;
  type: string;
}

export interface ParsedPiSessionEntries {
  entries: PiSessionEntry[];
  header: Record<string, unknown> | null;
}

export interface ParsePiSessionContentOptions {
  leafEntryId?: string | null;
  includeBranches?: boolean;
  requireLeafEntryId?: boolean;
  syntheticIdNamespace?: string;
}

export interface CreatePiForkSessionFileOptions {
  now?: Date;
  sessionDir?: string;
  sessionId?: string;
  targetCwd?: string;
}

export interface CreatedPiForkSessionFile {
  leafEntryId: string;
  parentSession: string;
  sessionFile: string;
  sessionId: string;
}

interface PiForkRollbackOwnership {
  flight: Promise<void> | null;
  readonly parentSession: string;
  readonly sessionFile: string;
}

const rollbackEligibleForkTargets = new WeakMap<
  CreatedPiForkSessionFile,
  PiForkRollbackOwnership
>();

export function parsePiSessionContent(
  content: string | ParsedPiSessionEntries,
  options: ParsePiSessionContentOptions = {},
): ChatMessage[] {
  const parsed = typeof content === 'string' ? parsePiSessionEntries(content) : content;
  if (options.leafEntryId === null) return [];
  const leafEntryId = options.leafEntryId?.trim();
  if (
    options.requireLeafEntryId
    && (!leafEntryId || !parsed.entries.some(entry => entry.id === leafEntryId))
  ) {
    return [];
  }

  const messages = mapPiSessionEntries(
    resolvePiActivePath(parsed.entries, leafEntryId),
    options.syntheticIdNamespace,
  );
  if (options.includeBranches !== false) {
    const branches = getPiConversationBranches(parsed.entries);
    for (const message of messages) {
      if (message.userMessageId && branches[message.userMessageId]) {
        message.treeBranches = branches[message.userMessageId];
      }
    }
  }
  return messages;
}

/** Returns native user prompts grouped by their nearest shared conversation parent. */
export function getPiConversationBranches(entries: readonly PiSessionEntry[]): Record<string, string[]> {
  const byId = new Map(entries.filter(entry => entry.id).map(entry => [entry.id!, entry]));
  const groups = new Map<string | undefined, string[]>();
  for (const entry of entries) {
    if (!entry.id || entry.message?.role !== 'user') continue;
    if (!entry.parentId && entry.raw.parentId !== null && entry.raw.parent_id !== null) continue;
    let parent = entry.parentId;
    const visited = new Set<string>();
    while (parent && !visited.has(parent)) {
      visited.add(parent);
      const ancestor = byId.get(parent);
      // System messages patch the prompt or tools between prompts; like model changes, they are configuration.
      const conversation = ancestor?.message && getString(ancestor.message.role) !== 'system';
      if (!ancestor || conversation || ancestor.type === 'branch_summary') break;
      parent = ancestor.parentId;
    }
    const group = groups.get(parent) ?? [];
    group.push(entry.id);
    groups.set(parent, group);
  }
  return Object.fromEntries([...groups.values()].flatMap(ids => ids.map(id => [id, ids])));
}

export function correlatePiUserMessages(live: readonly ChatMessage[], native: readonly ChatMessage[]): Record<string, string> {
  const users = live.filter(message => message.role === 'user' && !message.isInterrupt && !message.isRebuiltContext);
  const nativeUsers = native.filter(message => message.role === 'user' && message.userMessageId);
  const nativeIndexes = new Map(nativeUsers.map((message, index) => [message.userMessageId!, index]));
  const result: Record<string, string> = {};
  let localStart = 0;
  let nativeStart = 0;
  const matchGap = (localEnd: number, nativeEnd: number) => {
    const nativeCount = nativeEnd - nativeStart;
    if (localEnd - localStart < nativeCount) return;
    const gap = users.slice(localStart, localStart + nativeCount);
    if (localEnd - localStart > nativeCount) {
      if (!gap.every(message => message.executionInput)
        || users.slice(localStart + nativeCount, localEnd).some(message => message.executionInput)) return;
    }
    if (!gap.every((message, offset) => {
      const candidate = nativeUsers[nativeStart + offset];
      const text = (item: ChatMessage) => extractUserQuery(item.displayContent ?? item.content);
      return !message.userMessageId && text(message) === text(candidate)
        && (message.images?.length ?? 0) === (candidate.images?.length ?? 0)
        && (message.images ?? []).every((image, index) => image.data === candidate.images![index].data
          && image.mediaType === candidate.images![index].mediaType);
    })) return;
    gap.forEach((message, offset) => { result[message.id] = nativeUsers[nativeStart + offset].userMessageId!; });
  };
  for (let index = 0; index < users.length; index++) {
    const id = users[index].userMessageId;
    if (!id) continue;
    const nativeIndex = nativeIndexes.get(id);
    if (nativeIndex === undefined) {
      if (nativeStart === 0) localStart = index + 1;
      continue;
    }
    if (nativeIndex < nativeStart) continue;
    matchGap(index, nativeIndex);
    result[users[index].id] = id;
    localStart = index + 1;
    nativeStart = nativeIndex + 1;
  }
  matchGap(users.length, nativeUsers.length);
  return result;
}

export function resolvePiTreeCursor(entries: readonly PiSessionEntry[], cursor: PiTreeCursor): PiTreeCursor {
  const latest = entries.at(-1)?.id;
  if (!cursor.appendId || !latest || latest === cursor.appendId) return cursor;
  if (!entries.some(entry => entry.id === cursor.appendId)) throw new Error('Pi branch history changed since navigation.');
  const path = resolvePiActivePath(entries, latest);
  if (cursor.leafId !== null && !path.some(entry => entry.id === cursor.leafId)) return cursor;
  return { targetId: latest, leafId: latest, appendId: latest };
}

export function parsePiSessionModel(
  content: string | ParsedPiSessionEntries,
  leafEntryId?: string | null,
  isVirtualModel: (encodedId: string) => boolean = () => false,
): string | null {
  if (leafEntryId === null) return null;
  const parsed = typeof content === 'string' ? parsePiSessionEntries(content) : content;
  const persistedLeafEntryId = leafEntryId?.trim();
  if (
    persistedLeafEntryId
    && !parsed.entries.some(entry => entry.id === persistedLeafEntryId)
  ) {
    return null;
  }
  const entries = resolvePiActivePath(parsed.entries, persistedLeafEntryId);
  let selection: string | null = null;
  let modelChange: string | null = null;
  for (const entry of entries) {
    // A failed routing leaves the virtual model on its response, which names no physical model.
    if (getString(entry.message?.api) === PI_VIRTUAL_MODEL_API) continue;
    const provider = getString(entry.raw.provider)
      ?? getString(entry.message?.provider);
    const modelId = getString(entry.raw.modelId)
      ?? getString(entry.message?.model);
    if (provider && modelId) {
      const model = encodePiModelId(provider, modelId);
      if (entry.type === 'model_change') modelChange = model;
      selection = entry.type !== 'model_change' && modelChange && isVirtualModel(modelChange) ? modelChange : model;
    }
  }
  return selection;
}

export function parsePiSessionEntries(content: string): ParsedPiSessionEntries {
  const parsed: ParsedPiSessionEntries = { entries: [], header: null };
  for (const line of content.split(/\r?\n/)) {
    addPiSessionLine(parsed, line);
  }
  return parsed;
}

/** Streams a native session file so transcripts larger than one JavaScript string stay readable. */
export async function readPiSessionEntries(sessionFile: string, options?: JSONLFileReadOptions): Promise<ParsedPiSessionEntries> {
  const parsed: ParsedPiSessionEntries = { entries: [], header: null };
  await forEachJSONLLine(sessionFile, (line) => {
    addPiSessionLine(parsed, line);
  }, options);
  return parsed;
}

/** Check recent Pi checkpoints in one bounded read. An inconclusive tail falls back to streaming. */
async function checkPiSessionTail(sessionFile: string, matches: (line: string) => boolean): Promise<boolean | null> {
  const handle = await fsp.open(sessionFile, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - 64 * 1024);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    if (bytesRead !== buffer.length) return null;

    // The first fragment may start in a UTF-8 character or even look like a complete JSON object.
    const boundary = start === 0 ? -1 : buffer.indexOf(10);
    if (start > 0 && boundary < 0) return null;
    const lines = buffer.subarray(boundary + 1).toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (matches(lines[i])) return true;
    }
    return start === 0 ? false : null;
  } finally {
    await handle.close();
  }
}

/** Checks a candidate fork source without materializing the session entries. */
export async function hasPiSessionEntry(sessionFile: string, entryId: string): Promise<boolean> {
  const literalId = /^[\w-]+$/.test(entryId);
  const matches = (line: string): boolean => {
    // Native IDs appear literally unless a JSON Unicode escape encodes part of the ID.
    if (literalId && !line.includes(entryId) && !line.includes('\\u')) return false;
    const record = parsePiSessionRecord(line);
    return !!record && getPiRecordType(record) !== 'session' && getString(record.id) === entryId;
  };

  if (!sessionFile.endsWith('.zst')) {
    let timer: number | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error('Timed out reading JSONL history.')), 10_000);
      });
      const result = await Promise.race([checkPiSessionTail(sessionFile, matches), timeout]);
      if (result !== null) return result;
    } finally {
      window.clearTimeout(timer);
    }
  }

  let found = false;
  await forEachJSONLLine(sessionFile, line => {
    if (!matches(line)) return;
    found = true;
    return false;
  });
  return found;
}

function parsePiSessionRecord(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value = JSON.parse(line) as unknown;
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}

function getPiRecordType(record: Record<string, unknown>): string {
  return getString(record.type) ?? getString(record.kind) ?? '';
}

function addPiSessionLine(parsed: ParsedPiSessionEntries, line: string): void {
  const record = parsePiSessionRecord(line);
  if (!record) return;

  const type = getPiRecordType(record);
  if (type === 'session') {
    parsed.header = record;
    return;
  }

  // A custom entry's `data` is extension state, never part of the conversation.
  const message = getRecord(record.message)
    ?? (type === 'custom' ? undefined : getRecord(record.data))
    ?? inferMessageRecord(record);
  parsed.entries.push({
    ...(getString(record.id) ? { id: getString(record.id)! } : {}),
    ...(message ? { message } : {}),
    ...(getString(record.parentId) ?? getString(record.parent_id)
      ? { parentId: (getString(record.parentId) ?? getString(record.parent_id))! }
      : {}),
    raw: record,
    type,
  });
}

export async function readPiSessionHeader(
  sessionFile: string,
): Promise<Record<string, unknown> | null> {
  const maxHeaderBytes = 64 * 1024;
  let handle: fsp.FileHandle | null = null;
  try {
    handle = await fsp.open(sessionFile, 'r');
    const buffer = Buffer.alloc(maxHeaderBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, bytesRead).toString('utf8');
    const newlineIndex = content.search(/\r?\n/);
    if (newlineIndex === -1 && bytesRead === maxHeaderBytes) {
      return null;
    }
    const firstLine = newlineIndex === -1 ? content : content.slice(0, newlineIndex);
    const parsed = JSON.parse(firstLine) as unknown;
    if (!isPlainObject(parsed) || getString(parsed.type) !== 'session') {
      return null;
    }
    return parsed;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function resolvePiActivePath(entries: readonly PiSessionEntry[], leafId?: string): PiSessionEntry[] {
  const entriesWithIds = entries.filter((entry): entry is PiSessionEntry & { id: string } => !!entry.id);
  if (entriesWithIds.length === 0) {
    return [...entries];
  }

  const hasBranchGraph = hasPiBranchGraph(entriesWithIds);
  if (!leafId && !hasBranchGraph) {
    return [...entries];
  }

  const byId = new Map(entriesWithIds.map(entry => [entry.id, entry] as const));
  const targetLeafId = leafId && byId.has(leafId)
    ? leafId
    : entriesWithIds[entriesWithIds.length - 1]?.id;
  if (!targetLeafId) {
    return [...entries];
  }

  const activePath = hasBranchGraph
    ? resolvePiGraphEntryPath(byId, targetLeafId)
    : resolvePiLinearEntryPath(entries, targetLeafId);
  if (activePath.length === 0) {
    return [...entries];
  }

  return hasBranchGraph
    ? includePiGraphPathEntries(entries, activePath)
    : includePiLinearPathEntries(entries, activePath);
}

export function resolvePiEntryPath(entries: PiSessionEntry[], leafId: string): PiSessionEntry[] {
  const entriesWithIds = entries.filter((entry): entry is PiSessionEntry & { id: string } => !!entry.id);
  const byId = new Map(entriesWithIds.map(entry => [entry.id, entry] as const));
  if (!byId.has(leafId)) {
    return [];
  }

  const hasBranchGraph = hasPiBranchGraph(entriesWithIds);
  const activePath = hasBranchGraph
    ? resolvePiGraphEntryPath(byId, leafId)
    : resolvePiLinearEntryPath(entries, leafId);
  if (activePath.length === 0) {
    return [];
  }

  return hasBranchGraph
    ? includePiGraphPathEntries(entries, activePath)
    : includePiLinearPathEntries(entries, activePath);
}

function hasPiBranchGraph(entriesWithIds: PiSessionEntry[]): boolean {
  return entriesWithIds.some(entry => !!entry.parentId && !isToolResultEntry(entry));
}

function resolvePiGraphEntryPath(
  byId: Map<string, PiSessionEntry>,
  targetLeafId: string,
): PiSessionEntry[] {
  const activePath: PiSessionEntry[] = [];
  const seen = new Set<string>();
  let current: PiSessionEntry | undefined = byId.get(targetLeafId);
  while (current) {
    if (!current.id || seen.has(current.id)) {
      break;
    }
    seen.add(current.id);
    activePath.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }

  return activePath;
}

function resolvePiLinearEntryPath(entries: readonly PiSessionEntry[], targetLeafId: string): PiSessionEntry[] {
  const leafIndex = entries.findIndex(entry => entry.id === targetLeafId);
  if (leafIndex < 0) {
    return [];
  }
  return entries.slice(0, leafIndex + 1);
}

function includePiGraphPathEntries(
  entries: readonly PiSessionEntry[],
  activePath: PiSessionEntry[],
): PiSessionEntry[] {
  const activeIds = new Set(activePath.map(entry => entry.id).filter((id): id is string => !!id));
  const activeToolCallIds = collectToolCallIds(activePath);
  return entries.filter((entry) => {
    // Tool results are ordinary tree entries; one off the leaf-to-root walk belongs to another branch.
    if (entry.id) {
      return activeIds.has(entry.id);
    }
    if (entry.parentId && activeIds.has(entry.parentId)) {
      return true;
    }
    const toolCallId = isToolResultEntry(entry) ? getToolResultCallId(entry) : null;
    return !!toolCallId && activeToolCallIds.has(toolCallId);
  });
}

function includePiLinearPathEntries(
  entries: readonly PiSessionEntry[],
  activePath: PiSessionEntry[],
): PiSessionEntry[] {
  const activeEntries = new Set(activePath);
  const activeToolCallIds = collectToolCallIds(activePath);
  return entries.filter((entry) => {
    if (activeEntries.has(entry)) {
      return true;
    }
    if (!isToolResultEntry(entry)) {
      return false;
    }
    const toolCallId = getToolResultCallId(entry);
    return !!toolCallId && activeToolCallIds.has(toolCallId);
  });
}

/**
 * Pending forks saved before replies were checkpointed at their last tool result name the assistant entry
 * that made the calls. Follows such a checkpoint along its unbranched descendants.
 */
export function resolvePiForkCheckpoint(entries: readonly PiSessionEntry[], resumeAt: string): string {
  const assistant = entries.find(entry => entry.id === resumeAt);
  return assistant && isAssistantMessageEntry(assistant)
    ? followPiReplyCheckpoint(assistant, resumeAt, unbranchedPiDescendants(entries, resumeAt))
    : resumeAt;
}

/** A branch makes which results belong to an entry ambiguous, so the walk ends there. */
function* unbranchedPiDescendants(entries: readonly PiSessionEntry[], id: string): Generator<PiSessionEntry> {
  let current = id;
  for (;;) {
    const children = entries.filter(entry => entry.parentId === current);
    const [child] = children;
    if (children.length !== 1 || !child.id) return;
    yield child;
    current = child.id;
  }
}

/**
 * A reply's fork checkpoint is its assistant entry, moved over the results of that entry's tool batch that
 * follow it, as when a terminating batch ends the run. A later assistant entry starts its own reply.
 */
function followPiReplyCheckpoint(assistant: PiSessionEntry, assistantId: string, following: Iterable<PiSessionEntry>): string {
  const message = assistant.message ?? assistant.raw;
  const callIds = new Set(extractAssistantToolCalls(message.content ?? message.parts ?? message.blocks).map(call => call.id));
  let checkpoint = assistantId;
  for (const entry of following) {
    const step = stepPiReplyCheckpoint(entry, id => callIds.has(id));
    if (step === 'end' || !entry.id) break;
    if (step === 'result') checkpoint = entry.id;
  }
  return checkpoint;
}

/** A result of the batch moves a checkpoint; state that extensions and settings changes record between results passes. */
function stepPiReplyCheckpoint(entry: PiSessionEntry, hasCall: (id: string) => boolean): 'result' | 'pass' | 'end' {
  if (isToolResultEntry(entry)) {
    const callId = getToolResultCallId(entry);
    return callId && hasCall(callId) ? 'result' : 'end';
  }
  return PI_UNDISPLAYED_STATE_ENTRY_TYPES.has(entry.type) ? 'pass' : 'end';
}

/** Entries that record extension, settings, session metadata or usage between a batch's results without adding a message. */
const PI_UNDISPLAYED_STATE_ENTRY_TYPES = new Set(['custom', 'label', 'model_change', 'session_info', 'thinking_level_change', 'usage']);

export async function createPiForkSessionFile(
  sourceSessionFile: string,
  savedResumeAt: string,
  options: CreatePiForkSessionFileOptions = {},
): Promise<CreatedPiForkSessionFile> {
  const parsed = await readPiSessionEntries(sourceSessionFile);
  const resumeAt = resolvePiForkCheckpoint(parsed.entries, savedResumeAt);
  const branchEntries = resolvePiEntryPath(parsed.entries, resumeAt);
  if (branchEntries.length === 0) {
    throw new Error(`Pi fork checkpoint not found: ${resumeAt}`);
  }

  const timestamp = options.now ?? new Date();
  const timestampText = timestamp.toISOString();
  const sessionId = options.sessionId ?? randomUUID();
  const sessionDir = options.sessionDir ?? path.dirname(sourceSessionFile);
  const sessionFile = path.join(
    sessionDir,
    `${timestampText.replace(/[:.]/g, '-')}_${sessionId}.jsonl`,
  );
  const sourceCwd = typeof parsed.header?.cwd === 'string' && parsed.header.cwd.trim()
    ? parsed.header.cwd.trim()
    : process.cwd();
  const header = {
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: timestampText,
    cwd: options.targetCwd ?? sourceCwd,
    parentSession: sourceSessionFile,
  };

  await fsp.mkdir(sessionDir, { recursive: true });
  // Write per record: a long branch can exceed one JavaScript string.
  const handle = await fsp.open(sessionFile, 'wx');
  try {
    // FileHandle.writeFile continues from the current position until every byte is written.
    await handle.writeFile(`${JSON.stringify(header)}\n`);
    for (const entry of branchEntries) await handle.writeFile(`${JSON.stringify(entry.raw)}\n`);
  } finally {
    await handle.close();
  }

  const created = {
    leafEntryId: resumeAt,
    parentSession: sourceSessionFile,
    sessionFile,
    sessionId,
  };
  rollbackEligibleForkTargets.set(created, {
    flight: null,
    parentSession: sourceSessionFile,
    sessionFile,
  });
  return created;
}

export async function rollbackCreatedPiForkSessionFile(
  created: CreatedPiForkSessionFile,
): Promise<void> {
  const ownership = rollbackEligibleForkTargets.get(created);
  if (!ownership) {
    throw new Error('Pi fork rollback target is not owned by this process.');
  }
  if (!ownership.flight) {
    ownership.flight = (async () => {
      if (path.resolve(ownership.sessionFile) === path.resolve(ownership.parentSession)) {
        throw new Error('Pi fork rollback cannot remove the source session.');
      }
      await fsp.unlink(ownership.sessionFile);
      rollbackEligibleForkTargets.delete(created);
    })();
  }
  return ownership.flight;
}

export function findPiSessionFile(
  sessionIdOrFile: string,
  cwd?: string | null,
  sessionDir?: string | null,
): string | null {
  const trimmed = sessionIdOrFile.trim();
  if (!trimmed) {
    return null;
  }

  if (path.isAbsolute(trimmed) && fileExists(trimmed)) {
    return trimmed;
  }

  const roots = [
    sessionDir,
    cwd ? path.join(cwd, '.pi', 'agent', 'sessions') : null,
    path.join(os.homedir(), '.pi', 'agent', 'sessions'),
  ].filter((root): root is string => !!root);

  for (const root of roots) {
    const direct = path.join(root, trimmed.endsWith('.jsonl') ? trimmed : `${trimmed}.jsonl`);
    if (fileExists(direct)) {
      return direct;
    }

    const found = findSessionFileInRoot(root, trimmed);
    if (found) {
      return found;
    }
  }

  return null;
}

/** Searches exactly one caller-owned root without adding implicit fallback roots. */
export function findPiSessionFileInRoot(
  sessionId: string,
  root: string,
): string | null {
  const trimmed = sessionId.trim();
  if (!trimmed || path.isAbsolute(trimmed) || /[\\/]/.test(trimmed)) {
    return null;
  }

  const direct = path.join(root, trimmed.endsWith('.jsonl') ? trimmed : `${trimmed}.jsonl`);
  if (fileExists(direct)) {
    return direct;
  }
  return findSessionFileInRoot(root, trimmed);
}

export function derivePiSessionsRootFromSessionPath(sessionPath: string): string | null {
  const normalized = sessionPath.trim();
  if (!normalized) {
    return null;
  }

  return path.dirname(normalized);
}

function mapPiSessionEntries(
  entries: PiSessionEntry[],
  syntheticIdNamespace?: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  let turnStartedAt: number | undefined;
  let responseStart = 0;
  const stats = new PiTurnStats();
  const toolCalls: PiReplayToolIndex = new Map();
  let pendingError: { message: ChatMessage; text: string } | undefined;
  const flushPendingError = (): void => {
    if (!pendingError) return;
    const content = `\n\n**Error:** ${pendingError.text}`;
    pendingError.message.content += content;
    (pendingError.message.contentBlocks ??= []).push({ type: 'text', content });
    pendingError = undefined;
  };

  for (const entry of entries) {
    // Hidden native triggers still separate automatic replies from a completed response.
    if (entry.type === 'custom_message' && !stats.isRunning) {
      flushPendingError();
      responseStart = messages.length;
      turnStartedAt = parsePiTimestamp(entry.raw.timestamp);
    }
    const turnStats = stats.add(entry);
    const mapped = mapPiSessionEntry(entry, messages, toolCalls, syntheticIdNamespace);
    // A reply that ends on a terminating tool batch is checkpointed at its last result, as live turns are.
    const reply = messages.at(-1);
    if (!mapped && entry.id && reply?.role === 'assistant' && reply.toolCalls?.length
      && stepPiReplyCheckpoint(entry, id => toolCalls.get(id)?.message === reply) === 'result') {
      reply.assistantMessageId = entry.id;
    }
    if (mapped) {
      const previous = messages[messages.length - 1];
      if (isAssistantMessageEntry(entry) && messages.length > responseStart
        && canMergeAssistantContinuation(previous, mapped)) {
        mergeAssistantContinuation(previous, mapped, toolCalls);
      } else {
        messages.push(mapped);
        if (mapped.toolCalls) indexPiToolCalls(toolCalls, mapped, mapped.toolCalls);
      }

      const nativeMessage = entry.message ?? entry.raw;
      if (mapped.role === 'user') {
        flushPendingError();
        turnStartedAt = parsePiTimestamp(nativeMessage.timestamp) ?? parsePiTimestamp(entry.raw.timestamp);
      } else if (isBoundaryMessage(mapped)) {
        turnStartedAt = undefined;
      } else if (mapped.role === 'assistant') {
        const stopReason = getString(nativeMessage.stopReason);
        const error = getPiTerminalErrorMessage({ type: 'message_end', message: nativeMessage });
        if (error) {
          pendingError = { message: messages[messages.length - 1], text: error };
        } else if (stopReason === 'stop' || stopReason === 'length' || stopReason === 'aborted') {
          // A retry can recover without a new prompt.
          pendingError = undefined;
        }
        const completedAt = parsePiTimestamp(entry.raw.timestamp);
        if ((stopReason === 'stop' || stopReason === 'length')
          && turnStats && turnStartedAt !== undefined && completedAt !== undefined
          && completedAt >= turnStartedAt) {
          messages[messages.length - 1].turnStats = turnStats;
          messages[messages.length - 1].durationSeconds = Math.floor((completedAt - turnStartedAt) / 1_000);
        }
      }
    }
  }

  flushPendingError();
  return messages;
}

class PiTurnStats {
  private running = false;
  private startedAt: number | undefined;
  private outputTokens: number | undefined = 0;

  get isRunning(): boolean {
    return this.running;
  }

  private startTurn(timestamp: number | undefined): void {
    this.running = true;
    this.startedAt = timestamp;
    this.outputTokens = 0;
  }

  add(entry: PiSessionEntry): TurnStats | undefined {
    const message = entry.message ?? entry.raw;
    const role = getString(message.role) ?? inferRole(entry.type);
    if (role === 'user' || (entry.type === 'custom_message' && !this.running)) {
      this.startTurn(parsePiTimestamp(message.timestamp) ?? parsePiTimestamp(entry.raw.timestamp));
    } else if (entry.type === 'compaction') {
      this.running = false;
      this.startedAt = undefined;
    } else if (role === 'assistant') {
      const output = getRecord(message.usage)?.output;
      this.outputTokens = this.outputTokens !== undefined && isTokenCount(output)
        ? this.outputTokens + output
        : undefined;
      const stopReason = getString(message.stopReason);
      this.running = !stopReason || stopReason === 'toolUse';
      const completedAt = parsePiTimestamp(entry.raw.timestamp);
      const result = (stopReason === 'stop' || stopReason === 'length')
        && this.startedAt !== undefined && completedAt !== undefined
        ? createTurnStats(this.outputTokens, completedAt - this.startedAt)
        : undefined;
      if (stopReason && stopReason !== 'toolUse') this.startedAt = undefined;
      return result;
    }
    return undefined;
  }
}

export function getPiTurnStats(
  entries: PiSessionEntry[],
  assistantId: string | undefined,
): TurnStats | undefined {
  const stats = new PiTurnStats();
  for (const entry of entries) {
    const result = stats.add(entry);
    if (assistantId && entry.id === assistantId) return result;
  }
  return undefined;
}

/** The fork checkpoint of the reply that ends a native path, by the rule replay applies to each reply. */
export function findPiReplyCheckpointId(entries: readonly PiSessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const assistant = entries[index];
    if (!isAssistantMessageEntry(assistant)) continue;
    return assistant.id ? followPiReplyCheckpoint(assistant, assistant.id, entries.slice(index + 1)) : null;
  }
  return null;
}

function parsePiTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

function isAssistantMessageEntry(entry: PiSessionEntry): boolean {
  const message = entry.message ?? entry.raw;
  return (getString(message.role) ?? inferRole(entry.type)) === 'assistant';
}

function isBoundaryMessage(message: ChatMessage): boolean {
  return message.contentBlocks?.some(block => block.type === 'context_compacted') === true;
}

function canMergeAssistantContinuation(
  previous: ChatMessage | undefined,
  next: ChatMessage,
): previous is ChatMessage {
  return previous?.role === 'assistant'
    && next.role === 'assistant'
    && !isBoundaryMessage(previous)
    && !isBoundaryMessage(next);
}

type PiReplayToolIndex = Map<string, { message: ChatMessage; call: ToolCallInfo }>;

function indexPiToolCalls(index: PiReplayToolIndex, message: ChatMessage, calls: readonly ToolCallInfo[]): void {
  // A result belongs to the latest reply with this ID and the first matching call in that reply.
  for (let position = calls.length - 1; position >= 0; position--) {
    const call = calls[position];
    index.set(call.id, { message, call });
  }
}

function mergeAssistantContinuation(target: ChatMessage, source: ChatMessage, index: PiReplayToolIndex): void {
  target.content += source.content;
  target.assistantMessageId = source.assistantMessageId ?? target.assistantMessageId;

  if (source.contentBlocks?.length) {
    const blocks = target.contentBlocks ??= [];
    for (const block of source.contentBlocks) blocks.push(block);
  }

  if (source.toolCalls?.length) {
    const newCalls = source.toolCalls.filter(call => index.get(call.id)?.message !== target);
    if (newCalls.length > 0) {
      const calls = target.toolCalls ??= [];
      for (const call of newCalls) calls.push(call);
      indexPiToolCalls(index, target, newCalls);
    }
  }
}

function mapPiSessionEntry(
  entry: PiSessionEntry,
  messages: ChatMessage[],
  toolCalls: PiReplayToolIndex,
  syntheticIdNamespace?: string,
): ChatMessage | null {
  const message = entry.message ?? entry.raw;
  const role = getString(message.role) ?? inferRole(entry.type);
  const timestamp = getTimestamp(message.timestamp ?? entry.raw.timestamp);

  if (role === 'user') {
    const rawContent = extractTextContent(message.content ?? message.text ?? message.message);
    const recoveryPrompt = decodePiRecoveryPrompt(rawContent);
    const content = recoveryPrompt?.currentInput ?? (recoveryPrompt ? '' : rawContent);
    const displayContent = extractPiSkillDisplayContent(content);
    const messageId = entry.id ?? createSyntheticPiMessageId(
      'user',
      messages.length,
      syntheticIdNamespace,
    );
    const images = extractUserImages(
      message.content ?? message.parts ?? message.blocks,
      messageId,
    );
    if (recoveryPrompt?.currentInput === null && images.length === 0) {
      return null;
    }
    return {
      content,
      ...(displayContent ? { displayContent } : {}),
      id: messageId,
      ...(images.length > 0 ? { images } : {}),
      role: 'user',
      timestamp,
      userMessageId: entry.id,
    };
  }

  if (role === 'assistant') {
    const contentBlocks = extractAssistantContentBlocks(message.content ?? message.parts ?? message.blocks);
    const toolCalls = extractAssistantToolCalls(message.content ?? message.parts ?? message.blocks);
    const text = contentBlocks
      .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
      .map(block => block.content)
      .join('');

    return {
      assistantMessageId: entry.id,
      content: text,
      ...(contentBlocks.length > 0 ? { contentBlocks } : {}),
      id: entry.id ?? createSyntheticPiMessageId(
        'assistant',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
    };
  }

  if (isToolResultEntry(entry)) {
    applyToolResult(toolCalls, entry);
    return null;
  }

  if (entry.type === 'compaction') {
    return {
      content: '',
      contentBlocks: [{ type: 'context_compacted' }],
      id: entry.id ?? createSyntheticPiMessageId(
        'compaction',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
    };
  }

  if (
    (entry.type === 'branch_summary' || entry.type === 'compactionSummary' || entry.type === 'custom_message')
    && entry.raw.display !== false
  ) {
    const content = extractTextContent(entry.raw.content ?? entry.raw.summary ?? entry.raw.message);
    if (!content) {
      return null;
    }
    return {
      content,
      contentBlocks: [{ type: 'text', content }],
      id: entry.id ?? createSyntheticPiMessageId(
        'notice',
        messages.length,
        syntheticIdNamespace,
      ),
      role: 'assistant',
      timestamp,
    };
  }

  return null;
}

function createSyntheticPiMessageId(
  kind: string,
  index: number,
  namespace?: string,
): string {
  const localId = `pi-${kind}-${index}`;
  return namespace ? `${namespace}:${localId}` : localId;
}

function extractPiSkillDisplayContent(content: string): string | undefined {
  const match = content.match(
    /^<skill name="([^"]+)" location="[^"]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/,
  );
  if (!match) return undefined;

  const visibleArguments = match[2] ? extractUserQuery(match[2]) : '';
  return `/skill:${match[1]}${visibleArguments ? ` ${visibleArguments}` : ''}`;
}

function extractAssistantContentBlocks(value: unknown): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const parts = Array.isArray(value) ? value : [{ type: 'text', text: extractTextContent(value) }];

  for (const part of parts) {
    if (!isPlainObject(part)) {
      continue;
    }

    const type = getString(part.type);
    if (type === 'thinking' || type === 'reasoning') {
      const content = extractTextContent(part.thinking ?? part.text ?? part.content);
      if (content) {
        blocks.push({ type: 'thinking', content });
      }
      continue;
    }

    if (type === 'toolCall' || type === 'tool_call' || type === 'toolUse' || type === 'tool_use') {
      const toolId = getString(part.id) ?? getString(part.toolCallId) ?? getString(part.callId);
      if (toolId) {
        blocks.push({ type: 'tool_use', toolId });
      }
      continue;
    }

    const content = extractTextContent(part.text ?? part.content);
    if (content) {
      blocks.push({ type: 'text', content });
    }
  }

  return blocks;
}

function extractUserImages(value: unknown, messageId: string): ImageAttachment[] {
  const parts = Array.isArray(value) ? value : [];
  const images: ImageAttachment[] = [];

  for (const part of parts) {
    if (!isPlainObject(part)) {
      continue;
    }

    const type = getString(part.type);
    if (type !== 'image') {
      continue;
    }

    const data = getString(part.data);
    const mediaType = getString(part.mimeType) ?? getString(part.mime_type) ?? getString(part.mediaType);
    if (!data || !mediaType) {
      continue;
    }

    const image = buildImageAttachmentFromBase64({
      data,
      id: `pi-img-${messageId}-${images.length}`,
      mediaType,
      name: getString(part.name) ?? getString(part.filename) ?? `image-${images.length + 1}.${mediaType.split('/')[1] ?? 'img'}`,
    });
    if (image) {
      images.push(image);
    }
  }

  return images;
}

function extractAssistantToolCalls(value: unknown): ToolCallInfo[] {
  const parts = Array.isArray(value) ? value : [];
  return parts.flatMap((part): ToolCallInfo[] => {
    if (!isPlainObject(part)) {
      return [];
    }

    const type = getString(part.type);
    if (type !== 'toolCall' && type !== 'tool_call' && type !== 'toolUse' && type !== 'tool_use') {
      return [];
    }

    const id = getString(part.id) ?? getString(part.toolCallId) ?? getString(part.callId);
    const rawName = getString(part.name) ?? getString(part.tool) ?? getString(part.toolName);
    if (!id || !rawName) {
      return [];
    }
    const name = normalizePiToolName(rawName);

    return [{
      id,
      input: normalizePiToolInput(part.input ?? part.arguments ?? part.args, name),
      name,
      status: 'running',
    }];
  });
}

function collectToolCallIds(entries: PiSessionEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    const message = entry.message ?? entry.raw;
    const parts = message.content ?? message.parts ?? message.blocks;
    for (const toolCall of extractAssistantToolCalls(parts)) {
      ids.add(toolCall.id);
    }
  }
  return ids;
}

function isToolResultEntry(entry: PiSessionEntry): boolean {
  const message = entry.message ?? entry.raw;
  return entry.type === 'toolResult'
    || entry.type === 'tool_result'
    || getString(message.role) === 'toolResult'
    || getString(message.role) === 'tool_result';
}

function getToolResultCallId(entry: PiSessionEntry): string | null {
  const message = entry.message ?? entry.raw;
  return getString(message.toolCallId)
    ?? getString(message.tool_call_id)
    ?? getString(message.id)
    ?? getString(entry.raw.toolCallId)
    ?? getString(entry.raw.tool_call_id)
    ?? getString(entry.raw.id);
}

function applyToolResult(index: PiReplayToolIndex, entry: PiSessionEntry): void {
  const toolCallId = getToolResultCallId(entry);
  const toolCall = toolCallId ? index.get(toolCallId)?.call : undefined;
  if (!toolCall) return;

  const resultMessage = entry.message ?? entry.raw;
  toolCall.status = resultMessage.error === true || resultMessage.isError === true ? 'error' : 'completed';
  toolCall.result = extractPiToolTextContent(resultMessage.result ?? resultMessage.content ?? resultMessage.output);
  const resultDetails = normalizePiToolUseResult(
    toolCall.name,
    resultMessage.result ?? resultMessage.content ?? resultMessage.output,
  );
  if (resultDetails?.resultFormat === 'plain') toolCall.resultFormat = 'plain';
  if (Array.isArray(resultDetails?.resultImages)) {
    toolCall.resultImages = resultDetails.resultImages as ToolCallInfo['resultImages'];
  }
  if (toolCall.status === 'completed' && isWriteEditTool(toolCall.name)) {
    const diffData = extractDiffData(resultMessage, toolCall);
    if (diffData) {
      toolCall.diffData = diffData;
    }
  }
}

function inferMessageRecord(record: Record<string, unknown>): Record<string, unknown> | undefined {
  return getString(record.role) ? record : undefined;
}

function inferRole(type: string): string | null {
  if (type === 'user' || type === 'assistant') {
    return type;
  }
  return null;
}

function extractTextContent(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(extractTextContent).filter(Boolean).join('');
  }

  if (!isPlainObject(value)) {
    return '';
  }

  if (typeof value.text === 'string') {
    return value.text;
  }

  if (typeof value.content === 'string') {
    return value.content;
  }

  return '';
}

function findSessionFileInRoot(root: string, sessionId: string): string | null {
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    for (const entry of entries) {
      const candidate = path.join(root, entry.name);
      if (entry.isDirectory()) {
        const nested = findSessionFileInRoot(candidate, sessionId);
        if (nested) {
          return nested;
        }
      } else if (
        entry.isFile()
        && entry.name.endsWith('.jsonl')
        && entry.name.includes(sessionId)
      ) {
        return candidate;
      }
    }
  } catch {
    return null;
  }

  return null;
}

function fileExists(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return parsed;
    }
  }
  return Date.now();
}

function getRecord(value: unknown): Record<string, unknown> | null {
  return isPlainObject(value) ? value : null;
}

function getString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
