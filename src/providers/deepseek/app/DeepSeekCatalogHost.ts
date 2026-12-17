import type { ProviderHost } from '@/core/providers/ProviderHost';

import type { DeepSeekCatalogHost } from '../runtime/DeepSeekModels';
import { getDeepSeekProviderSettings, updateDeepSeekProviderSettings } from '../settings';

export function createDeepSeekCatalogHost(host: ProviderHost): DeepSeekCatalogHost {
  return {
    commit: propose => host.mutateSettings(settings => {
      const { discoveredModels, visibleModels } = getDeepSeekProviderSettings(settings);
      updateDeepSeekProviderSettings(settings, { discoveredModels: propose(discoveredModels, visibleModels) });
    }),
  };
}
