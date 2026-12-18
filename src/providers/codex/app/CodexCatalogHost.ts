import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';

import type { CodexCatalogHost, CodexCatalogStateView } from '../runtime/CodexModelCatalogCoordinator';
import type { CodexDiscoveryHost } from '../runtime/CodexModelDiscoveryService';
import { getCodexProviderSettings, updateCodexProviderSettings } from '../settings';

export function createCodexDiscoveryHost(plugin: ProviderHost): CodexDiscoveryHost {
  return {
    launch: createProviderLaunchHost(plugin, 'codex'),
    get enabled() { return getCodexProviderSettings(plugin.settings).enabled; },
  };
}

function readCatalog(settings: Record<string, unknown>): CodexCatalogStateView {
  const { enabled, discoveredModels, visibleModels, catalogFingerprint, catalogTimestamp } = getCodexProviderSettings(settings);
  return { enabled, discoveredModels, visibleModels, catalogFingerprint, catalogTimestamp };
}

export function createCodexCatalogHost(plugin: ProviderHost): CodexCatalogHost {
  const launch = createProviderLaunchHost(plugin, 'codex');
  return {
    get current() { return readCatalog(plugin.settings); },
    get launch(): CodexCatalogHost['launch'] {
      return {
        config: launch.config,
        vaultPath: launch.vaultPath,
        environmentText: getRuntimeEnvironmentText(plugin.settings, 'codex'),
        resolveCliPath: context => launch.resolveCliPath(context),
      };
    },
    notify: () => plugin.notifyProviderChatOptionsChanged('codex'),
    async commit(propose) {
      let selectionChanged = false;
      await plugin.mutateSettingsConditionally(async settings => {
        const patch = await propose(readCatalog(settings));
        if (patch === false) return false;
        if (patch) {
          const { discoveredModels, visibleModels, catalogFingerprint, catalogTimestamp } = patch;
          updateCodexProviderSettings(settings, {
            discoveredModels, visibleModels, catalogFingerprint, catalogTimestamp,
          });
        }
        selectionChanged = ProviderSettingsCoordinator.normalizeAllModelVariants(settings);
        return !!patch || selectionChanged;
      });
      return selectionChanged;
    },
  };
}
