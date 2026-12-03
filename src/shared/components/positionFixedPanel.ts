const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;
const MIN_WIDTH = 280;
const MAX_HEIGHT = 300;

export function positionFixedPanel(anchor: HTMLElement, panel: HTMLElement, scroll: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const viewport = anchor.ownerDocument?.defaultView ?? window;
  const width = Math.min(Math.max(rect.width, MIN_WIDTH), Math.max(0, viewport.innerWidth - 2 * VIEWPORT_MARGIN));
  const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, viewport.innerWidth - width - VIEWPORT_MARGIN));
  panel.setCssProps({
    '--claudian-fixed-dropdown-left': `${left}px`,
    '--claudian-fixed-dropdown-width': `${width}px`,
  });

  const overflow = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
  const naturalHeight = Math.min(MAX_HEIGHT, panel.offsetHeight + overflow);
  const above = Math.max(0, rect.top - ANCHOR_GAP - VIEWPORT_MARGIN);
  const below = Math.max(0, viewport.innerHeight - rect.bottom - ANCHOR_GAP - VIEWPORT_MARGIN);
  const openAbove = naturalHeight <= above || above >= below;
  panel.setCssProps({
    '--claudian-fixed-dropdown-top': openAbove ? 'auto' : `${rect.bottom + ANCHOR_GAP}px`,
    '--claudian-fixed-dropdown-bottom': openAbove ? `${viewport.innerHeight - rect.top + ANCHOR_GAP}px` : 'auto',
    '--claudian-fixed-dropdown-max-height': `${Math.min(MAX_HEIGHT, openAbove ? above : below)}px`,
  });
}
