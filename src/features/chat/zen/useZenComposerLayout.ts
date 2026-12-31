import { useLayoutEffect, useState } from 'preact/hooks';

import type { ZenComposer } from './ZenModeController';

/** CodeMirror replaces paths with labels. Measure the rendered line without editing the document. */
function needsOwnRow(editor: HTMLElement, available: number): boolean {
  const lines = editor.querySelectorAll<HTMLElement>('.cm-content > .cm-line');
  if (lines.length > 1) return true;
  const line = lines[0] ?? editor;
  if (line.querySelector('.cm-placeholder') || !line.textContent) return false;
  if (!lines.length && line.textContent.includes('\n')) return true;
  const range = line.ownerDocument.createRange();
  range.selectNodeContents(line);
  const rect = range.getBoundingClientRect();
  const lineHeight = parseFloat(line.ownerDocument.defaultView!.getComputedStyle(line).lineHeight);
  return rect.width > available || rect.height > lineHeight * 1.5;
}

export function shouldStackComposer({ editor, wrapper, toolbar }: ZenComposer): boolean {
  // Reserve the history and actions buttons plus the editor's horizontal padding.
  // Attached context chips sit in their own top row without forcing the editor and toolbar to split.
  const available = wrapper.clientWidth - toolbar.offsetWidth - 76;
  return available < 88 || needsOwnRow(editor, available);
}

export function useZenComposerLayout(surface: HTMLElement, composer: ZenComposer | undefined, toolsOpen: boolean) {
  const [layout, setLayout] = useState({ stacked: false, bottom: 46 });
  const { editor, wrapper, toolbar, attached } = composer ?? {};
  useLayoutEffect(() => {
    const win = surface.ownerDocument.defaultView;
    const root = surface.closest<HTMLElement>('.claudian-zen');
    if (!root || !win || !editor || !wrapper || !toolbar) return;
    let frame: number | undefined;
    const measure = () => {
      frame = undefined;
      if (!wrapper.clientWidth) return;
      const resting = root.classList.contains('is-resting');
      const stacked = !resting && (toolsOpen || shouldStackComposer({ editor, wrapper, toolbar, attached: !!attached }));
      const anchor = !toolsOpen && stacked ? toolbar : editor;
      // Anchor from root bottom so expanding panels above the composer never shift the buttons.
      const bottom = Math.round(root.getBoundingClientRect().bottom - anchor.getBoundingClientRect().top);
      setLayout(old => old.stacked === stacked && old.bottom === bottom ? old : { stacked, bottom });
    };
    const schedule = () => {
      if (frame === undefined) frame = win.requestAnimationFrame(measure);
    };
    const observer = win.ResizeObserver && new win.ResizeObserver(measure);
    for (const element of [root, toolbar, editor, wrapper]) observer?.observe(element);
    editor.addEventListener('input', schedule);
    // Programmatic draft restoration can replace a line without dispatching input.
    const changes = new win.MutationObserver(schedule);
    changes.observe(editor, { childList: true, characterData: true, subtree: true });
    measure();
    return () => {
      changes.disconnect();
      observer?.disconnect();
      editor.removeEventListener('input', schedule);
      if (frame !== undefined) win.cancelAnimationFrame(frame);
    };
  }, [surface, editor, wrapper, toolbar, attached, toolsOpen]);
  return layout;
}
