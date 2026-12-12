import { resolveProviderCustomContextLimit } from '../../../core/providers/modelSelection';
import {
  DEFAULT_REASONING_VALUE,
  formatReasoningValueLabel,
} from '../../../core/providers/reasoning';
import type {
  ProviderChatUIConfig,
  ProviderPermissionModeOption,
  ProviderPermissionModeToggleConfig,
  ProviderReasoningOption,
  ProviderServiceTierToggleConfig,
  ProviderUIOption,
} from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { OPENAI_PROVIDER_ICON } from '../../../shared/icons';
import { getCodexModelOptions } from '../modelOptions';
import {
  CODEX_DEFAULT_SERVICE_TIER,
  CODEX_FALLBACK_REASONING_EFFORT_VALUES,
  findCodexModel,
  getCodexDefaultReasoningEffort,
  getCodexFastServiceTier,
  getCodexFastServiceTierForModelId,
  getCodexReasoningEffortOptions,
  getDefaultCodexModel,
  isCodexModelAvailable,
  resolveCodexModelServiceTier,
} from '../models';
import {
  isCodexModelSelectionId,
  looksLikeCodexModel,
  toCodexRuntimeModelId,
} from '../modelSelection';
import {
  applyCodexModelDefaults,
  getCodexProviderSettings,
  getVisibleCodexModelIds,
} from '../settings';

const EFFORT_LEVELS: ProviderReasoningOption[] = [
  ...CODEX_FALLBACK_REASONING_EFFORT_VALUES,
].map(value => ({ value, label: formatReasoningValueLabel(value) }));

const CODEX_PERMISSION_MODE_TOGGLE: ProviderPermissionModeToggleConfig = {
  inactiveValue: 'normal',
  inactiveLabel: t('chat.composer.modeConfiguredSandbox'),
  activeValue: 'yolo',
  activeLabel: t('chat.composer.modeFullAccess'),
  planValue: 'plan',
  planLabel: t('chat.composer.plan'),
};

const DEFAULT_CONTEXT_WINDOW = 200_000;

function getVisibleDiscoveredModels(settings: Record<string, unknown>) {
  const codexSettings = getCodexProviderSettings(settings);
  const visibleModelIds = new Set(getVisibleCodexModelIds(
    codexSettings.visibleModels,
    codexSettings.discoveredModels,
  ));
  return codexSettings.discoveredModels.filter(model =>
    visibleModelIds.has(model.model)
    && isCodexModelAvailable(model, codexSettings.enableUltraEffort)
  );
}

export const codexChatUIConfig: ProviderChatUIConfig = {
  thinkingPresentation: 'status',
  planExitSlashCommand: 'default',

  getModelOptions(settings: Record<string, unknown>): ProviderUIOption[] {
    return getCodexModelOptions(settings);
  },

  getDefaultModel(settings: Record<string, unknown>): string | null {
    const codexSettings = getCodexProviderSettings(settings);
    const firstVisibleModel = getVisibleCodexModelIds(
      codexSettings.visibleModels,
      codexSettings.discoveredModels,
    ).find(modelId => getVisibleDiscoveredModels(settings).some(model => model.model === modelId));
    return firstVisibleModel ?? getCodexModelOptions(settings)[0]?.value ?? null;
  },

  ownsModel(model: string, settings: Record<string, unknown>): boolean {
    if (isCodexModelSelectionId(model)) {
      return true;
    }

    const runtimeModel = toCodexRuntimeModelId(model);
    if (getCodexModelOptions(settings).some((option: ProviderUIOption) =>
      option.value === model || toCodexRuntimeModelId(option.value) === runtimeModel
    )) {
      return true;
    }

    return looksLikeCodexModel(runtimeModel);
  },

  isAdaptiveReasoningModel(_model: string, _settings: Record<string, unknown>): boolean {
    return true;
  },

  getReasoningOptions(modelId: string, settings: Record<string, unknown>): ProviderReasoningOption[] {
    const codexSettings = getCodexProviderSettings(settings);
    const model = findCodexModel(
      codexSettings.discoveredModels,
      modelId,
    );
    if (!model) {
      return [...EFFORT_LEVELS];
    }

    return getCodexReasoningEffortOptions(model, codexSettings.enableUltraEffort).map(option => ({
      value: option.value,
      label: formatReasoningValueLabel(option.value),
      ...(option.value === 'persistent' ? { effortStyle: 'infinity' as const } : {}),
      ...(option.description ? { description: option.description } : {}),
    }));
  },

  getDefaultReasoningValue(modelId: string, settings: Record<string, unknown>): string {
    const codexSettings = getCodexProviderSettings(settings);
    const model = findCodexModel(
      codexSettings.discoveredModels,
      modelId,
    );
    return model
      ? getCodexDefaultReasoningEffort(model, codexSettings.enableUltraEffort)
        ?? DEFAULT_REASONING_VALUE
      : DEFAULT_REASONING_VALUE;
  },

  getContextWindowSize(model: string, customLimits?: Record<string, number>): number {
    return resolveProviderCustomContextLimit('codex', model, customLimits)
      ?? DEFAULT_CONTEXT_WINDOW;
  },

  isDefaultModel(model: string): boolean {
    return looksLikeCodexModel(toCodexRuntimeModelId(model)) && !isCodexModelSelectionId(model);
  },

  applyModelDefaults(model: string, settings: unknown): void {
    if (!settings || typeof settings !== 'object') {
      return;
    }

    applyCodexModelDefaults(toCodexRuntimeModelId(model), settings as Record<string, unknown>);
  },

  normalizeModelVariant(model: string, settings: Record<string, unknown>): string {
    const runtimeModel = toCodexRuntimeModelId(model);
    const option = getCodexModelOptions(settings).find((candidate) =>
      candidate.value === model || toCodexRuntimeModelId(candidate.value) === runtimeModel
    );
    if (option) {
      return option.value;
    }

    const codexSettings = getCodexProviderSettings(settings);
    const discoveredModels = codexSettings.discoveredModels;
    if (discoveredModels.length === 0) {
      return model;
    }

    return getDefaultCodexModel(getVisibleDiscoveredModels(settings))?.model ?? model;
  },

  getCustomModelIds(envVars: Record<string, string>): Set<string> {
    const ids = new Set<string>();
    if (envVars.OPENAI_MODEL && !looksLikeCodexModel(envVars.OPENAI_MODEL)) {
      ids.add(envVars.OPENAI_MODEL);
    }
    return ids;
  },

  getPermissionModeToggle(): ProviderPermissionModeToggleConfig {
    return {
      ...CODEX_PERMISSION_MODE_TOGGLE,
      inactiveDescription: t('chat.composer.modeSandboxDescription'),
      inactiveIcon: 'shield-check',
      activeDescription: t('chat.composer.modeFullAccessDescription'),
      activeIcon: 'zap',
      activeIsDangerous: true,
      planDescription: t('chat.composer.modePlanGenericDescription'),
      planIcon: 'clipboard-list',
    };
  },

  getPermissionModeOptions(settings: Record<string, unknown>): ProviderPermissionModeOption[] {
    const safeMode = getCodexProviderSettings(settings).safeMode;
    return [
      {
        value: 'normal',
        label: safeMode === 'read-only'
          ? t('chat.composer.modeReadOnly')
          : t('chat.composer.modeWorkspaceWrite'),
        description: t('chat.composer.modeSandboxDescription'),
        icon: 'shield-check',
      },
      {
        value: 'yolo',
        label: t('chat.composer.modeFullAccess'),
        description: t('chat.composer.modeFullAccessDescription'),
        icon: 'zap',
        isDangerous: true,
      },
      {
        value: 'plan',
        label: t('chat.composer.plan'),
        description: t('chat.composer.modePlanGenericDescription'),
        icon: 'clipboard-list',
        isPlanMode: true,
      },
    ];
  },

  getServiceTierToggle(settings): ProviderServiceTierToggleConfig | null {
    const modelId = typeof settings.model === 'string' ? settings.model : undefined;
    const model = findCodexModel(
      getCodexProviderSettings(settings).discoveredModels,
      modelId,
    );
    const fastTier = model
      ? getCodexFastServiceTier(model)
      : modelId
        ? getCodexFastServiceTierForModelId(modelId)
        : null;
    // Fast leads the accelerated tiers, whatever the catalog order, so `/fast` keeps one meaning.
    const tiers = (model?.serviceTiers ?? []).filter(tier => (
      tier.id !== CODEX_DEFAULT_SERVICE_TIER && tier.id !== fastTier?.id
    ));
    const options: ProviderUIOption[] = [
      { value: CODEX_DEFAULT_SERVICE_TIER, label: t('chat.modelPicker.standard') },
      ...[...(fastTier ? [fastTier] : []), ...tiers].map(tier => ({
        value: tier.id,
        label: tier.name,
        description: tier.description || undefined,
      })),
    ];
    if (options.length < 2) {
      return null;
    }

    const resolved = resolveCodexModelServiceTier(model, settings.serviceTier, modelId);
    return {
      options,
      selectedValue: options.find(option => option.value === resolved)?.value
        ?? CODEX_DEFAULT_SERVICE_TIER,
      fastValue: fastTier?.id ?? null,
    };
  },

  getProviderIcon() {
    return OPENAI_PROVIDER_ICON;
  },
};
