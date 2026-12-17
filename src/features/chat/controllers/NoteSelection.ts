import type { MarkdownView } from 'obsidian';

/** A selection ending at column zero excludes that final line but keeps its literal newline. */
export function selectionLineCount(text: string): number {
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

export function selectionLabel(path: string, text: string, start?: number): string {
  if (start === undefined) return path;
  const end = start + selectionLineCount(text) - 1;
  return `${path} · L${start}${end === start ? '' : `–${end}`}`;
}

/** Capture before activating chat, which can collapse the selection or change the focused leaf. */
export function captureNoteSelection(view: MarkdownView): string | null {
  const path = view.file?.path;
  if (!path) return null;
  if (view.getMode() === 'preview') {
    const root = view.containerEl;
    const selection = root.ownerDocument.getSelection();
    if (!selection || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;
    const text = selection.toString();
    return text.trim() ? `${path}\n${text}` : null;
  }
  const text = view.editor.getSelection();
  if (!text.trim()) return null;
  return `${selectionLabel(path, text, view.editor.getCursor('from').line + 1)}\n${text}`;
}
