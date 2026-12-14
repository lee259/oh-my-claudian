import * as path from 'path';

import { runProcessProbe } from '@/core/process/ProcessProbe';

// Store runtimes can move between volumes and change directory on each update.
export async function getCodexPackageLocations(kind: 'desktop' | 'workspace'): Promise<string[]> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return [];
  const { name, publisher } = kind === 'desktop'
    ? { name: 'OpenAI.Codex', publisher: '2p2nqsd0c76g0' }
    : { name: 'OpenAI.CodexPrimaryRuntime*', publisher: '3k8sg7r9htsxt' };
  const output = await runProcessProbe({
    command: path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    cwd: systemRoot,
    env: process.env,
    args: ['-NoProfile', '-NonInteractive', '-Command', [
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
      `Get-AppxPackage -Name '${name}'`,
      `| Where-Object PublisherId -eq '${publisher}'`,
      '| Sort-Object { [version]$_.Version } -Descending',
      '| Select-Object -ExpandProperty InstallLocation',
    ].join(' ')],
  });
  // Only inspect local drive paths, never UNC shares or device paths.
  return (output ?? '').split(/\r?\n/).filter(location => /^[a-z]:\\/i.test(location));
}
