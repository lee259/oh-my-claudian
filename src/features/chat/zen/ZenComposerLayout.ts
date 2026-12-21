/** Measure the retained editor, including CodeMirror's rendered mention labels, without editing its document. */
export class ZenComposerLayout {
  private readonly observer?: ResizeObserver;
  private frame?: number;
  private toolbar?: HTMLElement;
  private readonly win: Window;

  constructor(private readonly root: HTMLElement) {
    const win = root.ownerDocument.defaultView!;
    this.win = win;
    if (win.ResizeObserver) {
      this.observer = new win.ResizeObserver(this.schedule);
      this.observer.observe(root);
    }
    root.addEventListener('input', this.schedule, true);
  }

  schedule = (): void => {
    if (this.frame !== undefined) return;
    this.frame = this.win.requestAnimationFrame(() => {
      this.frame = undefined;
      this.refresh();
    });
  };

  refresh(): void {
    if (this.root.classList.contains('is-minimized')) return;
    const wrapper = this.root.querySelector<HTMLElement>('.claudian-active-input-slot .claudian-input-wrapper');
    const editor = wrapper?.querySelector<HTMLElement>('.claudian-composer-editor');
    const toolbar = wrapper?.querySelector<HTMLElement>('.claudian-input-toolbar');
    if (!wrapper || !editor || !toolbar || !wrapper.clientWidth) return;
    if (this.toolbar !== toolbar) {
      if (this.toolbar) this.observer?.unobserve(this.toolbar);
      this.toolbar = toolbar;
      this.observer?.observe(toolbar);
    }

    const attached = wrapper.querySelector('.claudian-context-chip:not([data-context-slot="current-note"])');
    const style = this.win.getComputedStyle(this.root);
    const lead = parseFloat(style.getPropertyValue('--zen-lead')) || 36;
    const available = wrapper.clientWidth - toolbar.offsetWidth - lead - 22;
    const stack = !!attached || available < 130 || this.needsOwnRow(editor, available);
    this.root.classList.toggle('is-stacked', stack);
    const top = editor.getBoundingClientRect().top - this.root.getBoundingClientRect().top;
    this.root.style.setProperty('--zen-input-top', Math.round(top) + 'px');
  }

  private needsOwnRow(editor: HTMLElement, available: number): boolean {
    const lines = editor.querySelectorAll<HTMLElement>('.cm-content > .cm-line');
    if (lines.length > 1) return true;
    const line = lines[0] ?? editor;
    if (line.querySelector('.cm-placeholder') || !line.textContent) return false;
    if (!lines.length && line.textContent.includes('\n')) return true;
    const range = line.ownerDocument.createRange();
    range.selectNodeContents(line);
    const rect = range.getBoundingClientRect();
    const lineHeight = parseFloat(this.win.getComputedStyle(line).lineHeight);
    return rect.width > available || rect.height > lineHeight * 1.5;
  }

  destroy(): void {
    this.root.removeEventListener('input', this.schedule, true);
    this.observer?.disconnect();
    if (this.frame !== undefined) this.win.cancelAnimationFrame(this.frame);
  }
}
