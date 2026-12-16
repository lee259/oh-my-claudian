import { isWriteEditTool, TOOL_APPLY_PATCH, TOOL_NOTEBOOK_EDIT, TOOL_READ } from '../../../core/tools/toolNames';
import type { ChatMessage, DiffLine, ToolCallInfo } from '../../../core/types';

export interface ChangedFileSummary {
  path: string;
  editCount: number;
  added: number;
  removed: number;
  hasDiffStats: boolean;
  diffLines: DiffLine[];
  latestMessageId: string;
  latestToolId: string;
}

export interface ChangedFilesCollection {
  files: ChangedFileSummary[];
  totalAdded: number;
  totalRemoved: number;
  hasDiffStats: boolean;
}

function extractEditedFilePath(toolCall: ToolCallInfo): string | undefined {
  const presentationName = toolCall.presentation?.name;
  const raw = presentationName === TOOL_READ || (presentationName !== undefined && isWriteEditTool(presentationName))
    ? toolCall.presentation?.summary
    : (toolCall.input?.file_path ?? toolCall.input?.notebook_path);
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/:\d+(?:-\d+)?$/, '') : undefined;
}

function isCompletedFileEdit(toolCall: ToolCallInfo): boolean {
  if (toolCall.status !== 'completed') return false;
  if (toolCall.presentation?.countsAsActivity === false) return false;
  const effectiveName = toolCall.presentation?.name ?? toolCall.name;
  return isWriteEditTool(toolCall.name)
    || toolCall.name === TOOL_APPLY_PATCH
    || toolCall.name === TOOL_NOTEBOOK_EDIT
    || isWriteEditTool(effectiveName);
}

/**
 * Aggregates completed file edits across a conversation's messages,
 * deduplicating repeated edits to the same file and ordering most recently
 * modified files first.
 */
export function collectChangedFiles(messages: readonly ChatMessage[]): ChangedFilesCollection {
  const byPath = new Map<string, ChangedFileSummary>();
  const order: string[] = [];

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.toolCalls?.length) continue;
    for (const toolCall of msg.toolCalls) {
      if (!isCompletedFileEdit(toolCall)) continue;
      const path = extractEditedFilePath(toolCall);
      if (!path) continue;

      const stats = toolCall.diffData?.stats;
      const diffLines = toolCall.diffData?.diffLines ?? [];
      const existing = byPath.get(path);
      if (existing) {
        existing.editCount += 1;
        if (stats) {
          existing.added += stats.added;
          existing.removed += stats.removed;
          existing.hasDiffStats = true;
        }
        // A large rewrite can exceed the engine's argument limit if spread into push().
        for (const line of diffLines) existing.diffLines.push(line);
        existing.latestMessageId = msg.id;
        existing.latestToolId = toolCall.id;
        const prevIndex = order.indexOf(path);
        if (prevIndex >= 0) order.splice(prevIndex, 1);
        order.push(path);
      } else {
        byPath.set(path, {
          path,
          editCount: 1,
          added: stats?.added ?? 0,
          removed: stats?.removed ?? 0,
          hasDiffStats: Boolean(stats),
          diffLines: [...diffLines],
          latestMessageId: msg.id,
          latestToolId: toolCall.id,
        });
        order.push(path);
      }
    }
  }

  const files = order.reverse().map(path => byPath.get(path)!);
  let totalAdded = 0;
  let totalRemoved = 0;
  let hasDiffStats = false;
  for (const file of files) {
    if (file.hasDiffStats) {
      totalAdded += file.added;
      totalRemoved += file.removed;
      hasDiffStats = true;
    }
  }

  return { files, totalAdded, totalRemoved, hasDiffStats };
}
