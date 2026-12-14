import { basename, dirname, isAbsolute, join, relative } from 'node:path';

import { runProcessProbe } from '../process/ProcessProbe';

export type ObsidianCliStatus = 'ready' | 'unavailable' | 'mismatch';

/** Only probe the host's launcher. Provider PATH may contain a vault-controlled executable. */
export function getBundledObsidianCli(): string | null {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (!resources || !isAbsolute(resources)) return null;
  const directory = dirname(resources);
  if (process.platform === 'darwin') return join(directory, 'MacOS', 'obsidian-cli');
  if (process.platform === 'win32') return join(directory, 'Obsidian.com');
  return join(directory, 'obsidian-cli');
}

export async function checkObsidianCli(
  command: string | null, vaultPath: string | null, signal: AbortSignal,
): Promise<ObsidianCliStatus> {
  if (!command || !vaultPath || !isAbsolute(vaultPath) || !basename(vaultPath) || signal.aborted) {
    return 'unavailable';
  }
  const output = await runProcessProbe({
    command, args: [`vault=${basename(vaultPath)}`, 'vault', 'info=path'],
    directSpawn: true, cwd: vaultPath, env: process.env, signal,
  }, 5000);
  // The CLI can return diagnostics with exit code zero. Only a matching path proves readiness.
  const result = output?.replace(/\r?\n$/, '');
  if (!result || /[\r\n]/.test(result) || !isAbsolute(result)) return 'unavailable';
  return relative(vaultPath, result) === '' ? 'ready' : 'mismatch';
}
