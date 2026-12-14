/**
 * VaultFileAdapter - Wrapper around Obsidian Vault API for file operations.
 *
 * Provides a consistent interface for file operations using Obsidian's
 * vault adapter instead of Node's fs module.
 */

import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { App, DataAdapter } from 'obsidian';

import { mapWithConcurrency } from '@/utils/concurrency';
import { replaceFile } from '@/utils/fileReplace';

export type ManagedResourceType = 'file' | 'folder';

export interface ManagedPathVerificationOptions {
  expectedType: ManagedResourceType;
  allowMissing?: boolean;
}

export interface ManagedFolderSymlinkEntry {
  path: string;
  target: string;
  targetInsideVault: boolean;
  broken: boolean;
}

export interface ManagedFolderContents {
  files: string[];
  folders: string[];
  symlinks: ManagedFolderSymlinkEntry[];
}

export class ManagedResourcePathError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ManagedResourcePathError';
  }
}

export class ManagedResourceCollisionError extends Error {
  constructor(readonly path: string, options?: ErrorOptions) {
    super(`Managed resource already exists: ${path}`, options);
    this.name = 'ManagedResourceCollisionError';
  }
}

export class ManagedResourceRelocationError extends Error {
  readonly rollbackErrors: readonly Error[];

  constructor(source: string, target: string, cause: unknown, rollbackErrors: Error[]) {
    super(`Failed to relocate managed package from ${source} to ${target}`, { cause });
    this.name = 'ManagedResourceRelocationError';
    this.rollbackErrors = rollbackErrors;
  }
}

interface DesktopDataAdapter extends DataAdapter {
  getBasePath(): string;
}

function normalizeManagedPath(value: string): string {
  if (!value || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) {
    throw new ManagedResourcePathError('Managed path must be a normalized vault-relative path');
  }
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new ManagedResourcePathError('Managed path must be a normalized vault-relative path');
  }
  return parts.join('/');
}

function isNotFound(error: unknown): boolean {
  return error !== null
    && typeof error === 'object'
    && 'code' in error
    && error.code === 'ENOENT';
}

function isCollision(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  return ['EEXIST', 'EISDIR', 'ENOTEMPTY', 'ERR_FS_CP_EEXIST'].includes(
    String(error.code),
  );
}

function findFullyRolledBackCollision(error: unknown): ManagedResourceCollisionError | null {
  if (error instanceof ManagedResourceCollisionError) return error;
  if (
    error instanceof ManagedResourceRelocationError
    && error.rollbackErrors.length === 0
  ) {
    return findFullyRolledBackCollision(error.cause);
  }
  return null;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class VaultFileAdapter {
  private writeQueue: Promise<void> = Promise.resolve();
  private folderCreationPromises = new Map<string, Promise<void>>();

  constructor(private app: App) {}

  private get adapter(): DataAdapter {
    return this.app.vault.adapter;
  }

  private getDesktopAdapter(): DesktopDataAdapter | null {
    const candidate = this.adapter as Partial<DesktopDataAdapter>;
    return typeof candidate.getBasePath === 'function' ? candidate as DesktopDataAdapter : null;
  }

  async exists(path: string): Promise<boolean> {
    return this.app.vault.adapter.exists(path);
  }

  async read(path: string): Promise<string> {
    return this.app.vault.adapter.read(path);
  }

  async write(filePath: string, content: string): Promise<void> {
    await this.ensureParentFolder(filePath);
    const desktop = this.getDesktopAdapter();
    if (!desktop) {
      await this.app.vault.adapter.write(filePath, content);
      return;
    }
    const target = path.join(desktop.getBasePath(), ...filePath.split('/'));
    let stat: Stats | undefined;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    // Replacing a link would change the established write-through behavior.
    if (!stat || (stat.isFile() && stat.nlink === 1)) {
      await this.#writeFileAtomically(filePath, content, stat?.mode);
      return;
    }
    await this.app.vault.adapter.write(filePath, content);
  }

  /** Replace Claudian-owned state without truncating the previous desktop file. */
  async writeDurable(filePath: string, content: string): Promise<void> {
    const normalized = normalizeManagedPath(filePath);
    await this.ensureParentFolder(normalized);
    await this.#writeFileAtomically(normalized, content);
  }

  async #writeFileAtomically(normalized: string, content: string, mode?: number): Promise<void> {
    const desktop = this.getDesktopAdapter();
    if (!desktop) {
      await this.adapter.write(normalized, content);
      return;
    }
    const target = path.join(desktop.getBasePath(), ...normalized.split('/'));
    if (await fs.readFile(target, 'utf8').catch(() => undefined) === content) return;
    let stat: Stats | undefined;
    try {
      stat = await fs.lstat(target);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    // Preserve write-through semantics for linked files and non-regular leaves.
    if (stat && (!stat.isFile() || stat.nlink !== 1)) {
      await this.adapter.write(normalized, content);
      return;
    }
    const effectiveMode = mode ?? stat?.mode;
    const temporary = path.join(path.dirname(target), `.claudian-${randomUUID()}.tmp`);
    let written = false;
    try {
      await fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx', mode: effectiveMode });
      written = true;
      if (effectiveMode !== undefined) await fs.chmod(temporary, effectiveMode);
      await replaceFile(temporary, target);
    } catch (error) {
      if (written || !isCollision(error)) await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async append(path: string, content: string): Promise<void> {
    await this.ensureParentFolder(path);
    this.writeQueue = this.writeQueue.then(async () => {
      if (await this.exists(path)) {
        const existing = await this.read(path);
        await this.app.vault.adapter.write(path, existing + content);
      } else {
        await this.app.vault.adapter.write(path, content);
      }
    }).catch(() => {
      // prevent queue from getting stuck
    });
    await this.writeQueue;
  }

  async delete(path: string): Promise<void> {
    if (await this.exists(path)) {
      await this.app.vault.adapter.remove(path);
    }
  }

  /** Fails silently if non-empty or missing. */
  async deleteFolder(path: string): Promise<void> {
    try {
      if (await this.exists(path)) {
        await this.app.vault.adapter.rmdir(path, false);
      }
    } catch {
      // Non-critical: directory may not be empty
    }
  }

  async listFiles(folder: string): Promise<string[]> {
    if (!(await this.exists(folder))) {
      return [];
    }
    const listing = await this.app.vault.adapter.list(folder);
    return listing.files;
  }

  /** List subfolders in a folder. Returns relative paths from the folder. */
  async listFolders(folder: string): Promise<string[]> {
    if (!(await this.exists(folder))) {
      return [];
    }
    const listing = await this.app.vault.adapter.list(folder);
    return listing.folders;
  }

  /** Recursively list all files in a folder and subfolders. */
  async listFilesRecursive(folder: string): Promise<string[]> {
    const listings = new Map<string, { files: string[]; folders: string[] }>();
    let pending = [folder];
    while (pending.length > 0) {
      const children = await mapWithConcurrency(pending, async current => {
        if (!await this.exists(current)) return [];
        const listing = await this.app.vault.adapter.list(current);
        listings.set(current, listing);
        return listing.folders;
      }, 8);
      pending = children.flat();
    }
    const allFiles: string[] = [];
    const collect = (current: string): void => {
      const listing = listings.get(current);
      if (!listing) return;
      allFiles.push(...listing.files);
      for (const child of listing.folders) collect(child);
    };
    collect(folder);
    return allFiles;
  }

  private async ensureParentFolder(filePath: string): Promise<void> {
    const folder = filePath.substring(0, filePath.lastIndexOf('/'));
    if (folder && !(await this.exists(folder))) {
      await this.ensureFolder(folder);
    }
  }

  /** Ensure a folder exists, creating it and parent folders if needed. */
  async ensureFolder(path: string): Promise<void> {
    const parts = path.split('/').filter(Boolean);
    let current = '';
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      await this.ensureSingleFolder(current);
    }
  }

  private async ensureSingleFolder(path: string): Promise<void> {
    const existing = this.folderCreationPromises.get(path);
    if (existing) {
      await existing;
      return;
    }
    if (await this.exists(path)) return;

    const pendingAfterCheck = this.folderCreationPromises.get(path);
    if (pendingAfterCheck) {
      await pendingAfterCheck;
      return;
    }

    const creation = (async () => {
      try {
        await this.app.vault.adapter.mkdir(path);
      } catch (error) {
        if (!(await this.exists(path))) {
          throw error;
        }
      }
    })();
    this.folderCreationPromises.set(path, creation);
    try {
      await creation;
    } finally {
      if (this.folderCreationPromises.get(path) === creation) {
        this.folderCreationPromises.delete(path);
      }
    }
  }

  /** Rename/move a file. */
  async rename(oldPath: string, newPath: string): Promise<void> {
    await this.app.vault.adapter.rename(oldPath, newPath);
  }

  async verifyManagedPath(
    resourcePath: string,
    options: ManagedPathVerificationOptions,
  ): Promise<boolean> {
    const normalized = normalizeManagedPath(resourcePath);
    const desktopAdapter = this.getDesktopAdapter();
    if (desktopAdapter) {
      return this.verifyDesktopManagedPath(desktopAdapter, normalized, options);
    }
    return this.verifyAdapterManagedPath(normalized, options);
  }

  private async verifyDesktopManagedPath(
    adapter: DesktopDataAdapter,
    normalized: string,
    options: ManagedPathVerificationOptions,
  ): Promise<boolean> {
    const basePath = path.resolve(adapter.getBasePath());
    let realBasePath: string;
    try {
      realBasePath = await fs.realpath(basePath);
    } catch (error) {
      throw new ManagedResourcePathError('Could not resolve the vault root', { cause: error });
    }
    const candidatePath = path.resolve(basePath, ...normalized.split('/'));
    const relativeCandidate = path.relative(basePath, candidatePath);
    if (
      relativeCandidate === '..'
      || relativeCandidate.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativeCandidate)
    ) {
      throw new ManagedResourcePathError('Managed path escapes the vault root');
    }

    let current = basePath;
    const segments = normalized.split('/');
    for (let index = 0; index < segments.length; index += 1) {
      current = path.join(current, segments[index]);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        if (isNotFound(error)) {
          if (options.allowMissing) return false;
          throw new ManagedResourcePathError(`Managed resource does not exist: ${normalized}`, {
            cause: error,
          });
        }
        throw new ManagedResourcePathError(`Could not inspect managed resource: ${normalized}`, {
          cause: error,
        });
      }
      if (stat.isSymbolicLink()) {
        throw new ManagedResourcePathError(`Managed resource must not be a symlink: ${normalized}`);
      }
      let realCurrent: string;
      try {
        realCurrent = await fs.realpath(current);
      } catch (error) {
        throw new ManagedResourcePathError(`Could not resolve managed resource: ${normalized}`, {
          cause: error,
        });
      }
      const relative = path.relative(realBasePath, realCurrent);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new ManagedResourcePathError(`Managed resource escapes the vault root: ${normalized}`);
      }
      const expectedType = index === segments.length - 1 ? options.expectedType : 'folder';
      const matches = expectedType === 'folder' ? stat.isDirectory() : stat.isFile();
      if (!matches) {
        throw new ManagedResourcePathError(
          `Managed resource must be a regular ${expectedType}: ${normalized}`,
        );
      }
    }
    return true;
  }

  private async verifyAdapterManagedPath(
    normalized: string,
    options: ManagedPathVerificationOptions,
  ): Promise<boolean> {
    const segments = normalized.split('/');
    let current = '';
    for (let index = 0; index < segments.length; index += 1) {
      current = current ? `${current}/${segments[index]}` : segments[index];
      let stat;
      try {
        stat = await this.adapter.stat(current);
      } catch (error) {
        throw new ManagedResourcePathError(`Could not inspect managed resource: ${normalized}`, {
          cause: error,
        });
      }
      if (!stat) {
        if (options.allowMissing) return false;
        throw new ManagedResourcePathError(`Managed resource does not exist: ${normalized}`);
      }
      const expectedType = index === segments.length - 1 ? options.expectedType : 'folder';
      if (stat.type !== expectedType) {
        throw new ManagedResourcePathError(
          `Managed resource must be a regular ${expectedType}: ${normalized}`,
        );
      }
    }
    return true;
  }

  async ensureManagedFolder(folderPath: string): Promise<void> {
    const normalized = normalizeManagedPath(folderPath);
    const segments = normalized.split('/');
    let current = '';
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      if (await this.verifyManagedPath(current, { expectedType: 'folder', allowMissing: true })) {
        continue;
      }
      try {
        await this.adapter.mkdir(current);
      } catch (error) {
        const wonByAnotherWriter = await this.verifyManagedPath(current, {
          expectedType: 'folder',
          allowMissing: true,
        });
        if (!wonByAnotherWriter) {
          throw new ManagedResourcePathError(`Could not create managed folder: ${current}`, {
            cause: error,
          });
        }
      }
      await this.verifyManagedPath(current, { expectedType: 'folder' });
    }
  }

  async createManagedFolderExclusive(folderPath: string, mode?: number): Promise<void> {
    const normalized = normalizeManagedPath(folderPath);
    const parent = normalized.slice(0, normalized.lastIndexOf('/'));
    if (parent) {
      await this.verifyManagedPath(parent, { expectedType: 'folder' });
    }
    if (await this.verifyManagedCollisionTarget(normalized)) {
      throw new ManagedResourceCollisionError(normalized);
    }
    try {
      if (mode !== undefined) {
        const desktop = this.getDesktopAdapter();
        if (!desktop) throw new ManagedResourcePathError('Exclusive managed writes require a filesystem-backed vault adapter');
        const absolute = this.resolveManagedDesktopPath(path.resolve(desktop.getBasePath()), normalized);
        await fs.mkdir(absolute, { mode: mode & 0o777 });
      } else {
        await this.adapter.mkdir(normalized);
      }
    } catch (error) {
      if (await this.verifyManagedCollisionTarget(normalized)) {
        throw new ManagedResourceCollisionError(normalized, { cause: error });
      }
      throw new ManagedResourcePathError(
        `Could not exclusively create managed folder: ${normalized}`,
        { cause: error },
      );
    }
    await this.verifyManagedPath(normalized, { expectedType: 'folder' });
  }

  private async verifyManagedCollisionTarget(resourcePath: string): Promise<boolean> {
    try {
      return await this.verifyManagedPath(resourcePath, {
        expectedType: 'folder',
        allowMissing: true,
      });
    } catch (folderError) {
      try {
        return await this.verifyManagedPath(resourcePath, {
          expectedType: 'file',
          allowMissing: true,
        });
      } catch {
        throw folderError;
      }
    }
  }

  async readManagedFile(filePath: string): Promise<string> {
    await this.verifyManagedPath(filePath, { expectedType: 'file' });
    try {
      return await this.adapter.read(filePath);
    } catch (error) {
      throw new ManagedResourcePathError(`Could not read managed resource: ${filePath}`, {
        cause: error,
      });
    }
  }

  async readManagedBinaryFile(filePath: string): Promise<ArrayBuffer> {
    await this.verifyManagedPath(filePath, { expectedType: 'file' });
    return this.adapter.readBinary(filePath);
  }

  async getManagedFileMode(filePath: string): Promise<number | undefined> {
    return this.getManagedMode(filePath, 'file');
  }

  async getManagedMode(filePath: string, expectedType: ManagedResourceType): Promise<number | undefined> {
    await this.verifyManagedPath(filePath, { expectedType });
    const desktop = this.getDesktopAdapter();
    if (!desktop || process.platform === 'win32') return undefined;
    const absolute = this.resolveManagedDesktopPath(path.resolve(desktop.getBasePath()), normalizeManagedPath(filePath));
    return (await fs.lstat(absolute)).mode & 0o777;
  }

  async setManagedDirectoryMode(directory: string, mode: number): Promise<void> {
    await this.verifyManagedPath(directory, { expectedType: 'folder' });
    const desktop = this.getDesktopAdapter();
    if (!desktop) throw new ManagedResourcePathError('Managed permissions require a filesystem-backed vault adapter');
    if (process.platform === 'win32') return;
    const absolute = this.resolveManagedDesktopPath(path.resolve(desktop.getBasePath()), normalizeManagedPath(directory));
    await fs.chmod(absolute, mode & 0o777);
  }

  async writeManagedBinaryFile(filePath: string, content: ArrayBuffer, mode?: number): Promise<void> {
    const desktop = this.getDesktopAdapter();
    if (!desktop) throw new ManagedResourcePathError('Exclusive managed writes require a filesystem-backed vault adapter');
    const normalized = normalizeManagedPath(filePath);
    const parent = normalized.slice(0, normalized.lastIndexOf('/'));
    await this.verifyManagedPath(parent, { expectedType: 'folder' });
    const target = this.resolveManagedDesktopPath(path.resolve(desktop.getBasePath()), normalized);
    let handle: Awaited<ReturnType<typeof fs.open>>;
    try {
      handle = await fs.open(target, 'wx');
    } catch (error) {
      if (isCollision(error)) throw new ManagedResourceCollisionError(normalized, { cause: error });
      throw new ManagedResourcePathError(`Could not create managed file: ${normalized}`, { cause: error });
    }
    let createdStat: Stats | undefined;
    try {
      createdStat = await handle.stat();
      await handle.writeFile(new Uint8Array(content));
      if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode & 0o777);
      await handle.close();
    } catch (error) {
      await handle.close().catch(() => undefined);
      const current = await fs.lstat(target).catch(() => null);
      if (createdStat && current?.isFile() && current.dev === createdStat.dev && current.ino === createdStat.ino) {
        await fs.unlink(target).catch(() => undefined);
      }
      throw new ManagedResourcePathError(`Could not write managed file: ${normalized}`, { cause: error });
    }
  }

  async writeManagedFile(filePath: string, content: string): Promise<void> {
    const normalized = normalizeManagedPath(filePath);
    const parent = normalized.slice(0, normalized.lastIndexOf('/'));
    await this.verifyManagedPath(parent, { expectedType: 'folder' });
    const exists = await this.verifyManagedPath(normalized, { expectedType: 'file', allowMissing: true });
    try {
      const desktop = this.getDesktopAdapter();
      const mode = exists && desktop
        ? (await fs.lstat(path.join(desktop.getBasePath(), ...normalized.split('/')))).mode
        : undefined;
      await this.#writeFileAtomically(normalized, content, mode);
    } catch (error) {
      throw new ManagedResourcePathError(`Could not write managed resource: ${normalized}`, {
        cause: error,
      });
    }
  }

  async listManagedFolder(folderPath: string): Promise<{ files: string[]; folders: string[] }> {
    const normalized = normalizeManagedPath(folderPath);
    await this.verifyManagedPath(normalized, { expectedType: 'folder' });
    let listing;
    try {
      listing = await this.adapter.list(normalized);
    } catch (error) {
      throw new ManagedResourcePathError(`Could not list managed resource: ${normalized}`, {
        cause: error,
      });
    }
    return { files: [...listing.files], folders: [...listing.folders] };
  }

  async listManagedFolderContents(folderPath: string): Promise<ManagedFolderContents> {
    const normalized = normalizeManagedPath(folderPath);
    await this.verifyManagedPath(normalized, { expectedType: 'folder' });
    const desktop = this.getDesktopAdapter();
    if (!desktop) {
      const listing = await this.listManagedFolder(normalized);
      return { ...listing, symlinks: [] };
    }

    const basePath = path.resolve(desktop.getBasePath());
    const absolute = this.resolveManagedDesktopPath(basePath, normalized);
    let entries;
    try {
      entries = await fs.readdir(absolute, { withFileTypes: true });
    } catch (error) {
      throw new ManagedResourcePathError(`Could not list managed resource: ${normalized}`, {
        cause: error,
      });
    }

    const contents: ManagedFolderContents = { files: [], folders: [], symlinks: [] };
    for (const entry of entries) {
      const entryPath = `${normalized}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const entryAbsolute = path.join(absolute, entry.name);
        const rawTarget = await fs.readlink(entryAbsolute);
        const resolvedTarget = path.resolve(path.dirname(entryAbsolute), rawTarget);
        const relativeTarget = path.relative(basePath, resolvedTarget);
        const targetInsideVault = relativeTarget !== '..'
          && !relativeTarget.startsWith(`..${path.sep}`)
          && !path.isAbsolute(relativeTarget);
        const broken = await fs.stat(entryAbsolute).then(() => false, () => true);
        contents.symlinks.push({
          path: entryPath,
          target: targetInsideVault
            ? relativeTarget.split(path.sep).join('/')
            : resolvedTarget,
          targetInsideVault,
          broken,
        });
      } else if (entry.isDirectory()) {
        contents.folders.push(entryPath);
      } else if (entry.isFile()) {
        contents.files.push(entryPath);
      }
    }
    contents.files.sort();
    contents.folders.sort();
    contents.symlinks.sort((left, right) => left.path.localeCompare(right.path));
    return contents;
  }

  async removeManagedFile(filePath: string): Promise<void> {
    if (!await this.verifyManagedPath(filePath, { expectedType: 'file', allowMissing: true })) return;
    try {
      await this.adapter.remove(filePath);
    } catch (error) {
      throw new ManagedResourcePathError(`Could not remove managed resource: ${filePath}`, {
        cause: error,
      });
    }
  }

  async removeManagedFolderIfEmpty(folderPath: string): Promise<void> {
    if (!await this.verifyManagedPath(folderPath, { expectedType: 'folder', allowMissing: true })) return;
    try {
      // Desktop Obsidian can implement rmdir(false) with rm, which rejects even empty directories.
      const desktop = this.getDesktopAdapter();
      if (desktop) {
        await fs.rmdir(this.resolveManagedDesktopPath(path.resolve(desktop.getBasePath()), folderPath));
      } else {
        await this.adapter.rmdir(folderPath, false);
      }
    } catch (error) {
      throw new ManagedResourcePathError(`Could not remove managed folder: ${folderPath}`, {
        cause: error,
      });
    }
  }

  async relocateManagedPackageNoReplace(sourcePath: string, targetPath: string): Promise<void> {
    const source = normalizeManagedPath(sourcePath);
    const target = normalizeManagedPath(targetPath);
    await this.verifyManagedPath(source, { expectedType: 'folder' });
    const moved: Array<{ source: string; target: string }> = [];
    let targetClaimed = false;

    try {
      await this.createManagedFolderExclusive(target);
      targetClaimed = true;
      const listing = await this.listManagedFolder(source);
      const entries = [...listing.folders, ...listing.files]
        .sort((left, right) => {
          const leftSkill = path.posix.basename(left) === 'SKILL.md';
          const rightSkill = path.posix.basename(right) === 'SKILL.md';
          if (leftSkill !== rightSkill) return leftSkill ? 1 : -1;
          return left.localeCompare(right);
        });

      for (const entry of entries) {
        if (path.posix.dirname(entry) !== source) {
          throw new ManagedResourcePathError(`Package listing escaped its directory: ${source}`);
        }
        const destination = `${target}/${path.posix.basename(entry)}`;
        if (await this.adapter.exists(destination)) {
          throw new ManagedResourceCollisionError(destination);
        }
        await this.moveManagedEntryNoReplace(entry, destination);
        moved.push({ source: entry, target: destination });
      }
      await this.removeManagedFolderIfEmpty(source);
    } catch (error) {
      const rollbackErrors: Error[] = [];
      for (const entry of [...moved].reverse()) {
        try {
          if (await this.adapter.exists(entry.target)) {
            await this.moveManagedEntryNoReplace(entry.target, entry.source);
          }
        } catch (rollbackError) {
          rollbackErrors.push(toError(rollbackError));
        }
      }
      if (targetClaimed) {
        try {
          await this.removeManagedFolderIfEmpty(target);
        } catch (rollbackError) {
          rollbackErrors.push(toError(rollbackError));
        }
      }
      const collision = rollbackErrors.length === 0
        ? findFullyRolledBackCollision(error)
        : null;
      if (collision) {
        throw collision;
      }
      throw new ManagedResourceRelocationError(source, target, error, rollbackErrors);
    }
  }

  private async moveManagedEntryNoReplace(sourcePath: string, targetPath: string): Promise<void> {
    const source = normalizeManagedPath(sourcePath);
    const target = normalizeManagedPath(targetPath);
    const desktopAdapter = this.getDesktopAdapter();
    if (!desktopAdapter) {
      throw new ManagedResourcePathError(
        'Exclusive managed relocation requires a filesystem-backed vault adapter',
      );
    }

    const basePath = path.resolve(desktopAdapter.getBasePath());
    const sourceAbsolute = this.resolveManagedDesktopPath(basePath, source);
    const targetAbsolute = this.resolveManagedDesktopPath(basePath, target);
    let stat: Awaited<ReturnType<typeof fs.lstat>>;
    try {
      stat = await fs.lstat(sourceAbsolute);
    } catch (error) {
      throw new ManagedResourcePathError(`Could not inspect managed resource: ${source}`, {
        cause: error,
      });
    }
    if (stat.isSymbolicLink()) {
      throw new ManagedResourcePathError(`Managed resource must not be a symlink: ${source}`);
    }

    try {
      if (stat.isFile()) {
        await fs.link(sourceAbsolute, targetAbsolute);
        await fs.unlink(sourceAbsolute);
        return;
      }
      if (!stat.isDirectory()) {
        throw new ManagedResourcePathError(
          `Managed resource must be a regular file or folder: ${source}`,
        );
      }
      await this.moveManagedDirectoryNoReplace(
        source,
        target,
        sourceAbsolute,
        targetAbsolute,
      );
    } catch (error) {
      if (isCollision(error)) {
        throw new ManagedResourceCollisionError(target, { cause: error });
      }
      throw error;
    }
  }

  private async moveManagedDirectoryNoReplace(
    source: string,
    target: string,
    sourceAbsolute: string,
    targetAbsolute: string,
  ): Promise<void> {
    try {
      await fs.mkdir(targetAbsolute);
    } catch (error) {
      if (isCollision(error)) {
        throw new ManagedResourceCollisionError(target, { cause: error });
      }
      throw error;
    }

    const moved: Array<{ source: string; target: string }> = [];
    try {
      const entries = await fs.readdir(sourceAbsolute);
      for (const name of entries.sort((left, right) => left.localeCompare(right))) {
        const childSource = `${source}/${name}`;
        const childTarget = `${target}/${name}`;
        await this.moveManagedEntryNoReplace(childSource, childTarget);
        moved.push({ source: childSource, target: childTarget });
      }
      await fs.rmdir(sourceAbsolute);
    } catch (error) {
      const rollbackErrors: Error[] = [];
      for (const entry of [...moved].reverse()) {
        try {
          await this.moveManagedEntryNoReplace(entry.target, entry.source);
        } catch (rollbackError) {
          rollbackErrors.push(toError(rollbackError));
        }
      }
      try {
        await fs.rmdir(targetAbsolute);
      } catch (rollbackError) {
        rollbackErrors.push(toError(rollbackError));
      }
      throw new ManagedResourceRelocationError(source, target, error, rollbackErrors);
    }

  }

  private resolveManagedDesktopPath(basePath: string, resourcePath: string): string {
    const candidate = path.resolve(basePath, ...resourcePath.split('/'));
    const relative = path.relative(basePath, candidate);
    if (
      relative === '..'
      || relative.startsWith(`..${path.sep}`)
      || path.isAbsolute(relative)
    ) {
      throw new ManagedResourcePathError('Managed path escapes the vault root');
    }
    return candidate;
  }

  async trash(resourcePath: string): Promise<void> {
    const normalized = normalizeManagedPath(resourcePath);
    try {
      if (!await this.adapter.exists(normalized)) return;
      if (!await this.adapter.trashSystem(normalized)) {
        await this.adapter.trashLocal(normalized);
      }
    } catch (error) {
      throw new ManagedResourcePathError(`Could not trash managed resource: ${normalized}`, {
        cause: error,
      });
    }
  }

  async stat(path: string): Promise<{ mtime: number; size: number } | null> {
    try {
      const stat = await this.app.vault.adapter.stat(path);
      if (!stat) return null;
      return { mtime: stat.mtime, size: stat.size };
    } catch {
      return null;
    }
  }
}
