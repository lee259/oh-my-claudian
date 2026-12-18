import { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MarkdownView, TFile } from 'obsidian';

import { VaultFileEdits } from '@/app/obsidian/VaultFileEdits';
import { MAX_EDIT_BYTES } from '@/core/obsidian/FileEditVault';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'undo vault '));
  roots.push(root);
  const disk = join(root, 'note.md');
  const file = new TFile();
  file.path = 'note.md';
  const write = (text: string) => writeFileSync(disk, text);
  write('after');
  const read = () => readFileSync(disk, 'utf8');
  const processFile = jest.fn(async (_file: TFile, update: (value: string) => string) => write(update(read())));
  const leaves = jest.fn().mockReturnValue([]);
  const app = {
    vault: {
      adapter: { basePath: root },
      getAbstractFileByPath: (path: string) => path === file.path ? file : null,
      readBinary: async () => Uint8Array.from(readFileSync(disk)).buffer,
      process: processFile,
    },
    workspace: { getLeavesOfType: leaves },
  };
  return { edits: new VaultFileEdits(app as never), file, root, disk, read, write, processFile, leaves };
}

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true, maxRetries: 3 })));

it('resolves literal paths inside the current vault and rejects unsafe targets', () => {
  const { edits, disk, root } = fixture();
  expect(edits.resolve(disk)).toBe('note.md');
  expect(edits.resolve('note.md')).toBe('note.md');
  for (const path of ['../note.md', '.obsidian/config.json', 'a/../note.md', 'note.md:12', root + '-other/note.md']) {
    expect(edits.resolve(path)).toBeNull();
  }
});

it('restores a matching snapshot through vault.process', async () => {
  const { edits, file, read } = fixture();
  await edits.restore(file.path, await edits.read(file.path), 'before\r\n', () => true);
  expect(read()).toBe('before\r\n');
});

it('checks the version and content again inside the vault write lock', async () => {
  const { edits, file, processFile, read } = fixture();
  const snapshot = await edits.read(file.path);
  processFile.mockImplementationOnce(async (_file, update) => { update('manual change'); });
  await expect(edits.restore(file.path, snapshot, 'before', () => true)).rejects.toThrow();
  expect(read()).toBe('after');
});

it('rejects a replacement file, unsaved buffers and invalidated confirmations', async () => {
  const { edits, file, read, disk, write, leaves } = fixture();
  const snapshot = await edits.read(file.path);
  await expect(edits.restore(file.path, snapshot, 'before', () => false)).rejects.toThrow();
  const view = Object.assign(Object.create(MarkdownView.prototype), { file, editor: { getValue: () => 'pending' } });
  leaves.mockReturnValue([{ view }]);
  await expect(edits.restore(file.path, snapshot, 'before', () => true)).rejects.toThrow();
  leaves.mockReturnValue([]);
  rmSync(disk);
  write('after');
  await expect(edits.restore(file.path, snapshot, 'before', () => true)).rejects.toThrow();
  expect(read()).toBe('after');
});

it('refuses binary data, malformed UTF-8, oversized files and hard links', async () => {
  const { edits, file, disk, root } = fixture();
  for (const bytes of [Buffer.from([0]), Buffer.from([255]), Buffer.alloc(MAX_EDIT_BYTES + 1, 65)]) {
    writeFileSync(disk, bytes);
    await expect(edits.read(file.path)).rejects.toThrow();
  }
  writeFileSync(disk, 'after');
  linkSync(disk, join(root, 'alias.md'));
  await expect(edits.read(file.path)).rejects.toThrow();
});

it('does not follow a directory symlink or junction outside the vault', async () => {
  const { edits, file, root } = fixture();
  const other = fixture();
  symlinkSync(other.root, join(root, 'outside'), 'junction');
  file.path = 'outside/note.md';
  await expect(edits.read(file.path)).rejects.toThrow();
});
