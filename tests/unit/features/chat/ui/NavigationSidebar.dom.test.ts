/** @jest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { fireEvent, within } from '@testing-library/dom';
import { axe } from 'jest-axe';
import { type App, Scope } from 'obsidian';

import { NavigationSidebar } from '@/features/chat/ui/NavigationSidebar';
import { getLocale, setLocale } from '@/i18n/i18n';

const css = readFileSync(path.resolve('src/style/components/nav-sidebar.css'), 'utf8');
const sidebars: NavigationSidebar[] = [];

afterEach(() => {
  for (const sidebar of sidebars.splice(0)) sidebar.destroy();
  document.head.replaceChildren();
  document.body.replaceChildren();
});

function mount(scrollable: boolean, withPrompts = true) {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const parentEl = document.body.createDiv();
  const messagesEl = parentEl.createDiv();
  if (withPrompts) {
    for (const title of ['First question', 'Second question']) {
      messagesEl.createDiv({
        cls: 'claudian-message claudian-message-user',
        attr: { 'data-toc-title': title },
      });
    }
  }
  Object.defineProperty(messagesEl, 'scrollHeight', {
    configurable: true,
    value: scrollable ? 2_000 : 400,
  });
  Object.defineProperty(messagesEl, 'clientHeight', { configurable: true, value: 400 });
  messagesEl.scrollTo = jest.fn() as never;

  const sidebar = new NavigationSidebar(parentEl, messagesEl);
  sidebars.push(sidebar);
  return { parentEl, messagesEl, sidebar, view: within(parentEl) };
}

it('shows the jump-to-bottom pill only when scrolled away and supports live working/attention states', async () => {
  const { parentEl, messagesEl, sidebar, view } = mount(true);
  const nav = parentEl.querySelector<HTMLElement>('.claudian-nav-sidebar')!;
  const jumpBtn = view.getByRole('button', { name: 'Scroll to bottom' });

  expect(nav.classList.contains('visible')).toBe(true);
  expect(nav.getAttribute('data-live-status')).toBe('idle');
  expect(jumpBtn.getAttribute('type')).toBe('button');
  expect(parentEl.querySelector<HTMLElement>('.claudian-nav-jump-label')?.hidden).toBe(true);

  sidebar.setLiveStatus({ working: true, requiresAction: false });
  expect(nav.getAttribute('data-live-status')).toBe('working');
  expect(parentEl.querySelector<HTMLElement>('.claudian-nav-jump-label')?.hidden).toBe(false);
  expect(parentEl.querySelector<HTMLElement>('.claudian-nav-jump-label')?.textContent).toBe('Working…');

  sidebar.setLiveStatus({ working: true, requiresAction: true });
  expect(nav.getAttribute('data-live-status')).toBe('attention');
  expect(parentEl.querySelector<HTMLElement>('.claudian-nav-jump-label')?.textContent).toBe('Needs your input');

  expect((await axe(parentEl)).violations).toEqual([]);

  fireEvent.click(jumpBtn);
  expect(messagesEl.scrollTo).toHaveBeenCalledWith({ top: 2000, behavior: 'instant' });
});

it('exposes an accessible conversation directory popover via toggleDirectory', async () => {
  const { parentEl, messagesEl, sidebar, view } = mount(true);

  sidebar.toggleDirectory();
  const entry = view.getByRole('button', { name: '2. Second question' });
  expect(entry.getAttribute('type')).toBe('button');
  expect((await axe(parentEl)).violations).toEqual([]);

  fireEvent.click(entry);
  expect(messagesEl.scrollTo).toHaveBeenCalled();
  expect(view.queryByRole('button', { name: '2. Second question' })).toBeNull();
});

it('checks visibility on message resize without reacting to nested reply mutations', async () => {
  const originalResizeObserver = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
  const observe = jest.fn();
  const unobserve = jest.fn();
  const disconnect = jest.fn();
  let notifyResize = () => {};
  Object.defineProperty(window, 'ResizeObserver', {
    configurable: true,
    value: class {
      constructor(callback: () => void) { notifyResize = callback; }
      observe = observe;
      unobserve = unobserve;
      disconnect = disconnect;
    },
  });

  try {
    const { parentEl, messagesEl, sidebar, view } = mount(false);
    const requestVisibilityUpdate = jest.spyOn(sidebar, 'updateVisibility');
    const firstPrompt = messagesEl.firstElementChild!;
    const reply = messagesEl.createDiv({ cls: 'claudian-message-assistant' });
    await Promise.resolve();

    requestVisibilityUpdate.mockClear();
    reply.createDiv({ text: 'Streaming reply' });
    await Promise.resolve();
    expect(requestVisibilityUpdate).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledWith(firstPrompt);
    expect(observe).toHaveBeenCalledWith(reply);

    Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 500 });
    notifyResize();
    await new Promise<void>(resolve => { window.requestAnimationFrame(() => resolve()); });
    expect(parentEl.querySelector('.claudian-nav-sidebar')?.classList.contains('visible')).toBe(true);

    sidebar.toggleDirectory();
    firstPrompt.setAttribute('data-toc-title', 'Updated question');
    await Promise.resolve();
    expect(view.getByRole('button', { name: '1. Updated question' })).toBeTruthy();

    reply.remove();
    await Promise.resolve();
    expect(unobserve).toHaveBeenCalledWith(reply);

    sidebars.pop()?.destroy();
    expect(disconnect).toHaveBeenCalledTimes(1);
  } finally {
    if (originalResizeObserver) Object.defineProperty(window, 'ResizeObserver', originalResizeObserver);
    else Reflect.deleteProperty(window, 'ResizeObserver');
  }
});

it('removes hidden jump button from the accessibility tree and tab order', () => {
  const { view } = mount(false);

  expect(view.queryAllByRole('button')).toEqual([]);
  expect(view.getAllByRole('button', { hidden: true })).toHaveLength(1);
});

it('uses localized labels for the jump button and empty directory', () => {
  const previousLocale = getLocale();
  setLocale('zh-CN');
  try {
    const { parentEl, sidebar, view } = mount(true, false);
    expect(view.getByRole('button', { name: '滚动到底部' })).toBeTruthy();
    sidebar.toggleDirectory();
    expect(parentEl.textContent).toContain('此对话中暂无用户提示词');
  } finally {
    setLocale(previousLocale);
  }
});

describe('Conversation directory keyboard interaction', () => {
  it('owns Escape in the host keymap and releases its scope when the directory closes', () => {
    const parent = document.body.createDiv();
    const messages = parent.createDiv();
    const pushScope = jest.fn();
    const popScope = jest.fn();
    const host = { scope: new Scope(), keymap: { pushScope, popScope } } as unknown as Pick<App, 'scope' | 'keymap'>;
    const navigation = new NavigationSidebar(parent, messages, undefined, host);
    try {
      navigation.toggleDirectory();
      expect(pushScope).toHaveBeenCalledTimes(1);
      const scope = pushScope.mock.calls[0][0];
      const registration = (scope.register as jest.Mock).mock.calls.find((args) => args[1] === 'Escape');
      const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      registration[2](event);
      expect(event.defaultPrevented).toBe(true);
      expect(parent.querySelector('.claudian-nav-toc-popover')).toBeNull();
      expect(popScope).toHaveBeenCalledWith(scope);
      navigation.destroy();
      expect(popScope).toHaveBeenCalledTimes(1);
    } finally { navigation.destroy(); parent.remove(); }
  });

  it('focuses entries, dismisses on Escape, and closes after selecting a prompt', () => {
    const parent = document.body.createDiv();
    const messages = parent.createDiv();
    messages.createDiv({ cls: 'claudian-message-user', attr: { 'data-toc-title': 'First prompt' } });
    messages.createDiv({ cls: 'claudian-message-user', attr: { 'data-toc-title': 'Second prompt' } });
    messages.scrollTo = jest.fn();
    const onIntent = jest.fn();
    const navigation = new NavigationSidebar(parent, messages, onIntent);
    try {
      navigation.toggleDirectory();
      let entries = parent.querySelectorAll<HTMLButtonElement>('.claudian-nav-toc-item');
      expect(document.activeElement).toBe(entries[0]);
      entries[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      expect(document.activeElement).toBe(entries[1]);
      entries[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(parent.querySelector('.claudian-nav-toc-popover')).toBeNull();
      navigation.toggleDirectory();
      entries = parent.querySelectorAll<HTMLButtonElement>('.claudian-nav-toc-item');
      entries[1].click();
      expect(parent.querySelector('.claudian-nav-toc-popover')).toBeNull();
      expect(onIntent).toHaveBeenLastCalledWith('away');
    } finally {
      navigation.destroy();
      parent.remove();
    }
  });
});

it('navigates a long directory in live DOM order without enumerating every row on each key', async () => {
  const { parentEl, messagesEl, sidebar } = mount(true);
  for (let i = 0; i < 498; i++) {
    messagesEl.createDiv({ cls: 'claudian-message-user', attr: { 'data-toc-title': 'Question ' + i } });
  }
  await Promise.resolve();
  sidebar.toggleDirectory();
  const popup = parentEl.querySelector<HTMLElement>('.claudian-nav-toc-popover')!;
  const rows = popup.querySelectorAll<HTMLButtonElement>('.claudian-nav-toc-item');
  expect(rows).toHaveLength(500);
  const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key });
  const scan = jest.spyOn(popup, 'querySelectorAll');
  try {
    for (let i = 0; i < 100; i++) press('ArrowDown');
    expect(document.activeElement).toBe(rows[100]);
    expect(scan).not.toHaveBeenCalled();
    press('End');
    press('ArrowDown');
    expect(document.activeElement).toBe(rows[499]);
    press('Home');
    press('ArrowUp');
    expect(document.activeElement).toBe(rows[0]);
    expect(press('Tab')).toBe(true);
    expect(fireEvent.keyDown(rows[0], { key: 'ArrowDown', isComposing: true })).toBe(true);
  } finally {
    scan.mockRestore();
  }
});

it('keeps a scrolled directory on the same prompt through title changes and inserts', async () => {
  const { parentEl, messagesEl, sidebar } = mount(true);
  for (let i = 0; i < 98; i++) {
    messagesEl.createDiv({ cls: 'claudian-message-user', attr: { 'data-toc-title': 'Question ' + i } });
  }
  await Promise.resolve();
  sidebar.toggleDirectory();
  const list = parentEl.querySelector<HTMLElement>('.claudian-nav-toc-list')!;
  const items = Array.from(list.querySelectorAll<HTMLButtonElement>('button'));
  items[65].focus();
  list.scrollTop = 1800;
  messagesEl.children[65].setAttribute('data-toc-title', 'Updated');
  await Promise.resolve();
  const updated = parentEl.querySelector<HTMLElement>('.claudian-nav-toc-list')!;
  expect(items.filter(item => updated.contains(item))).toHaveLength(100);
  expect(updated.scrollTop).toBe(1800);
  expect(document.activeElement).toBe(items[65]);
  expect(items[65].textContent).toBe('66. Updated');

  const first = messagesEl.createDiv({ cls: 'claudian-message-user', attr: { 'data-toc-title': 'Earlier' } });
  messagesEl.prepend(first);
  await Promise.resolve();
  expect(document.activeElement).toBe(items[65]);
  expect(items[65].textContent).toBe('67. Updated');
  fireEvent.keyDown(items[65], { key: 'ArrowUp' });
  expect(document.activeElement).toBe(items[64]);
  fireEvent.keyDown(items[64], { key: 'ArrowDown' });
  expect(document.activeElement).toBe(items[65]);
  messagesEl.children[66].remove();
  await Promise.resolve();
  expect(document.activeElement).toBe(items[66]);
});

it('highlights new output below the reading position until the reader reaches the bottom', async () => {
  const { parentEl, messagesEl, sidebar } = mount(false);
  const button = parentEl.querySelector('.claudian-nav-btn-bottom')!;
  const update = async () => {
    sidebar.updateVisibility();
    await new Promise<void>(resolve => { window.requestAnimationFrame(() => resolve()); });
  };
  expect(button.classList.contains('claudian-nav-new-content')).toBe(false);
  Object.defineProperty(messagesEl, 'scrollHeight', { configurable: true, value: 430 });
  await update();
  expect(button.classList.contains('claudian-nav-new-content')).toBe(true);
  expect(parentEl.querySelector('.claudian-nav-sidebar')?.classList.contains('visible')).toBe(true);
  messagesEl.scrollTop = 30;
  await update();
  expect(button.classList.contains('claudian-nav-new-content')).toBe(false);
  expect(parentEl.querySelector('.claudian-nav-sidebar')?.classList.contains('visible')).toBe(false);
});

it('renders left-aligned directory rows with count badge and highlights the active viewport prompt', async () => {
  const { parentEl, messagesEl, sidebar } = mount(true);
  const [firstEl, secondEl] = Array.from(messagesEl.querySelectorAll<HTMLElement>('.claudian-message-user'));
  messagesEl.getBoundingClientRect = () => ({ top: 100, bottom: 500, height: 400, left: 0, right: 300, width: 300, x: 0, y: 100, toJSON: () => ({}) });
  firstEl.getBoundingClientRect = () => ({ top: -120, bottom: -40, height: 80, left: 0, right: 300, width: 300, x: 0, y: -120, toJSON: () => ({}) });
  secondEl.getBoundingClientRect = () => ({ top: 110, bottom: 190, height: 80, left: 0, right: 300, width: 300, x: 0, y: 110, toJSON: () => ({}) });

  sidebar.toggleDirectory();

  expect(parentEl.querySelector('.claudian-nav-toc-count')?.textContent).toBe('2');
  const items = Array.from(parentEl.querySelectorAll<HTMLButtonElement>('.claudian-nav-toc-item'));
  expect(items).toHaveLength(2);
  expect(items[0].querySelector('.claudian-nav-toc-index')?.textContent).toBe('1. ');
  expect(items[0].querySelector('.claudian-nav-toc-text')?.textContent).toBe('First question');
  expect(items[0].classList.contains('is-active')).toBe(false);
  expect(items[1].classList.contains('is-active')).toBe(true);
  expect(items[1].getAttribute('aria-current')).toBe('location');
  expect(css).toMatch(/\.claudian-nav-toc-popover button\.claudian-nav-toc-item[\s\S]*?display:\s*flex;[\s\S]*?justify-content:\s*flex-start;/);
  expect((await axe(parentEl)).violations).toEqual([]);
});
