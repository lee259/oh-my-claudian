import { getRuntimeEnvironmentText } from '../providerEnvironment';
import type { ProviderId } from '../types';
import type { ProviderCliSettingsProjection } from './CachedProviderCliResolver';

/** Provider decoders own legacy path migration. Never spread the decoded configuration here. */
export function projectCliInputs(
  settings: Record<string, unknown>,
  id: ProviderId,
  config: { cliPath: string; cliPathsByHost: Readonly<Record<string, string>> },
): ProviderCliSettingsProjection {
  return {
    cliPathsByHost: { ...config.cliPathsByHost },
    legacyCliPath: config.cliPath,
    environmentText: getRuntimeEnvironmentText(settings, id),
  };
}
