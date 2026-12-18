import { runProcessProbe } from '@/core/process/ProcessProbe';
import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';
import { supportsAntigravityCheckpoints } from '../capabilities';
import { ANTIGRAVITY_PROVIDER_ID } from '../settings';
import { buildAntigravityRuntimeEnv } from './AntigravityRuntimeEnvironment';

export class AntigravityCLIResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'agy',
    providerId: ANTIGRAVITY_PROVIDER_ID,
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    return this.resolver.resolve(inputs);
  }

  reset(): void {
    this.resolver.reset();
  }
}

/** Hydrated conversations can predate the installed CLI. Never trust a previous machine's version. */
export async function detectAntigravityCheckpoints(inputs: ProviderCliSettingsProjection, cwd: string): Promise<boolean> {
  const command = new AntigravityCLIResolver().resolveFromInputs(inputs);
  if (!command) return false;
  const env = buildAntigravityRuntimeEnv(inputs.environmentText, command);
  const version = await runProcessProbe({ command, args: ['--version'], cwd, env }, 2000);
  return supportsAntigravityCheckpoints(version);
}
