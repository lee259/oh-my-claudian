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

it('supports reverting files on send and rewinding directly from the edit bar', async () => {
  const inputWrapper = document.createElement('div');
  document.body.append(inputWrapper);
  const inputEl = inputWrapper.createEl('textarea');
  const composer = new RuntimeComposer();
  composer.attach(inputEl);
  const ui = {
    quotedMessages: [],
    imageContextManager: { getAttachedImages: () => [], setImages: jest.fn() },
  };
  const tab = {
    dom: { inputWrapper, inputEl }, ui, session: { composer, captureMetadataContext: jest.fn() },
    state: { diffNotes: [], clearDiffNotes: jest.fn() }, controllers: {},
  } as unknown as TabData;

  const submit = jest.fn().mockResolvedValue(true);
  const onRewind = jest.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const onSendAfterRewind = jest.fn().mockResolvedValue(true);

  // 1. Toggle "Revert files" on, cancel rewind -> does not send
  startPromptEdit(tab, { id: 'u1', timestamp: 1, role: 'user', content: 'old' }, 'old', submit, {
    canRewindConversation: true,
    canRewindCode: true,
    hasFileEditsAfter: true,
    onRewind,
    onSendAfterRewind,
  });

  const revertToggle = inputWrapper.querySelector<HTMLButtonElement>('.claudian-prompt-edit-toggle')!;
  expect(revertToggle).not.toBeNull();
  expect(revertToggle.getAttribute('aria-pressed')).toBe('false');
  revertToggle.click();
  expect(revertToggle.getAttribute('aria-pressed')).toBe('true');

  inputEl.value = 'revised with revert';
  await expect(tab.ui.promptEdit!.send()).resolves.toBe(false);
  expect(onRewind).toHaveBeenCalledWith('code-and-conversation');
  expect(onSendAfterRewind).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();

  // 2. Toggle "Revert files" on, confirm rewind -> rewinds then sends edited prompt
  startPromptEdit(tab, { id: 'u1', timestamp: 1, role: 'user', content: 'old' }, 'old', submit, {
    canRewindConversation: true,
    canRewindCode: true,
    hasFileEditsAfter: true,
    onRewind,
    onSendAfterRewind,
  });
  inputWrapper.querySelector<HTMLButtonElement>('.claudian-prompt-edit-toggle')!.click();
  inputEl.value = 'revised with revert';
  await expect(tab.ui.promptEdit!.send()).resolves.toBe(true);
  expect(onRewind).toHaveBeenLastCalledWith('code-and-conversation');
  expect(onSendAfterRewind).toHaveBeenCalledWith(expect.objectContaining({ text: 'revised with revert' }));
  expect(submit).not.toHaveBeenCalled();

  // 3. Conversation-only rewind button directly triggers conversation rewind
  startPromptEdit(tab, { id: 'u1', timestamp: 1, role: 'user', content: 'old' }, 'old', submit, {
    canRewindConversation: true,
    canRewindCode: false,
    hasFileEditsAfter: false,
    onRewind,
    onSendAfterRewind,
  });
  expect(inputWrapper.querySelector('.claudian-prompt-edit-toggle')).toBeNull();
  const rewindBtn = inputWrapper.querySelector<HTMLButtonElement>('.claudian-prompt-edit-rewind')!;
  expect(rewindBtn).not.toBeNull();
  rewindBtn.click();
  expect(tab.ui.promptEdit).toBeUndefined();
  expect(onRewind).toHaveBeenLastCalledWith('conversation');

  inputWrapper.remove();
});
