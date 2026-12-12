import { MarkdownPreviewRenderer } from 'obsidian';

const FORMULA = '.math[data-claudian-tex]';

// MathJax may replace the source synchronously before MarkdownRenderer returns.
export function renderWithMathSource<T>(render: () => T): T {
  if (!MarkdownPreviewRenderer?.registerPostProcessor) return render();
  const capture = (root: HTMLElement): void => {
    for (const el of root.querySelectorAll<HTMLElement>('.math:not(.is-loaded)')) {
      const fence = el.classList.contains('math-block') ? '$$' : '$';
      el.dataset.claudianTex = fence + el.textContent + fence;
    }
  };
  MarkdownPreviewRenderer.registerPostProcessor(capture, -1);
  try {
    return render();
  } finally {
    MarkdownPreviewRenderer.unregisterPostProcessor(capture);
  }
}

export function selectedMathText(range: Range): string | null {
  const node = range.commonAncestorContainer;
  const root = node.nodeType === 1 ? node as Element : node.parentElement;
  if (!root) return null;
  const enclosing = root.closest<HTMLElement>(FORMULA);
  if (enclosing) return enclosing.dataset.claudianTex!;
  if (!Array.from(root.querySelectorAll(FORMULA)).some(el => range.intersectsNode(el))) return null;

  // Keep the clone detached so copying cannot reload embeds.
  const fragment = range.cloneContents();
  for (const el of fragment.querySelectorAll<HTMLElement>(FORMULA)) {
    el.replaceWith(el.dataset.claudianTex!);
  }
  fragment.querySelectorAll('button, .claudian-code-header, [hidden]').forEach(el => el.remove());
  fragment.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
  fragment.querySelectorAll('p, li, pre, tr, h1, h2, h3, h4, h5, h6').forEach(el => {
    if (el.nextSibling) el.after(el.matches('p') ? '\n\n' : '\n');
  });
  return fragment.textContent;
}
