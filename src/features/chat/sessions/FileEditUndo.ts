import {
  type FileEditEvidence, type FileEditSnapshot, type FileEditVault, MAX_EDIT_BYTES,
} from '@/core/obsidian/FileEditVault';
import { isEditTool, TOOL_APPLY_PATCH, TOOL_EDIT } from '@/core/tools/toolNames';
import type { ToolCallInfo } from '@/core/types';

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

/** Owned by one runtime. No snapshot or write authority is stored in transcript data. */
export class FileEditUndo {
  private readonly files = new Map<string, PendingEdit | VerifiedEdit>();
  private readonly applying = new Set<string>();

  private restored = new WeakSet<ToolCallInfo>();

  clear(): void {
    this.files.clear();
    this.restored = new WeakSet();
  }

  reverted(tool: ToolCallInfo): boolean { return this.restored.has(tool); }

  begin(vault: FileEditVault, tool: ToolCallInfo): void {
    const name = tool.presentation?.name ?? tool.name;
    if (name === TOOL_APPLY_PATCH || tool.name === TOOL_APPLY_PATCH) {
      this.clear();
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
    if (tool.name !== TOOL_EDIT || tool.status !== 'running' || this.applying.has(path)
        || (previous && 'before' in previous)) return;
    if (this.files.size >= 16) this.files.delete(this.files.keys().next().value!);
    this.files.set(path, { tool, previous, before: vault.read(path).catch(() => null) });
  }

  async finish(vault: FileEditVault, tool: ToolCallInfo, evidence?: FileEditEvidence | null): Promise<void> {
    const raw = tool.input.file_path;
    if (typeof raw !== 'string') return;
    const path = vault.resolve(raw);
    if (!path) return;
    const pending = this.files.get(path);
    if (!pending || pending.tool !== tool || !('before' in pending)) return;
    try {
      if (tool.status !== 'completed' || tool.name !== TOOL_EDIT || evidence === null
          || (evidence && vault.resolve(evidence.path) !== path)) return;
      const observed = await pending.before;
      if (!observed) return;
      const after = await vault.read(path);
      if (pending !== this.files.get(path)) return;
      const before = evidence?.original ?? observed.text;
      if (observed.text !== before && observed.text !== after.text) return;
      if (!matchesEdit(before, after.text, tool.input)) return;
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
        this.restored.add(entry.tool);
        this.files.delete(path);
      }
    } finally {
      this.applying.delete(path);
    }
  }
}
