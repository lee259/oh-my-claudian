import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { App } from 'obsidian';

import { inspectOfficialSkill, installOfficialSkill, readOfficialCatalog } from '@/core/skills/OfficialSkills';
import { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-skill-migration-'));
  const resolve = (relative: string) => path.join(root, ...relative.split('/'));
  const adapter = {
    getBasePath: () => root,
    exists: async (relative: string) => fs.access(resolve(relative)).then(() => true, () => false),
    mkdir: async (relative: string) => fs.mkdir(resolve(relative)),
    list: async (relative: string) => {
      const entries = await fs.readdir(resolve(relative), { withFileTypes: true });
      return { files: entries.filter(entry => !entry.isDirectory()).map(entry => `${relative}/${entry.name}`),
        folders: entries.filter(entry => entry.isDirectory()).map(entry => `${relative}/${entry.name}`) };
    },
    read: async (relative: string) => fs.readFile(resolve(relative), 'utf8'),
    readBinary: async (relative: string) => Uint8Array.from(await fs.readFile(resolve(relative))).buffer,
    remove: async (relative: string) => fs.unlink(resolve(relative)),
    rmdir: async (relative: string) => fs.rm(resolve(relative)),
  };
  const files = new VaultFileAdapter({ vault: { adapter } } as unknown as App);
  return { files, resolve, close: () => fs.rm(root, { recursive: true, force: true }) };
}

const root = '.agents/skills';
const name = 'obsidian-markdown';
const skill = '---\nname: obsidian-markdown\ndescription: Official notes\n---\nWrite notes.';
const pkg = (revision: string) => ({
  name, revision: revision.repeat(40), files: { 'SKILL.md': skill, 'references/TAGS.md': revision, LICENSE: 'MIT' },
} as const);

it('installs references, recognizes changes and restores the previous package on a failed update', async () => {
  const { files, resolve, close } = await fixture();
  try {
    await installOfficialSkill(files, root, pkg('a'), null);
    const prior = await inspectOfficialSkill(files, root, name);
    expect(prior.status).toBe('managed');
    const relocate = files.relocateManagedPackageNoReplace.bind(files);
    const spy = jest.spyOn(files, 'relocateManagedPackageNoReplace')
      .mockImplementationOnce(relocate).mockRejectedValueOnce(new Error('Publish failed'));
    await expect(installOfficialSkill(files, root, pkg('b'), prior.digest)).rejects.toThrow();
    spy.mockRestore();
    expect(await fs.readFile(resolve(root + '/' + name + '/references/TAGS.md'), 'utf8')).toBe('a');
    await installOfficialSkill(files, root, pkg('b'), prior.digest);
    expect(await fs.readFile(resolve(root + '/' + name + '/references/TAGS.md'), 'utf8')).toBe('b');
    await expect(installOfficialSkill(files, root, pkg('a'), prior.digest)).rejects.toThrow();
    await fs.writeFile(resolve(root + '/' + name + '/SKILL.md'), 'Local edit');
    expect((await inspectOfficialSkill(files, root, name)).status).toBe('modified');
  } finally { await close(); }
});

it('never replaces an unmanaged package or follows a linked skill folder', async () => {
  const { files, resolve, close } = await fixture();
  try {
    await fs.mkdir(resolve(root + '/' + name), { recursive: true });
    await fs.writeFile(resolve(root + '/' + name + '/SKILL.md'), skill);
    expect((await inspectOfficialSkill(files, root, name)).status).toBe('local');
    await expect(installOfficialSkill(files, root, pkg('a'), null)).rejects.toThrow();
    await fs.symlink(resolve(root), resolve('.claude'), 'junction');
    await expect(installOfficialSkill(files, '.claude/skills', pkg('a'), null)).rejects.toThrow();
  } finally { await close(); }
});

it('rejects untrusted paths and symlinks in the remote catalog', () => {
  for (const entry of [
    { mode: '100644', path: '../elsewhere.md' },
    { mode: '120000', path: 'SKILL.md' },
    { mode: '100644', path: 'run.sh' },
  ]) {
    expect(() => readOfficialCatalog('a'.repeat(40), { tree: [{
      ...entry, path: 'plugins/obsidian/skills/knap/' + entry.path, type: 'blob', size: 22, sha: 'b'.repeat(40),
    }] })).toThrow();
  }
});

it('installs each bundled package offline, including its license and references', async () => {
  const { bundledCatalog, catalogDigest, getOfficialPackage, officialNames } = await import('@/core/skills/OfficialSkills');
  const { files, close } = await fixture();
  try {
    for (const id of officialNames) {
      const skillPackage = await getOfficialPackage(bundledCatalog, id);
      expect(skillPackage.files.LICENSE).toContain('MIT License');
      await installOfficialSkill(files, root, skillPackage, null);
      expect((await inspectOfficialSkill(files, root, id)).digest).toBe(catalogDigest(bundledCatalog, id));
    }
  } finally { await close(); }
});

it('preserves a concurrent installation and identifies the backup when rollback is blocked', async () => {
  const { files, resolve, close } = await fixture();
  try {
    await installOfficialSkill(files, root, pkg('a'), null);
    const prior = await inspectOfficialSkill(files, root, name);
    const relocate = files.relocateManagedPackageNoReplace.bind(files);
    const target = root + '/' + name;
    jest.spyOn(files, 'relocateManagedPackageNoReplace')
      .mockImplementationOnce(relocate)
      .mockImplementationOnce(async () => {
        await fs.mkdir(resolve(target));
        await fs.writeFile(resolve(target + '/SKILL.md'), 'Local edit');
        throw new Error('Publish failed');
      });
    const error = await installOfficialSkill(files, root, pkg('b'), prior.digest).catch(reason => reason);
    const staging = '.claudian/official-skills';
    expect(error).toMatchObject({ backupPath: expect.stringContaining(staging + '/' + name), cause: new Error('Publish failed') });
    expect(await fs.readFile(resolve(target + '/SKILL.md'), 'utf8')).toBe('Local edit');
    expect(await fs.readFile(resolve(error.backupPath + '/references/TAGS.md'), 'utf8')).toBe('a');
    expect(await fs.readdir(resolve(staging))).toEqual([path.basename(error.backupPath)]);
  } finally { await close(); }
});
