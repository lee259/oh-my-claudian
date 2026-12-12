/** @jest-environment jsdom */

import { TabBar } from '@/features/chat/tabs/TabBar';
import type { TabBarItem } from '@/features/chat/tabs/types';

it('routes local drags and keyboard menus by tab ID without closing or switching', () => {
  const host = document.body.createDiv();
  host.empty = () => host.replaceChildren();
  const callbacks = {
    onMove: jest.fn(), onMenu: jest.fn(), onTabClick: jest.fn(), onTabClose: jest.fn(), onNewTab: jest.fn(),
  };
  const bar = new TabBar(host, callbacks);
  const items: TabBarItem[] = ['first', 'second'].map((id, i) => ({
    id, index: i + 1, title: id, hasLabel: i === 0, isActive: i === 1, isWorking: false,
    needsAttention: false, canClose: true, providerId: 'claude',
  }));
  try {
    bar.update(items);
    const [first, second] = host.querySelectorAll<HTMLElement>('[role="button"]');
    expect(first.textContent).toBe('first');
    expect(second.textContent).toBe('2');
    second.dispatchEvent(new Event('drop'));
    expect(callbacks.onMove).not.toHaveBeenCalled();
    first.dispatchEvent(new Event('dragstart'));
    second.dispatchEvent(new Event('dragover'));
    second.dispatchEvent(new Event('drop'));
    expect(callbacks.onMove).toHaveBeenCalledWith('first', 'second');
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true }));
    expect(callbacks.onMenu).toHaveBeenCalledWith(items[0], expect.any(MouseEvent));
    expect(callbacks.onTabClose).not.toHaveBeenCalled();
    expect(callbacks.onTabClick).not.toHaveBeenCalled();
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(callbacks.onTabClick).toHaveBeenCalledWith('first');
  } finally {
    bar.destroy();
    host.remove();
  }
});
