import { probeCliVersion } from '@/core/providers/cli/localCliVersion';

export type OpencodeNativeVersion = 1 | 2;

export function parseOpencodeNativeVersion(version: string | undefined | null): OpencodeNativeVersion | undefined {
  if (!version) return undefined;
  const major = Number(version.match(/^(\d+)\./u)?.[1]);
  if (major === 1 || major === 2) return major;
  throw new Error(`Unsupported OpenCode version: ${version}. Use OpenCode v1 or v2.`);
}

export async function detectOpencodeNativeVersion(
  cliPath: string,
  environment: NodeJS.ProcessEnv,
): Promise<OpencodeNativeVersion | undefined> {
  return (await detectOpencodeVersion(cliPath, environment)).major;
}

export async function detectOpencodeVersion(cliPath: string, environment: NodeJS.ProcessEnv) {
  const installation = await probeCliVersion(
    cliPath,
    undefined,
    environment as Record<string, string>,
    'opencode',
  );
  if (installation.installedButBroken || installation.error) {
    throw new Error('Could not determine the OpenCode version. Check the CLI path and installation.');
  }
  return { major: parseOpencodeNativeVersion(installation.version), version: installation.version ?? undefined };
}

export function assertOpencodeSessionCompatibility(
  storedVersion: OpencodeNativeVersion | undefined,
  runtimeVersion: OpencodeNativeVersion | undefined,
): void {
  if (storedVersion === 2 && runtimeVersion !== 2) {
    throw new Error('This conversation requires OpenCode v2. Update OpenCode to resume or fork it.');
  }
}
