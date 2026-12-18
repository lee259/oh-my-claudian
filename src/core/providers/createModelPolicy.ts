import { resolvePermissionModePolicy } from './permissionModes';
import type { ProviderChatUIConfig, ProviderModelPolicy } from './types';

/** Capture the provider's rules once at registration. No renderer or metadata preparation hooks escape. */
export function createModelPolicy(config: ProviderChatUIConfig): ProviderModelPolicy {
  return {
    getModelOptions: config.getModelOptions.bind(config),
    getDefaultModel: config.getDefaultModel?.bind(config),
    ownsModel: config.ownsModel.bind(config),
    isAdaptiveReasoningModel: config.isAdaptiveReasoningModel.bind(config),
    getReasoningOptions: config.getReasoningOptions.bind(config),
    getDefaultReasoningValue: config.getDefaultReasoningValue.bind(config),
    isDefaultModel: config.isDefaultModel.bind(config),
    applyModelDefaults: config.applyModelDefaults.bind(config),
    applyTitleGenerationModelSelection: config.applyTitleGenerationModelSelection?.bind(config),
    applyModelProjectionDefaults: config.applyModelProjectionDefaults?.bind(config),
    normalizeModelVariant: config.normalizeModelVariant.bind(config),
    normalizeAvailableModelSelection: config.normalizeAvailableModelSelection?.bind(config),
    getCustomModelIds: config.getCustomModelIds.bind(config),
    resolvePermissionMode: config.resolvePermissionMode?.bind(config),
    getPermissionPolicy: settings => resolvePermissionModePolicy(config, settings),
    getServiceTierPolicy(settings) {
      const tier = config.getServiceTierToggle?.(settings);
      return tier ? { defaultValue: tier.options[0]?.value, selectedValue: tier.selectedValue } : null;
    },
  };
}
