/** @jest-environment jsdom */

import { NavigationSidebar } from '@/features/chat/ui/NavigationSidebar';

describe('NavigationSidebar', () => {
  let parentEl: HTMLElement;
  let messagesEl: HTMLElement;
  let sidebar: NavigationSidebar | null;

  beforeEach(() => {
    parentEl = document.body.createDiv();
    messagesEl = parentEl.createDiv();
    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: 400 });
    messagesEl.scrollTop = 0;
    messagesEl.scrollTo = jest.fn() as never;
    sidebar = null;
  });

  afterEach(() => {
    sidebar?.destroy();
    document.body.replaceChildren();
  });

  it('hides the jump pill when at the bottom and shows it when scrolled up beyond the threshold', async () => {
    messagesEl.scrollTop = 580; // 20px from bottom (<= 48px)
    sidebar = new NavigationSidebar(parentEl, messagesEl);
    const nav = parentEl.querySelector('.claudian-nav-sidebar')!;
    expect(nav.classList.contains('visible')).toBe(false);

    messagesEl.scrollTop = 500; // 100px from bottom (> 48px)
    sidebar.updateVisibility();
    await new Promise<void>(resolve => { window.requestAnimationFrame(() => resolve()); });
    expect(nav.classList.contains('visible')).toBe(true);
  });

  it('emits bottom scroll intent and scrolls to bottom when clicked', () => {
    const onIntent = jest.fn();
    sidebar = new NavigationSidebar(parentEl, messagesEl, onIntent);

    parentEl.querySelector<HTMLButtonElement>('.claudian-nav-btn-bottom')!.click();
    expect(onIntent).toHaveBeenCalledWith('bottom');
    expect(messagesEl.scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'smooth' });
  });

  it('jumps to a target message and emits away scroll intent', () => {
    const onIntent = jest.fn();
    sidebar = new NavigationSidebar(parentEl, messagesEl, onIntent);
    const msg = messagesEl.createDiv({ cls: 'claudian-message-assistant', text: 'Target' });
    msg.getBoundingClientRect = () => ({ top: 260 } as DOMRect);
    messagesEl.getBoundingClientRect = () => ({ top: 100 } as DOMRect);

    sidebar.jumpToMessage(msg);
    expect(onIntent).toHaveBeenCalledWith('away');
    expect(messagesEl.scrollTo).toHaveBeenCalledWith({ top: 150, behavior: 'smooth' });
    expect(document.activeElement).toBe(msg);
  });

  it('updates live status transitions cleanly across idle, working, and attention', () => {
    sidebar = new NavigationSidebar(parentEl, messagesEl);
    const nav = parentEl.querySelector('.claudian-nav-sidebar')!;
    const btn = parentEl.querySelector<HTMLButtonElement>('.claudian-nav-btn-bottom')!;

    sidebar.setLiveStatus({ working: true, requiresAction: false });
    expect(nav.getAttribute('data-live-status')).toBe('working');
    expect(btn.getAttribute('aria-label')).toContain('Working…');

    sidebar.setLiveStatus({ working: false, requiresAction: true });
    expect(nav.getAttribute('data-live-status')).toBe('attention');
    expect(btn.getAttribute('aria-label')).toContain('Needs your input');

    sidebar.setLiveStatus({ working: false, requiresAction: false });
    expect(nav.getAttribute('data-live-status')).toBe('idle');
    expect(btn.getAttribute('aria-label')).toBe('Scroll to bottom');
  });

  it('ticks live elapsed time on the floating pill while scrolled up and stops when idle', () => {
    jest.useFakeTimers();
    const nowSpy = jest.spyOn(performance, 'now');
    try {
      nowSpy.mockReturnValue(1_000);
      sidebar = new NavigationSidebar(parentEl, messagesEl);
      const label = parentEl.querySelector<HTMLElement>('.claudian-nav-jump-label')!;

      sidebar.setLiveStatus({ working: true, requiresAction: false, startedAt: 1_000 });
      expect(label.textContent).toBe('Working…');

      nowSpy.mockReturnValue(6_000);
      jest.advanceTimersByTime(1_000);
      expect(label.textContent).toBe('Working… · 5s');

      sidebar.setLiveStatus({ working: false, requiresAction: false, startedAt: null });
      expect(label.textContent).toBe('');
    } finally {
      nowSpy.mockRestore();
      jest.useRealTimers();
    }
  });

  it('removes its DOM container on destroy', () => {
    sidebar = new NavigationSidebar(parentEl, messagesEl);
    expect(parentEl.querySelector('.claudian-nav-sidebar')).not.toBeNull();
    sidebar.destroy();
    sidebar = null;
    expect(parentEl.querySelector('.claudian-nav-sidebar')).toBeNull();
  });
});
