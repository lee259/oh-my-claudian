/** @jest-environment jsdom */
import type { App } from 'obsidian';
import { loadPdfJs } from 'obsidian';

import { PdfTextModal } from '@/features/chat/ui/PdfTextModal';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  Modal: jest.requireActual('@test/helpers/ObsidianSettingsDOM').Modal,
  loadPdfJs: jest.fn(),
}));

describe('PDF review', () => {
  const file = { name: 'Atlas.pdf', size: 12, arrayBuffer: async () => new ArrayBuffer(12) } as File;
  const insert = jest.fn(() => true);
  const destroy = jest.fn(async () => undefined);
  const getPage = jest.fn(async (page: number) => ({
    cleanup: jest.fn(),
    getTextContent: async () => ({ items: [{ str: page === 3 ? '' : 'Page ' + page }] }),
  }));
  let modal: PdfTextModal;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(loadPdfJs).mockResolvedValue({
      getDocument: () => ({ promise: Promise.resolve({ numPages: 3, getPage }), destroy }),
    });
    modal = new PdfTextModal({} as App, file, insert);
    modal.open();
  });

  afterEach(() => {
    if (modal.modalEl.isConnected) modal.close();
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('inserts only the edited range after confirmation', async () => {
    await jest.advanceTimersByTimeAsync(220);
    const range = modal.contentEl.querySelector('input')!;
    const preview = modal.contentEl.querySelector('textarea')!;
    const confirm = modal.contentEl.querySelector<HTMLButtonElement>('.mod-cta')!;
    expect(preview.value).toBe('Page 1');
    expect(modal.contentEl.textContent).toContain('6 characters');
    range.value = '3';
    range.dispatchEvent(new Event('input'));
    expect(confirm.disabled).toBe(true);
    await jest.advanceTimersByTimeAsync(220);
    expect(confirm.disabled).toBe(true);
    range.value = '2';
    range.dispatchEvent(new Event('input'));
    await jest.advanceTimersByTimeAsync(220);
    expect(preview.value).toBe('Page 2');
    expect(insert).not.toHaveBeenCalled();
    preview.value = 'Edit';
    preview.dispatchEvent(new Event('input'));
    expect(modal.contentEl.textContent).toContain('4 characters');
    preview.value = 'Edited';
    confirm.click();
    expect(insert).toHaveBeenCalledWith('Atlas.pdf · PDF · 2\nEdited');
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('only accepts Enter after extraction and outside IME composition', async () => {
    const range = modal.contentEl.querySelector('input')!;
    const enter = (isComposing = false) => range.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing }));
    await jest.advanceTimersByTimeAsync(220);
    enter(true);
    expect(insert).not.toHaveBeenCalled();
    range.value = '';
    range.dispatchEvent(new Event('input'));
    enter();
    expect(insert).not.toHaveBeenCalled();
    range.value = '2';
    range.dispatchEvent(new Event('input'));
    enter();
    expect(insert).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(220);
    enter();
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith('Atlas.pdf · PDF · 2\nPage 2');
  });

  it('releases the document and cancels extraction when closed', async () => {
    await jest.advanceTimersByTimeAsync(20);
    modal.close();
    await jest.advanceTimersByTimeAsync(300);
    expect(getPage).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(insert).not.toHaveBeenCalled();
  });
});
