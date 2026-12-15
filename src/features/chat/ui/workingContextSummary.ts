import { isWriteEditTool, TOOL_APPLY_PATCH, TOOL_NOTEBOOK_EDIT, TOOL_READ } from '../../../core/tools/toolNames';
import type { ChatMessage, ToolCallInfo } from '../../../core/types';

export interface WorkingContextFile {
  path: string;
  kind: 'edited' | 'read';
  readCount: number;
  editCount: number;
  added: number;
  removed: number;
  hasDiffStats: boolean;
}

function extractContextFilePath(toolCall: ToolCallInfo): string | undefined {
  const presentationName = toolCall.presentation?.name;
  const raw = presentationName === TOOL_READ || (presentationName !== undefined && isWriteEditTool(presentationName))
    ? toolCall.presentation?.summary
    : (toolCall.input?.file_path ?? toolCall.input?.notebook_path);
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/:\d+(?:-\d+)?$/, '') : undefined;
}

function classifyTool(toolCall: ToolCallInfo): 'edited' | 'read' | null {
  if (toolCall.status !== 'completed') return null;
  if (toolCall.presentation?.countsAsActivity === false) return null;
  const effectiveName = toolCall.presentation?.name ?? toolCall.name;
  if (
    isWriteEditTool(toolCall.name)
    || toolCall.name === TOOL_APPLY_PATCH
    || toolCall.name === TOOL_NOTEBOOK_EDIT
    || isWriteEditTool(effectiveName)
  ) {
    return 'edited';
  }
  if (toolCall.name === TOOL_READ || effectiveName === TOOL_READ) {
    return 'read';
  }
  return null;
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
      const kind = classifyTool(toolCall);
      if (!kind) continue;
      const path = extractContextFilePath(toolCall);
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
