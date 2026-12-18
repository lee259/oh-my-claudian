import { getVaultPath } from '@/utils/path';

import type { ProviderWorkerHost } from './createProviderWorkerHost';
import { getProviderAdditionalArguments } from './ProviderAdditionalArguments';
import { getProviderConfig } from './providerConfig';
import type { ProviderHost } from './ProviderHost';
import type { ProviderLaunchHost } from './ProviderRuntimeHost';
import type { ProviderId } from './types';

/** Bind the provider identity at composition. No app, storage, or settings writer crosses this seam. */
export function createProviderLaunchHost(
  source: ProviderWorkerHost | Pick<ProviderHost, 'app' | 'settings' | 'manifest' | 'getActiveEnvironmentVariables' | 'getResolvedProviderCliPath'>,
  id: ProviderId,
): ProviderLaunchHost {
  return {
    get config() { return structuredClone(getProviderConfig(source.settings, id)); },
    get environmentText() { return source.getActiveEnvironmentVariables(id); },
    get additionalArguments() { return getProviderAdditionalArguments(source.settings, id); },
    get clientVersion() { return source.manifest?.version; },
    get vaultPath() { return 'app' in source ? getVaultPath(source.app) : source.vaultPath ?? null; },
    get workingDirectory() { return this.vaultPath ?? process.cwd(); },
    resolveCliPath: context => source.getResolvedProviderCliPath(id, context),
  };
}
