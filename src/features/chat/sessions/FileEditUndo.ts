import {
  type FileEditEvidence, type FileEditSnapshot, type FileEditVault, MAX_EDIT_BYTES,
} from '@/core/obsidian/FileEditVault';
import { isEditTool, TOOL_APPLY_PATCH, TOOL_EDIT, TOOL_WRITE } from '@/core/tools/toolNames';
import type { ToolCallInfo } from '@/core/types';
import { type ApplyPatchFileDiff, parseApplyPatchDiffs, parseFileUpdateChangeDiffs } from '@/utils/diff';

export interface FileUndoReceipt {
  readonly path: string;
  readonly count: number;
}

interface VerifiedEdit {
  readonly receipt: FileUndoReceipt;
  readonly original: string;
  readonly after: FileEditSnapshot;
  readonly tool: ToolCallInfo;
}

interface PendingEdit {
  readonly tool: ToolCallInfo;
  readonly before: Promise<FileEditSnapshot | null>;
  readonly previous?: VerifiedEdit;
}

const MAX_TRACKED_FILES = 64;

// Match forwards, never guess the original by replacing occurrences in the edited file.
function matchesEdit(before: string, after: string, input: ToolCallInfo['input']): boolean {
  const { old_string: oldText, new_string: newText, replace_all: all } = input;
  if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string'
    || (all !== undefined && typeof all !== 'boolean') || before === after
    || before.includes('\0') || Buffer.byteLength(before) > MAX_EDIT_BYTES) return false;
  const first = before.indexOf(oldText);
  if (first === -1) return false;
  if (!all && before.indexOf(oldText, first + 1) !== -1) return false;
  // Compare one span at a time. A large replacement must not allocate an expanded file.
  let start = 0;
  let offset = 0;
  let index = first;
  do {
    if (!after.startsWith(before.slice(start, index), offset)) return false;
    offset += index - start;
    if (!after.startsWith(newText, offset)) return false;
    offset += newText.length;
    start = index + oldText.length;
    index = all ? before.indexOf(oldText, start) : -1;
  } while (index >= 0);
  return before.slice(start) === after.slice(offset);
}

function matchesWrite(before: string, after: string, input: ToolCallInfo['input']): boolean {
  const { content } = input;
  return typeof content === 'string' && before !== after && after === content
    && !before.includes('\0') && Buffer.byteLength(before) <= MAX_EDIT_BYTES;
}

/** Owned by one runtime. No snapshot or write authority is stored in transcript data. */
export class FileEditUndo {
  private readonly files = new Map<string, PendingEdit | VerifiedEdit>();
  private readonly applying = new Set<string>();

  private restored = new WeakMap<ToolCallInfo, Set<string>>();

  clear(): void {
    this.files.clear();
    this.restored = new WeakMap();
  }

  reverted(tool: ToolCallInfo, path?: string): boolean {
    const paths = this.restored.get(tool);
    if (!paths) return false;
    return path === undefined ? paths.size > 0 : paths.has(path);
  }

  begin(vault: FileEditVault, tool: ToolCallInfo): void {
    const name = tool.presentation?.name ?? tool.name;
    if (name === TOOL_APPLY_PATCH || tool.name === TOOL_APPLY_PATCH) {
      this.beginApplyPatch(vault, tool);
      return;
    }
    if (!isEditTool(name) && !isEditTool(tool.name)) return;
    const raw = tool.input.file_path ?? tool.input.notebook_path;
    if (typeof raw !== 'string') return;
    const path = vault.resolve(raw);
    if (!path) return;
    const previous = this.files.get(path);
    if (previous?.tool === tool) return;
    this.files.delete(path);
    if ((tool.name !== TOOL_EDIT && tool.name !== TOOL_WRITE) || tool.status !== 'running'
        || this.applying.has(path) || (previous && 'before' in previous)) return;
    if (this.files.size >= MAX_TRACKED_FILES) this.files.delete(this.files.keys().next().value!);
    this.files.set(path, { tool, previous, before: vault.read(path).catch(() => null) });
  }

  async finish(vault: FileEditVault, tool: ToolCallInfo, evidence?: FileEditEvidence | null): Promise<void> {
    if (tool.name === TOOL_APPLY_PATCH) {
      await this.finishApplyPatch(vault, tool);
      return;
    }
    const raw = tool.input.file_path;
    if (typeof raw !== 'string') return;
    const path = vault.resolve(raw);
    if (!path) return;
    const pending = this.files.get(path);
    if (!pending || pending.tool !== tool || !('before' in pending)) return;
    try {
      const supported = tool.name === TOOL_EDIT || tool.name === TOOL_WRITE;
      if (tool.status !== 'completed' || !supported || evidence === null
          || (evidence && vault.resolve(evidence.path) !== path)) return;
      const observed = await pending.before;
      if (!observed) return;
      const after = await vault.read(path);
      if (pending !== this.files.get(path)) return;
      const before = tool.name === TOOL_EDIT ? (evidence?.original ?? observed.text) : observed.text;
      if (observed.text !== before && observed.text !== after.text) return;
      const matched = tool.name === TOOL_EDIT
        ? matchesEdit(before, after.text, tool.input)
        : matchesWrite(before, after.text, tool.input);
      if (!matched) return;
      const previous = pending.previous;
      if (previous && previous.after.text !== before) return;
      const original = previous?.original ?? before;
      if (original === after.text) return;
      this.files.set(path, {
        receipt: { path, count: (previous?.receipt.count ?? 0) + 1 }, original, after, tool,
      });
    } catch {
      // A missing, moved or inaccessible file only disables undo. The tool already ran.
    } finally {
      if (this.files.get(path) === pending) this.files.delete(path);
    }
  }

  private beginApplyPatch(vault: FileEditVault, tool: ToolCallInfo): void {
    const targets = extractApplyPatchTargets(tool);
    if (targets.length === 0) return;

    for (const target of targets) {
      const path = vault.resolve(target.filePath);
      const movedPath = target.movedTo ? vault.resolve(target.movedTo) : null;
      if (movedPath) this.files.delete(movedPath);
      if (!path) continue;

      if (target.operation !== 'update' || target.movedTo) {
        this.files.delete(path);
        continue;
      }

      const previous = this.files.get(path);
      if (previous?.tool === tool) continue;
      this.files.delete(path);
      if (tool.status !== 'running' || this.applying.has(path)
          || (previous && 'before' in previous)) continue;
      if (this.files.size >= MAX_TRACKED_FILES) this.files.delete(this.files.keys().next().value!);
      this.files.set(path, { tool, previous, before: vault.read(path).catch(() => null) });
    }
  }

  private async finishApplyPatch(vault: FileEditVault, tool: ToolCallInfo): Promise<void> {
    const targets = extractApplyPatchTargets(tool);
    if (targets.length === 0) {
      this.clear();
      return;
    }

    for (const target of targets) {
      const path = vault.resolve(target.filePath);
      const movedPath = target.movedTo ? vault.resolve(target.movedTo) : null;
      if (movedPath) this.files.delete(movedPath);
      if (!path) continue;

      if (target.operation !== 'update' || target.movedTo) {
        this.files.delete(path);
        continue;
      }

      const currentEntry = this.files.get(path);
      const pending = currentEntry && 'before' in currentEntry && currentEntry.tool === tool
        ? currentEntry
        : undefined;
      // Do not disturb a different tool's in-flight snapshot or an active restore.
      if (this.applying.has(path) || (currentEntry && 'before' in currentEntry && !pending)) {
        continue;
      }
      const previousVerified = pending
        ? pending.previous
        : currentEntry && 'receipt' in currentEntry
          ? currentEntry
          : undefined;
      try {
        if (tool.status !== 'completed') continue;
        const observed = pending ? await pending.before : null;
        const after = await vault.read(path);
        if (this.files.get(path) !== currentEntry) continue;
        const before = observed && observed.text !== after.text
          ? observed.text
          : reconstructBeforeFromPatchDiff(after.text, target);
        if (!before || before === after.text) continue;
        if (previousVerified && previousVerified.after.text !== before) continue;
        const original = previousVerified?.original ?? before;
        if (original === after.text) continue;
        if (!pending && this.files.size >= 16) this.files.delete(this.files.keys().next().value!);
        this.files.set(path, {
          receipt: { path, count: (previousVerified?.receipt.count ?? 0) + 1 }, original, after, tool,
        });
      } catch {
        // A missing, moved or inaccessible file only disables undo. The tool already ran.
      } finally {
        if (pending && this.files.get(path) === pending) this.files.delete(path);
      }
    }
  }

  lookup(path: string, tool: ToolCallInfo): FileUndoReceipt | null {
    const entry = this.files.get(path);
    return entry && 'receipt' in entry && entry.tool === tool && tool.status === 'completed'
      ? entry.receipt : null;
  }

  async restore(vault: FileEditVault, receipt: FileUndoReceipt, valid: () => boolean): Promise<void> {
    const { path } = receipt;
    const entry = this.files.get(path);
    const current = () => this.files.get(path) === entry && valid();
    if (!entry || !('receipt' in entry) || entry.receipt !== receipt || !current() || this.applying.has(path)) {
      throw new Error('File edit is no longer current');
    }
    this.applying.add(path);
    try {
      await vault.restore(path, entry.after, entry.original, current);
      if (this.files.get(path) === entry) {
        const revertedPaths = this.restored.get(entry.tool) ?? new Set<string>();
        revertedPaths.add(path);
        this.restored.set(entry.tool, revertedPaths);
        this.files.delete(path);
      }
    } finally {
      this.applying.delete(path);
    }
  }
}

function extractApplyPatchTargets(tool: ToolCallInfo): ApplyPatchFileDiff[] {
  const fromChanges = parseFileUpdateChangeDiffs(tool.input?.changes);
  if (fromChanges.length > 0) return fromChanges;
  return typeof tool.input?.patch === 'string'
    ? parseApplyPatchDiffs(tool.input.patch)
    : [];
}

interface PatchHunk {
  startNewLineNum?: number;
  afterLines: string[];
  beforeLines: string[];
}

function groupPatchHunks(diff: ApplyPatchFileDiff): PatchHunk[] {
  const hunks: PatchHunk[] = [];
  let current: PatchHunk | null = null;
  let nextNewLine: number | undefined;
  let nextOldLine: number | undefined;

  for (const line of diff.diffLines) {
    const newJumped = line.newLineNum !== undefined
      && nextNewLine !== undefined
      && line.newLineNum !== nextNewLine;
    const oldJumped = line.newLineNum === undefined
      && line.oldLineNum !== undefined
      && nextOldLine !== undefined
      && line.oldLineNum !== nextOldLine;

    if (!current || newJumped || oldJumped) {
      current = { afterLines: [], beforeLines: [] };
      hunks.push(current);
      nextNewLine = undefined;
      nextOldLine = undefined;
    }

    if (line.type !== 'delete') {
      if (current.startNewLineNum === undefined && line.newLineNum !== undefined) {
        current.startNewLineNum = line.newLineNum;
      }
      current.afterLines.push(line.text);
      if (line.newLineNum !== undefined) nextNewLine = line.newLineNum + 1;
    }
    if (line.type !== 'insert') {
      current.beforeLines.push(line.text);
      if (line.oldLineNum !== undefined) nextOldLine = line.oldLineNum + 1;
    }
  }

  return hunks.filter(hunk => hunk.afterLines.length > 0 || hunk.beforeLines.length > 0);
}

function linesMatchAt(haystack: readonly string[], start: number, needle: readonly string[]): boolean {
  if (start < 0 || start + needle.length > haystack.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    if (haystack[start + i] !== needle[i]) return false;
  }
  return true;
}

/**
 * Reconstructs exact pre-patch bytes by reverse-applying verified diff hunks against `afterText`.
 * Fails closed (returns null) if any hunk context or inserted line does not match verbatim.
 */
function reconstructBeforeFromPatchDiff(afterText: string, diff: ApplyPatchFileDiff): string | null {
  if (afterText.length > MAX_EDIT_BYTES) return null;
  if (diff.diffLines.length === 0) return null;
  if (!diff.diffLines.some(line => line.type === 'insert' || line.type === 'delete')) return null;

  const hunks = groupPatchHunks(diff);
  if (hunks.length === 0) return null;

  const eol = afterText.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = afterText.endsWith('\n');
  const body = hasTrailingNewline
    ? afterText.slice(0, afterText.endsWith('\r\n') ? -2 : -1)
    : afterText;
  const afterLines = body.length === 0 ? [] : body.split(/\r?\n/);

  const splices: Array<{ start: number; deleteCount: number; beforeLines: string[] }> = [];
  for (const hunk of hunks) {
    let matchIndex = -1;
    if (hunk.startNewLineNum !== undefined) {
      const candidate = hunk.startNewLineNum - 1;
      if (linesMatchAt(afterLines, candidate, hunk.afterLines)) {
        matchIndex = candidate;
      }
    }
    if (matchIndex === -1) {
      if (hunk.afterLines.length === 0) return null;
      for (let i = 0; i <= afterLines.length - hunk.afterLines.length; i += 1) {
        if (!linesMatchAt(afterLines, i, hunk.afterLines)) continue;
        if (matchIndex !== -1) return null; // Ambiguous match
        matchIndex = i;
      }
      if (matchIndex === -1) return null;
    }
    splices.push({
      start: matchIndex,
      deleteCount: hunk.afterLines.length,
      beforeLines: hunk.beforeLines,
    });
  }

  splices.sort((a, b) => a.start - b.start);
  for (let i = 1; i < splices.length; i += 1) {
    if (splices[i - 1].start + splices[i - 1].deleteCount > splices[i].start) return null;
  }

  const reconstructedLines = [...afterLines];
  for (let i = splices.length - 1; i >= 0; i -= 1) {
    const splice = splices[i];
    reconstructedLines.splice(splice.start, splice.deleteCount, ...splice.beforeLines);
  }

  const reconstructed = reconstructedLines.join(eol) + (hasTrailingNewline && reconstructedLines.length > 0 ? eol : '');
  if (reconstructed === afterText || reconstructed.length > MAX_EDIT_BYTES) return null;
  return reconstructed;
}
