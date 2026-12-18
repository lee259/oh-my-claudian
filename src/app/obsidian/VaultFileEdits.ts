import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

import { type App, MarkdownView, TFile } from 'obsidian';

import { type FileEditSnapshot, type FileEditVault, MAX_EDIT_BYTES } from '@/core/obsidian/FileEditVault';
import { getVaultPath } from '@/utils/path';

function conflict(): never {
  throw new Error('Cannot verify file edit');
}

export class VaultFileEdits implements FileEditVault {
  constructor(private readonly app: App) {}

  resolve(raw: string): string | null {
    const root = getVaultPath(this.app);
    if (!root || !raw || raw.trim() !== raw || (sep === '/' && raw.includes('\\'))
        || raw.split(/[\\/]/).some(part => part === '..' || part === '.')) return null;
    const path = (isAbsolute(raw) ? relative(root, raw) : raw).split(sep).join('/');
    if (isAbsolute(path) || path.includes(':') || path.split('/').some(part =>
      !part || part.startsWith('.') || part.endsWith('.') || part.trim() !== part
      || Array.from(part).some(c => c.charCodeAt(0) < 32))) return null;
    return path;
  }

  private target(path: string): TFile {
    if (this.resolve(path) !== path) conflict();
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile) || file.path !== path) conflict();
    return file;
  }

  private version(path: string, file: TFile): string {
    if (this.target(path) !== file) conflict();
    const root = getVaultPath(this.app) ?? conflict();
    const disk = join(root, path);
    if (realpathSync(disk) !== join(realpathSync(root), path)) conflict();
    const stat = lstatSync(disk, { bigint: true });
    if (!stat.isFile() || Number(stat.nlink) !== 1 || Number(stat.size) > MAX_EDIT_BYTES) conflict();
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  async read(path: string): Promise<FileEditSnapshot> {
    const file = this.target(path);
    const version = this.version(path, file);
    const bytes = Buffer.from(await this.app.vault.readBinary(file));
    if (version !== this.version(path, file) || bytes.length > MAX_EDIT_BYTES || bytes.includes(0)) conflict();
    const text = bytes.toString('utf8');
    if (!Buffer.from(text).equals(bytes)) conflict();
    return { text, version };
  }

  async restore(path: string, expected: FileEditSnapshot, original: string, valid: () => boolean): Promise<void> {
    const file = this.target(path);
    if (!valid() || this.version(path, file) !== expected.version) conflict();
    await this.app.vault.process(file, current => {
      if (!valid() || current !== expected.text || this.version(path, file) !== expected.version) conflict();
      for (const { view } of this.app.workspace.getLeavesOfType('markdown')) {
        if (view instanceof MarkdownView && view.file?.path === path
            && view.editor.getValue() !== current.replace(/\r\n/g, '\n')) conflict();
      }
      return original;
    });
  }
}
