import { runProcessProbe } from '@/core/process/ProcessProbe';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';
import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { supportsAntigravityCheckpoints } from '../capabilities';
import { ANTIGRAVITY_PROVIDER_ID, getAntigravityProviderSettings } from '../settings';
import { buildAntigravityRuntimeEnv } from './AntigravityRuntimeEnvironment';

export class AntigravityCLIResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'agy',
    getSettingsProjection: (settings) => {
      const providerSettings = getAntigravityProviderSettings(settings);
      return {
        cliPathsByHost: providerSettings.cliPathsByHost,
        environmentText: getRuntimeEnvironmentText(settings, ANTIGRAVITY_PROVIDER_ID),
        legacyCliPath: providerSettings.cliPath,
      };
    },
    providerId: ANTIGRAVITY_PROVIDER_ID,
  });

  resolveFromSettings(settings: Record<string, unknown>): string | null {
    return this.resolver.resolveFromSettings(settings);
  }

  reset(): void {
    this.resolver.reset();
  }
}

/** Hydrated conversations can predate the installed CLI. Never trust a previous machine's version. */
export async function detectAntigravityCheckpoints(settings: Record<string, unknown>, cwd: string): Promise<boolean> {
  if (!getAntigravityProviderSettings(settings).enabled) return false;
  const command = new AntigravityCLIResolver().resolveFromSettings(settings);
  if (!command) return false;
  const env = buildAntigravityRuntimeEnv(getRuntimeEnvironmentText(settings, ANTIGRAVITY_PROVIDER_ID), command);
  const version = await runProcessProbe({ command, args: ['--version'], cwd, env }, 2000);
  return supportsAntigravityCheckpoints(version);
}
