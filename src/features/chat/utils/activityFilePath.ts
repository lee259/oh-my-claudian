import { isWriteEditTool, TOOL_APPLY_PATCH, TOOL_NOTEBOOK_EDIT, TOOL_READ } from '../../../core/tools/toolNames';
import type { ToolCallInfo } from '../../../core/types';
import { parseApplyPatchDiffs, parseFileUpdateChangeDiffs } from '../../../utils/diff';

/**
 * Extracts a normalized file path from a read/edit tool call,
 * stripping optional `:line` or `:line-end` suffixes so repeated
 * operations on the same file deduplicate cleanly.
 */
export function extractActivityFilePath(toolCall: ToolCallInfo | undefined): string | undefined {
  if (!toolCall) return undefined;
  const presentationName = toolCall.presentation?.name;
  const raw = presentationName === TOOL_READ || (presentationName !== undefined && isWriteEditTool(presentationName))
    ? toolCall.presentation?.summary
    : (toolCall.input?.file_path ?? toolCall.input?.notebook_path);
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed.replace(/:\d+(?:-\d+)?$/, '') : undefined;
}

/**
 * Extracts all normalized file paths touched by a read/edit tool call.
 * For multi-file `apply_patch` calls, expands every file in `changes` / `patch`
 * instead of returning the collapsed presentation summary (`file.md +1`).
 */
export function extractActivityFilePaths(toolCall: ToolCallInfo | undefined): string[] {
  if (!toolCall) return [];
  if (toolCall.name === TOOL_APPLY_PATCH) {
    const fromChanges = parseFileUpdateChangeDiffs(toolCall.input?.changes);
    const diffs = fromChanges.length > 0
      ? fromChanges
      : typeof toolCall.input?.patch === 'string'
        ? parseApplyPatchDiffs(toolCall.input.patch)
        : [];
    if (diffs.length > 0) {
      const seen = new Set<string>();
      const paths: string[] = [];
      for (const diff of diffs) {
        const candidate = (diff.movedTo ?? diff.filePath).trim();
        if (candidate && !seen.has(candidate)) {
          seen.add(candidate);
          paths.push(candidate);
        }
      }
      if (paths.length > 0) return paths;
    }
  }
  const single = extractActivityFilePath(toolCall);
  return single ? [single] : [];
}

export function getFileBasename(filePath: string): string {
  const parts = filePath.split(/[/\\]/);
  return parts[parts.length - 1] || filePath;
}

export function classifyFileActivity(toolCall: ToolCallInfo): 'edited' | 'read' | null {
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

// Build once per list. Include the full parent if the closest directory is also ambiguous.
export function getFileParentLabels(paths: readonly string[]): Map<string, string> {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const name = getFileBasename(path);
    const group = groups.get(name);
    if (group) group.push(path);
    else groups.set(name, [path]);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const parents = group.map(path => {
      const normalized = path.replaceAll('\\', '/');
      const index = normalized.lastIndexOf('/');
      const full = index < 0 ? '.' : normalized.slice(0, index) || '/';
      return { path, full, short: getFileBasename(full) };
    });
    const counts = new Map<string, number>();
    for (const { short } of parents) counts.set(short, (counts.get(short) ?? 0) + 1);
    for (const { path, full, short } of parents) labels.set(path, counts.get(short) === 1 ? short : full);
  }
  return labels;
}
