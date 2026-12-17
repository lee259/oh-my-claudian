import { requestUrl } from 'obsidian';

import type { ManagedCommandRunner } from '../../process/ManagedCommandRunner';
import type { CliVersionInfo } from './CliProviderMetadata';
import { probeCliVersion } from './localCliVersion';

export * from './localCliVersion';

/**
 * Fetch the latest version of an npm package from the registry.
 * Uses Obsidian's request API so the request follows the host's network policy.
 */
export async function fetchLatestNpmVersion(packageName: string): Promise<string | null> {
  const url = `https://registry.npmjs.org/${packageName}/latest`;
  let timeoutId: number | undefined;
  try {
    const response = await Promise.race([
      requestUrl({ url, method: 'GET', throw: false }),
      new Promise<never>((_resolve, reject) => {
        timeoutId = window.setTimeout(() => reject(new Error('Request timed out')), 10_000);
      }),
    ]);
    if (response.status < 200 || response.status >= 300) return null;
    const data: unknown = response.json;
    if (typeof data !== 'object' || data === null || !('version' in data)) return null;
    return typeof data.version === 'string' ? data.version : null;
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
}

/**
 * Complete version info for a CLI: local probe + remote latest.
 */
export async function resolveCliVersionInfo(
  command: string | null,
  metadata: {
    binaryName: string;
    npmPackage?: string;
    latestVersionNpmPackagesByMajor?: Readonly<Record<number, string>>;
  },
  runner?: ManagedCommandRunner,
  env?: Record<string, string>,
): Promise<CliVersionInfo> {
  // Always probe, even when command is null — the probe's fallback chain
  // (findCliBinaryPath from env PATH + shell fallback with binaryName) can
  // locate the CLI even when the resolver returned null (e.g. stale fnm
  // multishell path in the cache resolved to a now-nonexistent file).
  const probe = await probeCliVersion(command, runner, env, metadata.binaryName);

  let latestVersion: string | null = null;
  const majorVersion = probe.version?.match(/^(\d+)\./u)?.[1];
  const versionPackage = majorVersion
    ? metadata.latestVersionNpmPackagesByMajor?.[Number(majorVersion)] ?? metadata.npmPackage
    : metadata.npmPackage;
  if (versionPackage) {
    latestVersion = await fetchLatestNpmVersion(versionPackage);
  }

  return {
    version: probe.version,
    latestVersion,
    error: probe.error,
    installedButBroken: probe.installedButBroken,
  };
}
