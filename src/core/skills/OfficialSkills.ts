import { createHash, randomUUID } from 'node:crypto';

import { requestUrl } from 'obsidian';

import type { VaultFileAdapter } from '../storage/VaultFileAdapter';
import { parseAgentSkillMarkdown } from './AgentSkillCodec';
import bundled from './obsidianSkills.json';

export const officialNames = [
  'obsidian-markdown', 'obsidian-bases', 'json-canvas', 'obsidian-cli',
  'defuddle', 'knap', 'obsidian-headless',
] as const;
export type SkillName = typeof officialNames[number];
export type SkillRoot = '.agents/skills' | '.claude/skills';

// Only label exact bundled documents. A local skill can reuse an official name.
const revisions = new Map<string, SkillName>();
export function identifyBundledSkill(name: string, revision: string): SkillName | undefined {
  if (!revisions.size) {
    for (const id of officialNames) {
      revisions.set(createHash('sha256').update(bundled.skills[id]['SKILL.md']).digest('hex'), id);
    }
  }
  const match = revisions.get(revision);
  return match === name ? match : undefined;
}

export interface OfficialPackage {
  name: SkillName;
  revision: string;
  files: Record<string, string>;
}
export interface OfficialCatalog {
  revision: string;
  hashes: Map<SkillName, Record<string, string>>;
}
export interface LocalSkill {
  status: 'missing' | 'local' | 'managed' | 'modified' | 'blocked';
  digest: string | null;
  revision?: string;
}
const receipt = '.omc-official.json';
const source = 'obsidianmd/obsidian-skills';
const prefix = 'plugins/obsidian/';
const sha = /^[a-f0-9]{40}$/;
const allowed = /^(SKILL\.md|references\/[A-Za-z0-9_-]+\.md)$/;
const maxBytes = 256 * 1024;

export function officialBlobHash(text: string): string {
  return createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex');
}

function fingerprint(hashes: Record<string, string>): string {
  return createHash('sha256').update(JSON.stringify(Object.entries(hashes).sort())).digest('hex');
}

export function catalogDigest(catalog: OfficialCatalog, name: SkillName): string {
  return fingerprint(catalog.hashes.get(name)!);
}

function bundledFiles(name: SkillName): Record<string, string> {
  return { ...bundled.skills[name], LICENSE: bundled.license };
}

export const bundledCatalog: OfficialCatalog = {
  revision: bundled.revision,
  hashes: new Map(officialNames.map(name => [
    name, Object.fromEntries(Object.entries(bundledFiles(name)).map(([file, text]) => [file, officialBlobHash(text)])),
  ])),
};

interface Tree {
  truncated?: boolean;
  tree: { path: string; mode: string; type: string; size: number; sha: string }[];
}

// Only Markdown instructions, one level of references and the upstream license are installable.
export function readOfficialCatalog(revision: string, tree: Tree): OfficialCatalog {
  if (!sha.test(revision) || tree.truncated) throw new Error('Incomplete catalog');
  const hashes = new Map<SkillName, Record<string, string>>();
  for (const name of officialNames) {
    const root = prefix + 'skills/' + name + '/';
    const files: Record<string, string> = {};
    for (const item of tree.tree) {
      if (!item.path.startsWith(root) && item.path !== prefix + 'LICENSE') continue;
      const file = item.path === prefix + 'LICENSE' ? 'LICENSE' : item.path.slice(root.length);
      if (item.type === 'tree' && file === 'references') continue;
      if (item.type !== 'blob' || item.mode !== '100644' || !sha.test(item.sha)
        || !(item.size > 0 && item.size <= maxBytes) || (file !== 'LICENSE' && !allowed.test(file))
        || Object.hasOwn(files, file) || Object.keys(files).length >= 24) throw new Error('Unsupported skill package');
      files[file] = item.sha;
    }
    if (!files['SKILL.md'] || !files.LICENSE) throw new Error('Missing package files');
    hashes.set(name, files);
  }
  return { revision, hashes };
}

export async function checkOfficialCatalog(): Promise<OfficialCatalog> {
  const api = 'https://api.github.com/repos/' + source;
  const result = await requestUrl({ url: api + '/commits/main', throw: false });
  let revision: string | undefined;
  if (result.status === 403 || result.status === 429) {
    // Checking the bundled revision still works on networks sharing an API quota.
    const feed = await requestUrl('https://github.com/' + source + '/commits/main.atom');
    revision = /<id>tag:github.com,2008:Grit::Commit\/([a-f0-9]{40})<\/id>/.exec(feed.text)?.[1];
  } else if (result.status === 200) {
    revision = (result.json as { sha: string }).sha;
  }
  if (!revision || !sha.test(revision)) throw new Error('Invalid commit');
  if (revision === bundled.revision) return bundledCatalog;
  const tree = await requestUrl(api + '/git/trees/' + revision + '?recursive=1');
  return readOfficialCatalog(revision, tree.json as Tree);
}

export async function getOfficialPackage(catalog: OfficialCatalog, name: SkillName): Promise<OfficialPackage> {
  const { revision } = catalog;
  const files: Record<string, string> = {};
  const local = bundledFiles(name);
  for (const [file, hash] of Object.entries(catalog.hashes.get(name)!)) {
    const relative = file === 'LICENSE' ? file : `skills/${name}/${file}`;
    const text = local[file] && officialBlobHash(local[file]) === hash ? local[file]
      : (await requestUrl(`https://raw.githubusercontent.com/${source}/${revision}/${prefix}${relative}`)).text;
    if (Buffer.byteLength(text) > maxBytes || officialBlobHash(text) !== hash) throw new Error('Skill checksum mismatch');
    files[file] = text;
  }
  return { name, revision, files };
}

async function inspectFolder(files: VaultFileAdapter, dir: string): Promise<LocalSkill> {
  if (!await files.verifyManagedPath(dir, { expectedType: 'folder', allowMissing: true })) {
    return { status: 'missing', digest: null };
  }
  const listing = await files.listManagedFolderContents(dir);
  if (listing.symlinks.length) return { status: 'blocked', digest: null };
  if (!listing.files.includes(dir + '/' + receipt)) return { status: 'local', digest: null };
  const modified: LocalSkill = { status: 'modified', digest: null };
  const record = JSON.parse(await files.readManagedFile(dir + '/' + receipt)) as { revision: string; digest: string };
  if (!sha.test(record.revision)) return modified;
  const paths = [...listing.files];
  for (const folder of listing.folders) {
    if (folder !== dir + '/references') return modified;
    const refs = await files.listManagedFolderContents(folder);
    if (!refs.files.length || refs.symlinks.length || refs.folders.length) return modified;
    paths.push(...refs.files);
  }
  if (paths.length > 25) return modified;
  const hashes: Record<string, string> = {};
  for (const file of paths) {
    const key = file.slice(dir.length + 1);
    if (key === receipt) continue;
    if (!allowed.test(key) && key !== 'LICENSE') return modified;
    hashes[key] = officialBlobHash(await files.readManagedFile(file));
  }
  const digest = fingerprint(hashes);
  return digest === record.digest && hashes['SKILL.md'] && hashes.LICENSE
    ? { status: 'managed', revision: record.revision, digest } : modified;
}

export async function inspectOfficialSkill(files: VaultFileAdapter, root: SkillRoot, name: SkillName): Promise<LocalSkill> {
  try {
    return await inspectFolder(files, root + '/' + name);
  } catch {
    return { status: 'blocked', digest: null };
  }
}

export class OfficialSkillRecoveryError extends Error {
  constructor(readonly backupPath: string, cause: unknown, readonly rollbackError: unknown) {
    super('Could not restore the previous official skill', { cause });
  }
}

export async function installOfficialSkill(
  files: VaultFileAdapter, root: SkillRoot, pkg: OfficialPackage, expected: string | null,
): Promise<void> {
  if (root !== '.agents/skills' && root !== '.claude/skills') throw new Error('Invalid root');
  const { name, revision } = pkg;
  if (!officialNames.includes(name) || !sha.test(revision) || !pkg.files.LICENSE
    || Object.keys(pkg.files).some(file => file !== 'LICENSE' && !allowed.test(file))) {
    throw new Error('Invalid package');
  }
  parseAgentSkillMarkdown(pkg.files['SKILL.md'], name);
  const target = root + '/' + name;
  const verify = async (dir: string) => {
    const current = await inspectFolder(files, dir);
    if (current.status !== (expected ? 'managed' : 'missing') || current.digest !== expected) {
      throw new Error('Skill changed or unmanaged');
    }
  };
  await verify(target);
  const staging = '.claudian/official-skills';
  const id = randomUUID();
  const temp = staging + '/stage-' + id;
  const backup = staging + '/' + name + '-' + id;
  await files.ensureManagedFolder(staging);
  await files.ensureManagedFolder(root);
  await files.createManagedFolderExclusive(temp);
  const hashes: Record<string, string> = {};
  let moved = false;
  try {
    for (const [path, text] of Object.entries(pkg.files)) {
      if (path.startsWith('references/')) await files.ensureManagedFolder(temp + '/references');
      await files.writeManagedFile(temp + '/' + path, text);
      hashes[path] = officialBlobHash(text);
    }
    const digest = fingerprint(hashes);
    await files.writeManagedFile(temp + '/' + receipt, JSON.stringify({ revision, digest }));
    if ((await inspectFolder(files, temp)).digest !== digest) throw new Error('Invalid staged package');
    await verify(target);
    if (expected) {
      await files.relocateManagedPackageNoReplace(target, backup);
      moved = true;
      await verify(backup);
    }
    await files.relocateManagedPackageNoReplace(temp, target);
  } catch (error) {
    let failure = error;
    if (moved) {
      try {
        await files.relocateManagedPackageNoReplace(backup, target);
      } catch (rollbackError) {
        failure = new OfficialSkillRecoveryError(backup, error, rollbackError);
      }
    }
    // Leave any unexpected files intact, including concurrent edits during rollback.
    for (const file of [...Object.keys(hashes), receipt]) {
      const path = temp + '/' + file;
      try {
        const contents = await files.readManagedFile(path);
        if (contents === (file === receipt ? JSON.stringify({ revision, digest: fingerprint(hashes) }) : pkg.files[file])) {
          await files.removeManagedFile(path);
        }
      } catch { /* A partial relocation may have moved the staged file. */ }
    }
    await files.removeManagedFolderIfEmpty(temp + '/references').catch(() => undefined);
    await files.removeManagedFolderIfEmpty(temp).catch(() => undefined);
    throw failure;
  }
}
