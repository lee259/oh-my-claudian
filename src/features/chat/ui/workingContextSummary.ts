import type { ChatMessage } from '../../../core/types';
import { classifyFileActivity, extractActivityFilePath } from '../utils/activityFilePath';

export interface WorkingContextFile {
  path: string;
  kind: 'edited' | 'read';
  readCount: number;
  editCount: number;
  added: number;
  removed: number;
  hasDiffStats: boolean;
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
      const path = extractActivityFilePath(toolCall);
      if (!path) continue;

      seq += 1;
      touchOrder.set(path, seq);
      const stats = kind === 'edited' ? toolCall.diffData?.stats : undefined;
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

  return Array.from(byPath.values()).sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'edited' ? -1 : 1;
    return (touchOrder.get(b.path) ?? 0) - (touchOrder.get(a.path) ?? 0);
  });
}
