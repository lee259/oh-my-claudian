import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import { getProviderAdditionalArguments } from '@/core/providers/ProviderAdditionalArguments';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ClaudianSettings } from '@/core/types/settings';

import type { ColdStartQueryConfig } from '../runtime/claudeColdStartQuery';
import type { ClaudeQuerySettings } from '../runtime/ClaudeQueryOptionsBuilder';
import { getClaudeProviderSettings } from '../settings';

export function projectClaudeQuerySettings(settings: ClaudianSettings): ClaudeQuerySettings {
  const { mediaFolder, systemPrompt, userName, permissionMode, model, effortLevel } = settings;
  const { loadUserSettings, safeMode, enableChrome, promptSuggestions, agentProgressSummaries } =
    getClaudeProviderSettings(settings);
  return {
    mediaFolder, systemPrompt, userName, permissionMode, model, effortLevel,
    additionalArguments: getProviderAdditionalArguments(settings, 'claude'),
    claude: { loadUserSettings, safeMode, enableChrome, promptSuggestions, agentProgressSummaries },
  };
}

export function createClaudeColdStartInputs(
  plugin: ProviderHost,
  snapshot?: Record<string, unknown>,
): Pick<ColdStartQueryConfig, 'launch' | 'defaults'> {
  return {
    launch: createProviderLaunchHost(plugin, 'claude'),
    get defaults() {
      const settings = snapshot ?? ProviderSettingsCoordinator.getProviderSettingsSnapshot(plugin.settings, 'claude');
      const { safeMode, loadUserSettings } = getClaudeProviderSettings(settings);
      return { model: settings.model as string, effortLevel: settings.effortLevel, safeMode, loadUserSettings };
    },
  };
}
