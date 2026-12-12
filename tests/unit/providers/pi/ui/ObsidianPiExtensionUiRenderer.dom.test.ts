/** @jest-environment jsdom */

import type { App } from 'obsidian';

import { ObsidianPiExtensionUiRenderer } from '@/providers/pi/ui/ObsidianPiExtensionUiRenderer';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  Modal: class {
    contentEl = Object.assign(document.body.createDiv(), { empty: jest.fn(), addClass: jest.fn() });
    titleEl = document.body.createDiv({ cls: 'modal-title' });
    setTitle(title: string) { this.titleEl.textContent = title; }
    open() { this.onOpen(); }
    close() { this.onClose(); this.contentEl.remove(); }
    onOpen() { /* Host lifecycle hook. */ }
    onClose() { /* Host lifecycle hook. */ }
  },
}));

describe('Pi extension dialogs', () => {
  const renderer = new ObsidianPiExtensionUiRenderer({} as App);
  afterEach(() => document.body.replaceChildren());

  it('names the dialog through the host title without a second heading', async () => {
    const signal = new AbortController();
    const response = renderer.editor({ id: 'edit', title: 'Edit draft' }, signal.signal);
    try {
      expect(document.querySelector('.modal-title')?.textContent).toBe('Edit draft');
      expect(document.querySelector('h2')).toBeNull();
    } finally {
      signal.abort();
      await response;
    }
  });

  it.each(['  draft\n  second line', ''])('prefills the editor with the native draft %j', async prefill => {
    const response = renderer.editor({ id: 'edit', prefill, value: 'fallback' }, new AbortController().signal);
    const input = document.querySelector('textarea')!;
    expect(input.value).toBe(prefill);
    document.querySelector('button')!.click();
    await expect(response).resolves.toEqual({ value: prefill });
  });

  it('keeps single-line input defaults separate from editor prefill', async () => {
    const response = renderer.input({ id: 'input', prefill: 'ignored', defaultValue: 'default' }, new AbortController().signal);
    document.querySelector('button')!.click();
    await expect(response).resolves.toEqual({ value: 'default' });
  });

  it('displays a trimmed label but returns the original option', async () => {
    const response = renderer.select({ id: 'select', options: ['  item  '] }, new AbortController().signal);
    const button = document.querySelector('button')!;
    expect(button.textContent).toBe('item');
    button.click();
    await expect(response).resolves.toEqual({ value: '  item  ' });
  });
});
