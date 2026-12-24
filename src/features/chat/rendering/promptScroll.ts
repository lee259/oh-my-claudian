/** A live send owns a reading limit in its mounted transcript, never in provider state. */
interface PromptTarget {
  start: HTMLElement | null;
  enabled: () => boolean;
  resize?: ResizeObserver;
  stopped: boolean;
  continuous: boolean;
}

const targets = new WeakMap<HTMLElement, PromptTarget>();

// Inspecting live activity temporarily suspends automatic movement. Never change
// the user's scroll preference or an earlier manual pause.
const inspectedWork = new WeakMap<HTMLElement, HTMLElement>();

export function setWorkInspection(viewport: HTMLElement, header: HTMLElement, expanded: boolean): void {
  if (expanded) inspectedWork.set(viewport, header);
  else if (inspectedWork.get(viewport) === header) inspectedWork.delete(viewport);
}

export function clearPromptScroll(viewport: HTMLElement, removedMessage?: HTMLElement): void {
  const target = targets.get(viewport);
  if (removedMessage && target?.start !== removedMessage) return;
  inspectedWork.delete(viewport);
  if (!target) return;
  target.resize?.disconnect();
  targets.delete(viewport);
}

export function beginPromptScroll(
  viewport: HTMLElement,
  prompt: HTMLElement | null,
  enabled: () => boolean,
  continuous = false,
): void {
  clearPromptScroll(viewport);
  const target: PromptTarget = { start: prompt, enabled, continuous, stopped: false };
  targets.set(viewport, target);
  const Resize = viewport.ownerDocument?.defaultView?.ResizeObserver;
  if (Resize) {
    target.resize = new Resize(() => {
      if (targets.get(viewport) === target && enabled()) followTranscript(viewport);
    });
    target.resize.observe(viewport);
    if (prompt) target.resize.observe(prompt);
  }
}

/** A hidden answer to an agent question has no prompt bubble. Anchor its first foreground reply. */
export function observeReply(viewport: HTMLElement, reply: HTMLElement): void {
  const target = targets.get(viewport);
  if (!target || target.stopped) return;
  target.start ??= reply;
  target.resize?.observe(reply);
}

function prefersReducedMotion(viewport: HTMLElement): boolean {
  return viewport.ownerDocument?.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

function setViewportScrollTop(viewport: HTMLElement, top: number, smooth: boolean): void {
  if (
    smooth
    && typeof viewport.scrollTo === 'function'
    && !prefersReducedMotion(viewport)
    && Math.abs(viewport.scrollTop - top) > 2
  ) {
    viewport.scrollTo({ top, behavior: 'smooth' });
    return;
  }
  viewport.scrollTop = top;
}

/** Only automatic movement is bounded. Explicit history and navigation jumps remain unrestricted. */
export function followTranscript(viewport: HTMLElement, options?: { smooth?: boolean }): void {
  const smooth = options?.smooth === true;
  const header = inspectedWork.get(viewport);
  if (header) {
    if (viewport.contains(header)) return;
    inspectedWork.delete(viewport);
  }
  const target = targets.get(viewport);
  if (!target) {
    setViewportScrollTop(viewport, viewport.scrollHeight, smooth);
    return;
  }
  const start = target.start;
  if (target.stopped || !start || !target.enabled() || !viewport.clientHeight) return;
  if (!viewport.contains(start)) {
    clearPromptScroll(viewport);
    return;
  }

  if (target.continuous) {
    setViewportScrollTop(viewport, viewport.scrollHeight, smooth);
    return;
  }

  const view = viewport.ownerDocument.defaultView;
  const style = view?.getComputedStyle(viewport);
  const padding = parseFloat(style?.paddingTop || '0');
  const height = viewport.clientHeight - padding - parseFloat(style?.paddingBottom || '0');
  const rect = start.getBoundingClientRect();
  if (!rect.height || height <= 0) return;
  const origin = viewport.scrollTop - viewport.getBoundingClientRect().top - viewport.clientTop - padding;
  let limit = rect.top + origin;
  if (rect.height >= height && start.dataset.role === 'user') {
    // Keep the last few lines and leave at least half the viewport for the answer.
    const text = start.querySelector<HTMLElement>('.claudian-message-content');
    const box = text?.getBoundingClientRect();
    const textStyle = text && view?.getComputedStyle(text);
    const line = parseFloat(textStyle?.lineHeight || '') || 20;
    const end = box?.height ? box.bottom - parseFloat(textStyle?.paddingBottom || '0') : rect.bottom;
    limit = origin + Math.max(rect.bottom - height / 2, end - 3 * line);
  }
  const bottom = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  if (bottom > limit) {
    target.stopped = true;
    target.resize?.disconnect();
    target.resize = undefined;
    setViewportScrollTop(viewport, Math.max(viewport.scrollTop, limit), smooth);
  } else {
    setViewportScrollTop(viewport, bottom, smooth);
  }
}
