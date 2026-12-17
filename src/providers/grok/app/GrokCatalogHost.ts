import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderHost } from '@/core/providers/ProviderHost';

import { computeGrokEnvironmentHash } from '../env/GrokSettingsReconciler';
import type { GrokCatalogHost } from '../runtime/GrokModelCatalogCoordinator';
import type { GrokDiscoveryHost } from '../runtime/GrokModelCatalogService';
import { getGrokProviderSettings, updateCurrentGrokCatalog } from '../settings';

export function createGrokDiscoveryHost(plugin: ProviderHost): GrokDiscoveryHost {
  const launch = createProviderLaunchHost(plugin, 'grok');
  return {
    get enabled() { return getGrokProviderSettings(plugin.settings).enabled; },
    get clientVersion() { return launch.clientVersion; },
    get workingDirectory() { return launch.workingDirectory; },
    get environmentText() { return getRuntimeEnvironmentText(plugin.settings, 'grok'); },
    resolveCliPath: context => launch.resolveCliPath(context),
  };
}

function readCatalog(settings: Record<string, unknown>) {
  const { enabled, visibleModels, currentCatalog } = getGrokProviderSettings(settings);
  return { enabled, visibleModels, currentCatalog };
}

export function createGrokCatalogHost(plugin: ProviderHost): GrokCatalogHost {
  return {
    get current() { return readCatalog(plugin.settings); },
    get contextKey() { return computeGrokEnvironmentHash(plugin.settings); },
    notify: () => plugin.notifyProviderChatOptionsChanged('grok'),
    commit: propose => plugin.mutateSettingsConditionally(settings => {
      const snapshot = propose(readCatalog(settings), computeGrokEnvironmentHash(settings));
      if (!snapshot) return false;
      updateCurrentGrokCatalog(settings, snapshot);
      return true;
    }),
  };
}
