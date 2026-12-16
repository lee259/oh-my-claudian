import type { App, TFile } from 'obsidian';
import { TFolder } from 'obsidian';

export interface VaultFileCacheOptions {
  onLoadError?: (error: unknown) => void;
}

export function collectFolderRecencies(files: readonly TFile[]): ReadonlyMap<string, number> {
  const recencies = new Map<string, number>();
  for (const file of files) {
    const separator = file.path.lastIndexOf('/');
    if (separator < 0) continue;
    const folder = file.path.slice(0, separator);
    const { mtime } = file.stat;
    if (mtime > (recencies.get(folder) ?? 0)) recencies.set(folder, mtime);
  }

  // Propagate the newest timestamp per folder. A newer ancestor carries its own maximum upward.
  for (const [folder, mtime] of recencies) {
    let path = folder;
    let separator = path.lastIndexOf('/');
    while (separator >= 0) {
      path = path.slice(0, separator);
      if ((recencies.get(path) ?? 0) >= mtime) break;
      recencies.set(path, mtime);
      separator = path.lastIndexOf('/');
    }
  }
  return recencies;
}

export class VaultFileCache {
  private cachedFiles: TFile[] = [];
  private dirty = true;
  private isInitialized = false;
  private folderRecencies: ReadonlyMap<string, number> | null = null;

  constructor(
    private app: App,
    private options: VaultFileCacheOptions = {}
  ) {}

  initializeInBackground(): void {
    if (this.isInitialized) return;

    window.setTimeout(() => {
      if (this.isInitialized) return;
      this.tryRefreshFiles();
    }, 0);
  }

  markDirty(): void {
    this.dirty = true;
    this.folderRecencies = null;
  }

  getFolderRecencies(): ReadonlyMap<string, number> {
    const files = this.getFiles();
    if (this.folderRecencies) return this.folderRecencies;
    this.folderRecencies = collectFolderRecencies(files);
    return this.folderRecencies;
  }

  getFiles(): TFile[] {
    if (this.dirty || !this.isInitialized) {
      this.tryRefreshFiles();
    }
    return this.cachedFiles;
  }

  private tryRefreshFiles(): void {
    try {
      this.cachedFiles = this.app.vault.getFiles();
      this.folderRecencies = null;
      this.dirty = false;
    } catch (error) {
      this.options.onLoadError?.(error);
      // Keep the previous files and retry on the next read.
    } finally {
      this.isInitialized = true;
    }
  }
}

function isVisibleFolder(folder: TFolder): boolean {
  const normalizedPath = folder.path
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!normalizedPath) return false;
  return !normalizedPath.split('/').some(segment => segment.startsWith('.'));
}

export class VaultFolderCache {
  private cachedFolders: TFolder[] = [];
  private dirty = true;
  private isInitialized = false;

  constructor(private app: App) {}

  initializeInBackground(): void {
    if (this.isInitialized) return;

    window.setTimeout(() => {
      if (this.isInitialized) return;
      this.tryRefreshFolders();
    }, 0);
  }

  markDirty(): void {
    this.dirty = true;
  }

  getFolders(): TFolder[] {
    if (this.dirty || !this.isInitialized) {
      this.tryRefreshFolders();
    }
    return this.cachedFolders;
  }

  private tryRefreshFolders(): void {
    try {
      this.cachedFolders = this.loadFolders();
      this.dirty = false;
    } catch {
      // Obsidian renames TFolder objects in place. Keep valid entries while the reload is pending.
      if (!this.cachedFolders.every(isVisibleFolder)) {
        this.cachedFolders = this.cachedFolders.filter(isVisibleFolder);
      }
    } finally {
      this.isInitialized = true;
    }
  }

  private loadFolders(): TFolder[] {
    return this.app.vault
      .getAllLoadedFiles()
      .filter((file): file is TFolder => file instanceof TFolder && isVisibleFolder(file));
  }
}
