import { TOOL_APPLY_PATCH } from '../../../core/tools/toolNames';
import type { ChatMessage, DiffStats, ToolCallInfo } from '../../../core/types';
import { parseApplyPatchDiffs, parseFileUpdateChangeDiffs } from '../../../utils/diff';
import { classifyFileActivity, extractActivityFilePaths } from '../utils/activityFilePath';

export interface WorkingContextFile {
  path: string;
  kind: 'edited' | 'read';
  readCount: number;
  editCount: number;
  added: number;
  removed: number;
  hasDiffStats: boolean;
}

function extractWorkingContextEntries(
  toolCall: ToolCallInfo,
  kind: 'edited' | 'read',
): Array<{ path: string; stats?: DiffStats }> {
  if (kind === 'edited' && toolCall.name === TOOL_APPLY_PATCH) {
    const fromChanges = parseFileUpdateChangeDiffs(toolCall.input?.changes);
    const diffs = fromChanges.length > 0
      ? fromChanges
      : typeof toolCall.input?.patch === 'string'
        ? parseApplyPatchDiffs(toolCall.input.patch)
        : [];
    if (diffs.length > 0) {
      return diffs
        .map((diff): { path: string; stats?: DiffStats } | null => {
          const path = (diff.movedTo ?? diff.filePath).trim();
          if (!path) return null;
          const hasStats = diff.stats.added > 0 || diff.stats.removed > 0 || diff.diffLines.length > 0;
          return { path, ...(hasStats ? { stats: diff.stats } : {}) };
        })
        .filter((entry): entry is { path: string; stats?: DiffStats } => entry !== null);
    }
  }

  const stats = kind === 'edited' ? toolCall.diffData?.stats : undefined;
  return extractActivityFilePaths(toolCall).map(path => ({ path, stats }));
}

/**
 * Collects unique vault files read or edited during a conversation,
 * ordered with edited files first (most recent first), then read-only files.
 */
export function collectWorkingContextFiles(messages: readonly ChatMessage[]): WorkingContextFile[] {
  const byPath = new Map<string, WorkingContextFile>();
  const touchOrder = new Map<string, number>();
  let seq = 0;

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.toolCalls?.length) continue;
    for (const toolCall of msg.toolCalls) {
      const kind = classifyFileActivity(toolCall);
      if (!kind) continue;
      for (const { path, stats } of extractWorkingContextEntries(toolCall, kind)) {
        seq += 1;
        touchOrder.set(path, seq);
        const existing = byPath.get(path);
        if (existing) {
          if (kind === 'edited') {
            existing.kind = 'edited';
            existing.editCount += 1;
            if (stats) {
              existing.added += stats.added;
              existing.removed += stats.removed;
              existing.hasDiffStats = true;
            }
          } else {
            existing.readCount += 1;
          }
        } else {
          byPath.set(path, {
            path,
            kind,
            readCount: kind === 'read' ? 1 : 0,
            editCount: kind === 'edited' ? 1 : 0,
            added: stats?.added ?? 0,
            removed: stats?.removed ?? 0,
            hasDiffStats: Boolean(stats),
          });
        }
      }
    }
  }

  return Array.from(byPath.values()).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'edited' ? -1 : 1;
    return (touchOrder.get(b.path) ?? 0) - (touchOrder.get(a.path) ?? 0);
  });
}
