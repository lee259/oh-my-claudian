import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import type { ProviderHost } from '@/core/providers/ProviderHost';

import type { ClaudeCatalogHost } from '../runtime/ClaudeModelCatalog';
import { getClaudeProviderSettings, updateClaudeProviderSettings } from '../settings';

export function createClaudeCatalogHost(plugin: ProviderHost): ClaudeCatalogHost {
  const launch = createProviderLaunchHost(plugin, 'claude');
  return {
    get enabled() { return getClaudeProviderSettings(plugin.settings).enabled; },
    get loadUserSettings() { return getClaudeProviderSettings(plugin.settings).loadUserSettings; },
    get vaultPath() { return launch.vaultPath; },
    get environmentText() { return launch.environmentText; },
    resolveCliPath: context => launch.resolveCliPath(context),
    commit: (models, isCurrent) => plugin.mutateSettingsConditionally(settings => {
      if (!isCurrent() || !getClaudeProviderSettings(settings).enabled) return false;
      updateClaudeProviderSettings(settings, { discoveredModels: models });
      return true;
    }),
    notify: () => plugin.notifyProviderChatOptionsChanged('claude'),
  };
}
