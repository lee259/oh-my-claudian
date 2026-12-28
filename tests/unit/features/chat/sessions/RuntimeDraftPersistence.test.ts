import type { PickedComposerSkill } from '@/core/bootstrap/ComposerDraft';
import { RuntimeComposer } from '@/features/chat/sessions/RuntimeComposer';
import { RuntimeDraftPersistence } from '@/features/chat/sessions/RuntimeDraftPersistence';

it('restores the draft and clears it after the composer is emptied', async () => {
  const drafts = new Map([['conversation:one', 'unfinished @note.md']]);
  const storage = {
    readDraft: jest.fn(async (scope: string, id: string) => ({ text: drafts.get(`${scope}:${id}`) ?? '', pickedSkills: [] })),
    write: jest.fn(async (scope: string, id: string, text: string) => { drafts.set(`${scope}:${id}`, text); }),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'conversation', id: 'one' });
  await owner.initialize();
  expect(composer.value).toBe('unfinished @note.md');
  composer.value = '';
  await owner.flush();
  expect(drafts.get('conversation:one')).toBe('');
  await owner.dispose();
});

it('does not overwrite text entered while a stored draft is loading', async () => {
  let resolve!: (value: string) => void;
  const storage = { readDraft: jest.fn(async () => ({ text: await new Promise<string>(r => { resolve = r; }), pickedSkills: [] })), write: jest.fn(async () => undefined) };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'tab', id: 'one' });
  const loading = owner.initialize();
  composer.value = 'new input';
  resolve('old draft');
  await loading;
  expect(composer.value).toBe('new input');
  await owner.flush();
  expect(storage.write).toHaveBeenLastCalledWith('tab', 'one', 'new input', []);
  await owner.dispose();
});

it('moves a blank tab draft to its new conversation without overwriting another draft', async () => {
  const drafts = new Map([['conversation:other', 'untouched']]);
  const storage = {
    readDraft: jest.fn(async (scope: string, id: string) => ({ text: drafts.get(`${scope}:${id}`) ?? '', pickedSkills: [] })),
    write: jest.fn(async (scope: string, id: string, text: string) => { drafts.set(`${scope}:${id}`, text); }),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'tab', id: 'blank' });
  await owner.initialize();
  composer.value = 'unfinished';
  await owner.flush();
  owner.rebind({ scope: 'conversation', id: 'new' });
  await owner.flush();
  expect(drafts.get('conversation:new')).toBe('unfinished');
  expect(drafts.get('tab:blank')).toBe('');
  expect(drafts.get('conversation:other')).toBe('untouched');
  await owner.dispose();
});

it('retries a failed save during a later flush', async () => {
  const storage = { readDraft: jest.fn(async () => ({ text: '', pickedSkills: [] })), write: jest.fn().mockRejectedValueOnce(new Error('disk')).mockResolvedValue(undefined) };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'conversation', id: 'one' });
  await owner.initialize();
  composer.value = 'unsent';
  await expect(owner.flush()).rejects.toThrow('disk');
  await owner.flush();
  expect(storage.write).toHaveBeenCalledTimes(2);
  await owner.dispose();
});

it('retries moving a draft after the destination write fails', async () => {
  const drafts = new Map<string, string>();
  let fail = true;
  const storage = {
    readDraft: jest.fn(async (scope: string, id: string) => ({ text: drafts.get(`${scope}:${id}`) ?? '', pickedSkills: [] })),
    write: jest.fn(async (scope: string, id: string, text: string) => {
      if (scope === 'conversation' && fail) { fail = false; throw new Error('disk'); }
      drafts.set(`${scope}:${id}`, text);
    }),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'tab', id: 'blank' });
  await owner.initialize();
  composer.value = 'keep this';
  await owner.flush();
  owner.rebind({ scope: 'conversation', id: 'new' });
  await expect(owner.flush()).rejects.toThrow('disk');
  await owner.flush();
  expect(drafts.get('conversation:new')).toBe('keep this');
  expect(drafts.get('tab:blank')).toBe('');
  await owner.dispose();
});

it('removes the original draft when an in-flight move fails during discard', async () => {
  const drafts = new Map<string, string>();
  let rejectMove!: (error: Error) => void;
  let moveStarted!: () => void;
  const started = new Promise<void>(resolve => { moveStarted = resolve; });
  const storage = {
    readDraft: jest.fn(async () => ({ text: '', pickedSkills: [] })),
    write: jest.fn(async (scope: string, id: string, text: string) => {
      if (scope === 'conversation' && text) {
        moveStarted();
        await new Promise<void>((_, reject) => { rejectMove = reject; });
      }
      drafts.set(`${scope}:${id}`, text);
    }),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'tab', id: 'blank' });
  await owner.initialize();
  composer.value = 'unsent';
  await owner.flush();
  owner.rebind({ scope: 'conversation', id: 'new' });
  const moving = owner.flush();
  await started;
  const discarding = owner.discard();
  rejectMove(new Error('disk'));
  await expect(moving).rejects.toThrow('disk');
  await discarding;
  expect(drafts.get('tab:blank')).toBe('');
  expect(drafts.get('conversation:new')).toBe('');
});

it('restores and writes picked skill ranges with the draft', async () => {
  const skill: PickedComposerSkill = { providerId: 'codex', id: 'notes', token: '$notes', from: 0, to: 6 };
  const storage = {
    readDraft: jest.fn().mockResolvedValue({ text: '$notes ', pickedSkills: [skill] }),
    write: jest.fn().mockResolvedValue(undefined),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage, { scope: 'tab', id: 'one' });
  await owner.initialize();
  expect(composer.snapshot).toEqual({ text: '$notes ', pickedSkills: [skill] });
  composer.snapshot = { text: 'Use $notes ', pickedSkills: [{ ...skill, from: 4, to: 10 }] };
  await owner.dispose();
  expect(storage.write).toHaveBeenCalledWith('tab', 'one', 'Use $notes ', [{ ...skill, from: 4, to: 10 }]);
});

it.each(['discard', 'dispose'] as const)('ignores a restore that completes after %s', async action => {
  let finish!: (text: string) => void;
  const read = new Promise<string>(resolve => { finish = resolve; });
  const storage = {
    readDraft: async () => ({ text: await read, pickedSkills: [] }),
    write: jest.fn(async () => undefined),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage, { scope: 'tab', id: 'old' });
  const loading = owner.initialize();
  await owner[action]();
  composer.value = 'replacement';
  finish('stale');
  await loading;
  expect(composer.value).toBe('replacement');
});

it('persists and restores quoted messages and attached files through RuntimeComposer', async () => {
  const quotes = [{ id: 'q1', text: 'Selected line' }];
  const attachedFiles = ['notes/Plan.md'];
  const storage = {
    readDraft: jest.fn().mockResolvedValue({
      text: 'Follow up',
      pickedSkills: [],
      quotedMessages: quotes,
      attachedFiles,
    }),
    write: jest.fn().mockResolvedValue(undefined),
  };
  const composer = new RuntimeComposer();
  const owner = new RuntimeDraftPersistence(composer, storage as never, { scope: 'conversation', id: 'c1' });
  await owner.initialize();

  expect(composer.snapshot.quotedMessages).toEqual(quotes);
  expect(composer.snapshot.attachedFiles).toEqual(attachedFiles);

  composer.setAttachedFiles(['notes/Plan.md', 'notes/Spec.md']);
  await owner.flush();
  expect(storage.write).toHaveBeenLastCalledWith(
    'conversation',
    'c1',
    'Follow up',
    [],
    'edit',
    { quotedMessages: quotes, attachedFiles: ['notes/Plan.md', 'notes/Spec.md'] },
  );

  composer.setQuotedMessages([]);
  composer.setAttachedFiles([]);
  composer.value = '';
  await owner.dispose();
  expect(storage.write).toHaveBeenLastCalledWith('conversation', 'c1', '', []);
});

it('persists only the original draft while editing a past prompt', async () => {
  const composer = new RuntimeComposer();
  const storage = { write: jest.fn(), readDraft: jest.fn() };
  const owner = new RuntimeDraftPersistence(composer, storage, { scope: 'conversation', id: 'one' });
  composer.value = 'unfinished';
  composer.setAttachedFiles(['draft.md']);
  const restore = composer.beginPromptEdit('previous');
  composer.value = 'changed';
  composer.setAttachedFiles(['old.md']);
  await owner.flush();
  expect(storage.write).toHaveBeenCalledWith('conversation', 'one', 'unfinished', [], 'edit', { attachedFiles: ['draft.md'] });
  restore();
  expect(composer.snapshot).toEqual({ text: 'unfinished', pickedSkills: [], attachedFiles: ['draft.md'] });
  await owner.dispose();
});
