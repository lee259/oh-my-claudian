/** @jest-environment jsdom */
import type { MarkdownView } from 'obsidian';

import { captureNoteSelection, selectionLabel } from '@/features/chat/controllers/NoteSelection';

it('quotes the exact editor text with a literal hash path and excludes a trailing empty line', () => {
  const view = {
    file: { path: '资料/Plan#2026.md' }, getMode: () => 'source',
    editor: { getSelection: () => '  alpha\nbeta\n', getCursor: () => ({ line: 6, ch: 3 }) },
  } as unknown as MarkdownView;
  expect(captureNoteSelection(view)).toBe('资料/Plan#2026.md · L7–8\n  alpha\nbeta\n');
  expect(selectionLabel('A.md', 'single\r\n', 1)).toBe('A.md · L1');
});

it('only quotes a reading view selection contained in the note without inventing a line number', () => {
  const containerEl = document.body.createDiv();
  const node = containerEl.createSpan({ text: 'Original text' }).firstChild!;
  const selection = document.getSelection()!;
  selection.setBaseAndExtent(node, 1, node, 6);
  const view = { file: { path: 'Read.md' }, containerEl, getMode: () => 'preview' } as unknown as MarkdownView;
  expect(captureNoteSelection(view)).toBe('Read.md\nrigin');
  const outside = document.body.createSpan({ text: 'Outside' }).firstChild!;
  selection.setBaseAndExtent(node, 0, outside, 3);
  expect(captureNoteSelection(view)).toBeNull();
  selection.removeAllRanges();
  document.body.replaceChildren();
});
