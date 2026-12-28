/** @jest-environment jsdom */
import { RuntimeComposer } from '@/features/chat/sessions/RuntimeComposer';
import { startPromptEdit } from '@/features/chat/tabs/PromptEdit';
import type { TabData } from '@/features/chat/tabs/types';

it('isolates edits in the main composer, retries once and restores the source on success or cancel', async () => {
  const inputWrapper = document.createElement('div');
  document.body.append(inputWrapper);
  const inputEl = inputWrapper.createEl('textarea');
  const composer = new RuntimeComposer();
  composer.attach(inputEl);
  composer.value = 'draft';
  composer.setAttachedFiles(['original.md']);
  const quotes = [{ id: 'draft', text: 'saved' }];
  let images = [{ id: 'draft' }];
  let note: string | null = 'original.md';
  const captureMetadataContext = jest.fn(() => note);
  const ui = {
    quotedMessages: quotes,
    fileContextManager: {
      beginPromptEdit: () => {
        note = null;
        return () => { note = 'original.md'; };
      },
      getManualFiles: () => ['renamed.md'],
      getAttachedFiles: () => new Set(),
    },
    imageContextManager: { getAttachedImages: () => images, setImages: (next: typeof images) => { images = next; } },
  };
  const tab = {
    dom: { inputWrapper, inputEl }, ui, session: { composer, captureMetadataContext },
    state: { diffNotes: [], clearDiffNotes: jest.fn() }, controllers: {},
  } as unknown as TabData;
  const submit = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const edit = () => startPromptEdit(tab, { id: 'u', timestamp: 1, role: 'user', content: 'old' }, 'old', submit);
  edit();
  expect(captureMetadataContext).toHaveReturnedWith('original.md');
  expect(inputEl.value).toBe('old');
  expect(document.activeElement).toBe(inputEl);
  expect(images).toEqual([]);
  expect(ui.quotedMessages).toEqual([]);
  inputWrapper.querySelector('button')!.click();
  expect(inputEl.value).toBe('draft');
  expect(images).toEqual([{ id: 'draft' }]);
  expect(composer.persistentSnapshot.attachedFiles).toEqual(['renamed.md']);
  edit();
  inputEl.value = 'revised';
  await Promise.all([tab.ui.promptEdit!.send(), tab.ui.promptEdit!.send()]);
  expect(inputEl.value).toBe('revised');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: 'revised', images: [] }));
  await tab.ui.promptEdit!.send();
  expect(inputEl.value).toBe('draft');
  expect(ui.quotedMessages).toEqual(quotes);
  expect(tab.ui.promptEdit).toBeUndefined();
  inputWrapper.remove();
});
