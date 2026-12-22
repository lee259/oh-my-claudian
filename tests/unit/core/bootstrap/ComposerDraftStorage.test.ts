import { ComposerDraftStorage } from '@/core/bootstrap/ComposerDraftStorage';

it('keeps drafts isolated and clears a sent draft without deleting another conversation', async () => {
  const files = new Map<string, string>();
  const adapter = {
    verifyManagedPath: jest.fn(async (path: string) => files.has(path)),
    ensureManagedFolder: jest.fn(async () => undefined),
    readManagedFile: jest.fn(async (path: string) => files.get(path)!),
    writeManagedFile: jest.fn(async (path: string, text: string) => { files.set(path, text); }),
    removeManagedFile: jest.fn(async (path: string) => { files.delete(path); }),
  };
  const storage = new ComposerDraftStorage(adapter as never);
  await storage.write('conversation', 'one', 'first @Folder/note.md');
  await storage.write('conversation', 'two', 'second');
  await storage.write('conversation', 'one', '');
  expect(await storage.read('conversation', 'one')).toBe('');
  expect(await storage.read('conversation', 'two')).toBe('second');
  expect(await storage.read('tab', 'two')).toBe('');
});

it('serializes writes to the same draft so a late old write cannot restore sent text', async () => {
  const files = new Map<string, string>();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const adapter = {
    verifyManagedPath: jest.fn(async (path: string) => files.has(path)),
    ensureManagedFolder: jest.fn(async () => undefined),
    readManagedFile: jest.fn(async (path: string) => files.get(path)!),
    writeManagedFile: jest.fn(async (path: string, text: string) => { await blocked; files.set(path, text); }),
    removeManagedFile: jest.fn(async (path: string) => { files.delete(path); }),
  };
  const storage = new ComposerDraftStorage(adapter as never);
  const older = storage.write('conversation', 'one', 'unsent');
  const cleared = storage.write('conversation', 'one', '');
  release();
  await Promise.all([older, cleared]);
  expect(await storage.read('conversation', 'one')).toBe('');
});

it('lists only valid blank-tab draft files', async () => {
  const adapter = {
    verifyManagedPath: jest.fn(async () => true),
    listManagedFolder: jest.fn(async () => ({ files: [
      '.claudian/drafts/tab-tab-1.json', '.claudian/drafts/conversation-conv-1.json',
      '.claudian/drafts/tab-..%2fsecret.json', '.claudian/drafts/unrelated.txt',
    ], folders: [] })),
  };
  const storage = new ComposerDraftStorage(adapter as never);
  expect(await storage.listTabDrafts()).toEqual(['tab-1']);
});

it('rejects malformed stored drafts without modifying their contents', async () => {
  const adapter = {
    verifyManagedPath: jest.fn().mockResolvedValue(true),
    readManagedFile: jest.fn().mockResolvedValue('{corrupted'),
    writeManagedFile: jest.fn(),
    removeManagedFile: jest.fn(),
  };
  const storage = new ComposerDraftStorage(adapter as never);
  await expect(storage.read('conversation', 'one')).rejects.toThrow();
  expect(adapter.writeManagedFile).not.toHaveBeenCalled();
  expect(adapter.removeManagedFile).not.toHaveBeenCalled();
});

function draftVault() {
  const files = new Map<string, string>();
  const adapter = {
    verifyManagedPath: async (path: string) => path === '.claudian/drafts' || files.has(path),
    ensureManagedFolder: async () => undefined,
    readManagedFile: jest.fn(async (path: string) => files.get(path)!),
    writeManagedFile: jest.fn(async (path: string, text: string) => { files.set(path, text); }),
    removeManagedFile: async (path: string) => { files.delete(path); },
    listManagedFolder: async () => ({ files: [...files.keys()], folders: [] }),
  };
  return { files, adapter, open: () => new ComposerDraftStorage(adapter as never) };
}

it.each(['conversation', 'tab'] as const)('preserves an unread %s and restores new edits across restarts', async scope => {
  const { files, adapter, open } = draftVault();
  const storage = open();
  await storage.write(scope, 'one', 'old');
  const [path, original] = [...files][0];
  adapter.readManagedFile.mockRejectedValueOnce(new Error('offline'));
  await expect(storage.readDraft(scope, 'one')).rejects.toThrow('offline');
  const skills = [{ providerId: 'claude', id: 'run', token: '/run', from: 0, to: 4 }];
  await storage.write(scope, 'one', '/run', skills);
  expect(files.get(path)).toBe(original);
  const fresh = open();
  expect(await fresh.readDraft(scope, 'one')).toEqual({ text: '/run', pickedSkills: skills });
  await fresh.write(scope, 'one', 'updated');
  expect(files.get(path)).toBe(original);
  expect(await open().read(scope, 'one')).toBe('updated');
  expect(await fresh.listTabDrafts()).toEqual(scope === 'tab' ? ['one'] : []);
  await open().write(scope, 'one', '');
  expect(files.size).toBe(0);
  expect(await open().read(scope, 'one')).toBe('');
});

it('keeps malformed bytes intact and retries a failed recovery write', async () => {
  const { files, adapter, open } = draftVault();
  const storage = open();
  const path = '.claudian/drafts/tab-one.json';
  files.set(path, '{broken');
  await expect(storage.read('tab', 'one')).rejects.toThrow();
  adapter.writeManagedFile.mockRejectedValueOnce(new Error('full'));
  await expect(storage.write('tab', 'one', 'new')).rejects.toThrow('full');
  await storage.write('tab', 'one', 'new');
  expect(files.get(path)).toBe('{broken');
  expect(await open().read('tab', 'one')).toBe('new');
});

it('retries the original on a later read and resumes ordinary writes after success', async () => {
  const { files, adapter, open } = draftVault();
  const storage = open();
  await storage.write('conversation', 'one', 'old');
  adapter.readManagedFile.mockRejectedValueOnce(new Error('offline'));
  await expect(storage.read('conversation', 'one')).rejects.toThrow();
  expect(await storage.read('conversation', 'one')).toBe('old');
  await storage.write('conversation', 'one', 'updated');
  expect(files.size).toBe(1);
  expect(await storage.read('conversation', 'one')).toBe('updated');
});

it('protects a second unreadable generation and clears every copy on discard', async () => {
  const { files, adapter, open } = draftVault();
  await open().write('conversation', 'one', 'first');
  for (const text of ['second', 'third']) {
    const storage = open();
    adapter.readManagedFile.mockRejectedValueOnce(new Error('offline'));
    await expect(storage.read('conversation', 'one')).rejects.toThrow();
    await storage.write('conversation', 'one', text);
  }
  expect(files.size).toBe(3);
  expect(await open().read('conversation', 'one')).toBe('third');
  await open().write('conversation', 'one', '');
  expect(files.size).toBe(0);
});

it('moves only the edited recovery draft, never deleting an unread original', async () => {
  const { files, adapter, open } = draftVault();
  const storage = open();
  await storage.write('tab', 'one', 'first');
  adapter.readManagedFile.mockRejectedValueOnce(new Error('offline'));
  await expect(storage.read('tab', 'one')).rejects.toThrow();
  await storage.write('tab', 'one', 'second');
  await storage.write('conversation', 'new', 'second');
  await storage.write('tab', 'one', '', [], 'move');
  expect(files.size).toBe(2);
  expect(await open().read('tab', 'one')).toBe('first');
  expect(await open().read('conversation', 'new')).toBe('second');
});

it('persists and restores quoted messages and attached files even when draft text is empty', async () => {
  const { files, open } = draftVault();
  const storage = open();
  const quotes = [
    { id: 'q1', text: 'Important note excerpt', source: { conversationId: 'conv-1', messageId: 'm1' } },
    { id: 'q2', text: 'Note selection' },
  ];
  const attachedFiles = ['notes/Brief.md', 'notes/Research.md'];

  await storage.write('conversation', 'conv-1', '', [], 'edit', { quotedMessages: quotes, attachedFiles });
  expect(files.size).toBe(1);

  const restored = await open().readDraft('conversation', 'conv-1');
  expect(restored).toEqual({
    text: '',
    pickedSkills: [],
    quotedMessages: quotes,
    attachedFiles,
  });

  await open().write('conversation', 'conv-1', '');
  expect(files.size).toBe(0);
});
