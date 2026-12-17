import { createHash } from 'node:crypto';
import * as path from 'node:path';

import { TOOL_WRITE } from '@/core/tools/toolNames';
import type { ChatMessage, SDKToolUseResult, ToolCallInfo, ToolDiffData } from '@/core/types';
import { countLineChanges, structuredPatchToDiffLines } from '@/utils/diff';

export const HERMES_WRITE_DIFF_HISTORY_KEY = 'hermesWriteDiffHistory';

interface WriteDiff {
  filePath: string;
  oldText: string;
  newText: string;
}

export interface HermesWriteDiffEntry {
  messageId: string;
  toolId: string;
  fingerprint: string;
  diff: Omit<WriteDiff, 'newText'>;
}

export function readHermesWriteDiffEntries(state: Record<string, unknown> | undefined, sessionId: string): HermesWriteDiffEntry[] {
  const saved = record(state?.[HERMES_WRITE_DIFF_HISTORY_KEY]);
  if (saved?.sessionId !== sessionId || !Array.isArray(saved.entries)) return [];

  const entries: HermesWriteDiffEntry[] = [];
  for (const value of saved.entries as unknown[]) {
    const entry = record(value);
    const diff = record(entry?.diff);
    if (typeof entry?.messageId !== 'string' || typeof entry.toolId !== 'string' || typeof entry.fingerprint !== 'string'
      || typeof diff?.filePath !== 'string' || typeof diff.oldText !== 'string') continue;
    entries.push({ messageId: entry.messageId, toolId: entry.toolId, fingerprint: entry.fingerprint,
      diff: { filePath: diff.filePath, oldText: diff.oldText } });
  }
  return entries;
}

export function captureHermesWriteDiff(
  message: ChatMessage,
  tool: ToolCallInfo,
  observed: SDKToolUseResult,
  cwd: string,
): HermesWriteDiffEntry | undefined {
  const native = getNativeWriteIdentity(tool);
  if (!native || typeof observed.filePath !== 'string' || typeof observed.oldText !== 'string' || observed.newText !== native.content) return undefined;
  // A rooted Windows path may omit its drive. Resolve both sides against the same vault.
  const absolute = path.isAbsolute(native.filePath);
  const canonical = (value: string) => absolute ? path.resolve(cwd, value) : path.normalize(value);
  if (canonical(observed.filePath) !== canonical(native.filePath)) return undefined;
  return { messageId: message.id, toolId: tool.id, fingerprint: native.fingerprint,
    diff: { filePath: native.filePath, oldText: observed.oldText } };
}

export function restoreHermesWriteDiffs(messages: ChatMessage[], entries: HermesWriteDiffEntry[]): void {
  if (!entries.length) return;
  const savedToolIds = new Set(entries.map(entry => entry.toolId));
  const savedByIdentity = new Map<string, HermesWriteDiffEntry[]>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.toolId, entry.fingerprint]);
    const matches = savedByIdentity.get(key);
    if (matches) matches.push(entry);
    else savedByIdentity.set(key, [entry]);
  }

  const nativeRows = new Set(messages.map(message => message.id));
  const nativeByIdentity = new Map<string, Array<{ messageId: string; tool: ToolCallInfo; filePath: string; content: string }>>();
  for (const message of messages) {
    for (const tool of message.toolCalls ?? []) {
      if (!savedToolIds.has(tool.id)) continue;
      const native = getNativeWriteIdentity(tool);
      if (!native) continue;
      const key = JSON.stringify([tool.id, native.fingerprint]);
      if (!savedByIdentity.has(key)) continue;
      const write = { messageId: message.id, tool, filePath: native.filePath, content: native.content };
      const matches = nativeByIdentity.get(key);
      if (matches) matches.push(write);
      else nativeByIdentity.set(key, [write]);
    }
  }

  for (const [key, writes] of nativeByIdentity) {
    const saved = savedByIdentity.get(key) ?? [];
    for (const write of writes) {
      const exact = saved.filter(entry => entry.messageId === write.messageId);
      const exactNativeCount = writes.filter(match => match.messageId === write.messageId).length;
      // Continuing a loaded session may rewrite its native message rows. A
      // vanished row can be recovered only from an unambiguous tool identity.
      const reminted = writes.length === 1 && saved.length === 1 && !nativeRows.has(saved[0].messageId);
      const entry = exact.length === 1 && exactNativeCount === 1 ? exact[0] : reminted ? saved[0] : undefined;
      if (!write.tool.diffData && entry?.diff.filePath === write.filePath) {
        write.tool.diffData = projectWriteDiff({ ...entry.diff, newText: write.content });
      }
    }
  }
}

function getNativeWriteIdentity(tool: ToolCallInfo): { content: string; filePath: string; fingerprint: string } | undefined {
  if (tool.name !== TOOL_WRITE || tool.providerPayload?.rawName !== 'write_file' || tool.status !== 'completed' || !tool.id || !tool.result) return undefined;
  const input = record(tool.providerPayload.rawInput);
  if (typeof input?.path !== 'string' || !input.path.trim() || typeof input.content !== 'string') return undefined;
  let result: Readonly<Record<string, unknown>> | undefined;
  try { result = record(JSON.parse(tool.result) as unknown); } catch { return undefined; }
  if (!result || typeof result.bytes_written !== 'number' || !Number.isSafeInteger(result.bytes_written) || result.bytes_written < 0) return undefined;

  const modifiedPath: unknown = Array.isArray(result.files_modified) && result.files_modified.length === 1 ? result.files_modified[0] : undefined;
  if (result.files_modified !== undefined && (typeof modifiedPath !== 'string' || !modifiedPath.trim())) return undefined;
  const resolvedPath = result.resolved_path;
  if (resolvedPath !== undefined && (typeof resolvedPath !== 'string' || !resolvedPath.trim() || (modifiedPath !== undefined && resolvedPath !== modifiedPath))) return undefined;
  const filePath = resolvedPath ?? (typeof modifiedPath === 'string' ? modifiedPath : input.path);
  const fingerprint = createHash('sha256').update(JSON.stringify([input.path, input.content, tool.result])).digest('hex');
  return { content: input.content, filePath, fingerprint };
}

function projectWriteDiff(diff: WriteDiff): ToolDiffData | undefined {
  const split = (text: string) => text === '' ? [] : text.replace(/\r?\n$/u, '').split(/\r?\n/u);
  const before = split(diff.oldText);
  const after = split(diff.newText);
  let sharedPrefix = 0;
  while (sharedPrefix < before.length && sharedPrefix < after.length && before[sharedPrefix] === after[sharedPrefix]) sharedPrefix++;
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (beforeEnd > sharedPrefix && afterEnd > sharedPrefix && before[beforeEnd - 1] === after[afterEnd - 1]) {
    beforeEnd--;
    afterEnd--;
  }
  const lines = [
    ...before.slice(0, sharedPrefix).map(line => ` ${line}`),
    ...before.slice(sharedPrefix, beforeEnd).map(line => `-${line}`),
    ...after.slice(sharedPrefix, afterEnd).map(line => `+${line}`),
    ...before.slice(beforeEnd).map(line => ` ${line}`),
  ];
  const diffLines = structuredPatchToDiffLines([{ oldStart: 1, newStart: 1, oldLines: before.length, newLines: after.length, lines }]);
  const stats = countLineChanges(diffLines);
  return stats.added || stats.removed ? { filePath: diff.filePath, diffLines, stats } : undefined;
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
}
