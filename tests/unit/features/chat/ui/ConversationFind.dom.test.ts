/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { fireEvent, within } from '@testing-library/dom';

import { ConversationFind } from '@/features/chat/ui/ConversationFind';

describe('ConversationFind', () => {
  let root: HTMLElement;
  let messages: HTMLElement;
  let find: ConversationFind;
  const reveal = jest.fn();
  const pause = jest.fn();
  const highlights = new Map<string, Set<Range>>();

  function add(text: string) {
    const message = messages.createDiv({ cls: 'claudian-message claudian-message-assistant' });
    const block = message.createDiv({ cls: 'claudian-message-content' }).createDiv({ cls: 'claudian-text-block' });
    block.createEl('p', { text });
    return block;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(window, 'Highlight', { configurable: true, value: Set });
    Object.defineProperty(window, 'CSS', { configurable: true, value: { highlights } });
    root = document.body.createDiv();
    messages = root.createDiv().createDiv();
    find = new ConversationFind(messages, reveal, pause);
  });

  afterEach(() => {
    find.close();
    root.remove();
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('searches rendered prose and code literally across formatting and wraps in both directions', () => {
    const block = add('项目');
    block.firstElementChild!.createEl('strong', { text: 'Atlas.' });
    block.createEl('pre').createEl('code', { text: '项目ATLAS. 项目AtlasX' });
    block.createEl('button', { text: '项目Atlas.' });
    messages.createDiv({ cls: 'claudian-thinking' }).createDiv({ cls: 'claudian-text-block', text: '项目Atlas.' });
    reveal.mockImplementationOnce(() => add('项目atlas.'));
    find.open();
    expect(reveal).not.toHaveBeenCalled();
    const input = within(root).getByRole('searchbox');
    fireEvent.input(input, { target: { value: '项目atlas.' } });
    jest.advanceTimersByTime(200);
    expect(root.textContent).toContain('1 / 3');
    expect(pause).toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(root.textContent).toContain('3 / 3');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(root.textContent).toContain('1 / 3');
    expect(reveal).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(root.querySelector('input')).toBeNull();
    expect(highlights.size).toBe(0);
  });

  it('tracks streamed matches, ignores composing keys and returns focus on dismissal', async () => {
    const previous = root.createEl('button');
    previous.focus();
    const block = add('初稿');
    find.open();
    const input = within(root).getByRole('searchbox');
    fireEvent.input(input, { target: { value: '复盘' } });
    jest.advanceTimersByTime(200);
    expect(root.textContent).toContain('0 / 0');
    block.firstElementChild!.textContent = '复盘和复盘';
    await Promise.resolve();
    jest.advanceTimersByTime(200);
    expect(root.textContent).toContain('1 / 2');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(root.textContent).toContain('1 / 2');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(document.activeElement).toBe(previous);
  });
});
