import { cancelScheduledAnimationFrame, scheduleAnimationFrame } from '@/utils/animationFrame';

/** Defer until layout in the prompt's own window, including Obsidian pop-outs. */
export function scheduleInlinePromptFocus(root: HTMLElement): () => void {
  let cancelled = false;
  const frame = scheduleAnimationFrame(() => {
    if (cancelled || !root.isConnected || root.hidden || root.closest('[hidden], [inert]')) return;
    if (root.contains(root.ownerDocument.activeElement)) return;
    root.focus({ preventScroll: true });
    root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, root.ownerDocument.defaultView);
  return () => {
    cancelled = true;
    cancelScheduledAnimationFrame(frame);
  };
}
