import type { Conversation } from '../types';
import { findAvailableModel } from './availableModel';
import { decodeProviderModelSelectionId } from './modelSelection';
import {
  type PermissionModePolicy,
  resolvePermissionMode,
} from './permissionModes';
import { ProviderRegistry } from './ProviderRegistry';
import {
  ensureProviderProjectionMap,
  normalizeProviderProjectionMap,
  type ProviderProjectionKey,
  type ProviderProjectionMap,
} from './settings/ProviderProjectionMap';
import type { ProviderId, ProviderModelPolicy } from './types';

export interface SettingsReconciliationResult {
  changed: boolean;
  environmentChangedProviderIds: ProviderId[];
  sessionInvalidationProviderIds: ProviderId[];
  invalidatedConversations: Conversation[];
}

export interface ReconcileProviderSettingsOptions {
  invalidateConversations?: boolean;
}

const PROJECTION_KEYS = new Set([
  'model',
  'effortLevel',
  'serviceTier',
  'thinkingBudget',
  'permissionMode',
]);

function getSettingsProviderId(settings: Record<string, unknown>): ProviderId {
  return ProviderRegistry.resolveSettingsProviderId(settings);
}

function cloneProviderSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return {
    ...settings,
    savedProviderModel: normalizeProviderProjectionMap(settings.savedProviderModel),
    savedProviderEffort: normalizeProviderProjectionMap(settings.savedProviderEffort),
    savedProviderServiceTier: normalizeProviderProjectionMap(settings.savedProviderServiceTier),
    savedProviderThinkingBudget: normalizeProviderProjectionMap(settings.savedProviderThinkingBudget),
    savedProviderPermissionMode: normalizeSavedPermissionModes(settings.savedProviderPermissionMode, settings),
  };
}

/** Malformed saved entries still represent a choice; fail them closed instead of dropping them. */
function normalizeSavedPermissionModes(
  value: unknown,
  settings: Record<string, unknown>,
): ProviderProjectionMap {
  const normalized = normalizeProviderProjectionMap(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalized;
  const registered = ProviderRegistry.getRegisteredProviderIds();
  for (const [providerId, saved] of Object.entries(value)) {
    if (typeof saved === 'string' || !registered.includes(providerId)) continue;
    const policy = ProviderRegistry.getModelPolicy(providerId).getPermissionPolicy(settings);
    if (policy) normalized[providerId] = policy.fallbackValue;
  }
  return normalized;
}

function ensureSavedPermissionModeMap(settings: Record<string, unknown>): ProviderProjectionMap {
  const normalized = normalizeSavedPermissionModes(settings.savedProviderPermissionMode, settings);
  settings.savedProviderPermissionMode = normalized;
  return normalized;
}

/** A known saved value, else the provider's fail-closed fallback. */
function normalizeStoredPermissionMode(
  policy: PermissionModePolicy,
  value: unknown,
): string | undefined {
  return resolvePermissionMode(policy, value);
}

function mergeProviderSettings(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (PROJECTION_KEYS.has(key)) {
      continue;
    }
    target[key] = value;
  }
}

function normalizeReasoningValue(
  modelPolicy: ProviderModelPolicy,
  settings: Record<string, unknown>,
  model: string,
  value: unknown,
): string {
  const allowedValues = new Set(modelPolicy.getReasoningOptions(model, settings).map(option => option.value));
  if (typeof value === 'string' && allowedValues.has(value)) {
    return value;
  }
  return modelPolicy.getDefaultReasoningValue(model, settings);
}

function normalizeProviderModel(
  modelPolicy: ProviderModelPolicy,
  settings: Record<string, unknown>,
  model: string | undefined,
): string | undefined {
  if (!model) {
    return undefined;
  }
  return modelPolicy.normalizeModelVariant(model, settings);
}

function normalizeModelDependentSettings(
  modelPolicy: ProviderModelPolicy,
  settings: Record<string, unknown>,
  model: string,
): void {
  if (modelPolicy.isAdaptiveReasoningModel(model, settings)) {
    settings.effortLevel = normalizeReasoningValue(
      modelPolicy,
      settings,
      model,
      settings.effortLevel,
    );
  } else {
    settings.thinkingBudget = normalizeReasoningValue(
      modelPolicy,
      settings,
      model,
      settings.thinkingBudget,
    );
  }

  const serviceTierPolicy = modelPolicy.getServiceTierPolicy(settings) ?? null;
  settings.serviceTier = serviceTierPolicy?.selectedValue ?? 'default';
}

// Resolve once before any adapter can canonicalize a shared raw name. Qualified
// models keep their owner even while its catalog is being restored.
function titleOwner(settings: Record<string, unknown>): ProviderId | null {
  const model = settings.titleGenerationModel;
  if (typeof model !== 'string' || !model.trim()) return null;
  return decodeProviderModelSelectionId(model)?.providerId
    ?? ProviderRegistry.resolveTitleGenerationProviderId(settings);
}

/** Only the owning synchronous reconciler may migrate an explicit title choice. */
function reconcileForOwner<T>(
  settings: Record<string, unknown>, owner: ProviderId | null, providerId: ProviderId, reconcile: () => T,
): T {
  const model = settings.titleGenerationModel;
  if (!model || providerId === owner) return reconcile();
  settings.titleGenerationModel = '';
  try {
    return reconcile();
  } finally {
    settings.titleGenerationModel = model;
  }
}

export class ProviderSettingsCoordinator {
  static applyModelSelection(
    settings: Record<string, unknown>,
    providerId: ProviderId,
    model: string,
  ): void {
    const modelPolicy = ProviderRegistry.getModelPolicy(providerId);
    settings.model = model;
    modelPolicy.applyModelDefaults(model, settings);
    normalizeModelDependentSettings(modelPolicy, settings, model);
  }

  static applyTitleGenerationModelSelection(
    settings: Record<string, unknown>,
    model: string,
  ): void {
    settings.titleGenerationModel = model;
    for (const providerId of ProviderRegistry.getRegisteredProviderIds()) {
      ProviderRegistry.getModelPolicy(providerId)
        .applyTitleGenerationModelSelection?.(model, settings);
    }
  }

  static projectModelSelection(
    settings: Record<string, unknown>,
    providerId: ProviderId,
    model: string,
  ): void {
    const modelPolicy = ProviderRegistry.getModelPolicy(providerId);
    settings.model = model;
    modelPolicy.applyModelProjectionDefaults?.(model, settings);
    normalizeModelDependentSettings(modelPolicy, settings, model);
  }

  static handleEnvironmentChange(
    settings: Record<string, unknown>,
    providerIds: ProviderId[],
  ): boolean {
    const owner = titleOwner(settings);
    let anyChanged = false;
    for (const providerId of providerIds) {
      const reconciler = ProviderRegistry.getSettingsReconciler(providerId);
      if (reconcileForOwner(settings, owner, providerId, () => reconciler.handleEnvironmentChange?.(settings))) {
        anyChanged = true;
      }
    }
    return anyChanged;
  }

  static reconcileTitleGenerationModelSelection(settings: Record<string, unknown>): boolean {
    const currentModel = typeof settings.titleGenerationModel === 'string'
      ? settings.titleGenerationModel
      : '';
    if (!currentModel) {
      return false;
    }

    // An unavailable explicit title model must not turn into the automatic route.
    const owner = ProviderRegistry.resolveTitleGenerationProviderId(settings);
    if (!owner) return false;
    const canonical = findAvailableModel(owner, ProviderRegistry.getModelPolicy(owner), currentModel, settings);
    if (!canonical || canonical === currentModel) return false;
    settings.titleGenerationModel = canonical;
    return true;
  }

  static normalizeProviderSelection(settings: Record<string, unknown>): boolean {
    const next = getSettingsProviderId(settings);

    if (settings.settingsProvider === next) {
      return false;
    }

    settings.settingsProvider = next;
    const policy = ProviderRegistry.getModelPolicy(next).getPermissionPolicy(settings);
    if (policy) {
      const saved = normalizeSavedPermissionModes(
        settings.savedProviderPermissionMode,
        settings,
      );
      settings.permissionMode = normalizeStoredPermissionMode(policy, saved[next])
        ?? policy.fallbackValue;
    }
    return true;
  }

  static canApplyProviderEnablement(
    settings: Record<string, unknown>,
    providerId: ProviderId,
    enabled: boolean,
  ): boolean {
    return enabled
      || !ProviderRegistry.isEnabled(providerId, settings)
      || ProviderRegistry.getEnabledProviderIds(settings).length > 1;
  }

  static applyProviderEnablement(
    settings: Record<string, unknown>,
    providerId: ProviderId,
    enabled: boolean,
  ): boolean {
    if (!this.canApplyProviderEnablement(settings, providerId, enabled)) {
      return false;
    }

    const previousProviderId = getSettingsProviderId(settings);
    if (!enabled && previousProviderId === providerId) {
      this.persistProjectedProviderState(settings, providerId);
    }

    ProviderRegistry.setEnabled(providerId, settings, enabled);
    if (this.normalizeProviderSelection(settings)) {
      this.projectActiveProviderState(settings);
    }
    this.reconcileTitleGenerationModelSelection(settings);
    return true;
  }

  static getProviderSettingsSnapshot<T extends Record<string, unknown>>(
    settings: T,
    providerId: ProviderId,
  ): T {
    const snapshot = cloneProviderSettings(settings) as T;
    this.projectProviderState(snapshot, providerId);
    return snapshot;
  }

  static commitProviderSettingsSnapshot(
    settings: Record<string, unknown>,
    providerId: ProviderId,
    snapshot: Record<string, unknown>,
  ): void {
    this.persistProjectedProviderState(snapshot, providerId);

    if (providerId === getSettingsProviderId(settings)) {
      Object.assign(settings, snapshot);
      return;
    }

    mergeProviderSettings(settings, snapshot);
  }

  static persistProjectedProviderState(
    settings: Record<string, unknown>,
    providerId: ProviderId = getSettingsProviderId(settings),
  ): void {
    const savedModel = ensureProviderProjectionMap(settings, 'savedProviderModel');
    const savedEffort = ensureProviderProjectionMap(settings, 'savedProviderEffort');
    const savedServiceTier = ensureProviderProjectionMap(settings, 'savedProviderServiceTier');
    const savedBudget = ensureProviderProjectionMap(settings, 'savedProviderThinkingBudget');
    const savedPermissionMode = ensureSavedPermissionModeMap(settings);
    const modelPolicy = ProviderRegistry.getModelPolicy(providerId);
    const normalizedModel = normalizeProviderModel(
      modelPolicy,
      settings,
      typeof settings.model === 'string' ? settings.model : undefined,
    );
    const projectedSettings = normalizedModel && normalizedModel !== settings.model
      ? { ...settings, model: normalizedModel }
      : settings;

    if (normalizedModel) {
      savedModel[providerId] = normalizedModel;
    }
    if (typeof settings.effortLevel === 'string') {
      savedEffort[providerId] = settings.effortLevel;
    } else {
      delete savedEffort[providerId];
    }
    const serviceTier = modelPolicy.getServiceTierPolicy(projectedSettings) ?? null;
    if (serviceTier) {
      savedServiceTier[providerId] = serviceTier.selectedValue;
    }
    const usesBudget = normalizedModel !== undefined
      && !modelPolicy.isAdaptiveReasoningModel(normalizedModel, projectedSettings);
    if (usesBudget && typeof settings.thinkingBudget === 'string') {
      savedBudget[providerId] = settings.thinkingBudget;
    } else {
      delete savedBudget[providerId];
    }
    const permissionPolicy = modelPolicy.getPermissionPolicy(projectedSettings);
    if (
      permissionPolicy
      && savedPermissionMode[providerId] === undefined
      && typeof settings.permissionMode === 'string'
    ) {
      savedPermissionMode[providerId] = normalizeStoredPermissionMode(
        permissionPolicy,
        settings.permissionMode,
      ) ?? permissionPolicy.fallbackValue;
    }
  }

  static projectProviderState(
    settings: Record<string, unknown>,
    providerId: ProviderId,
  ): void {
    const modelPolicy = ProviderRegistry.getModelPolicy(providerId);
    const projection = (key: ProviderProjectionKey): ProviderProjectionMap => (
      normalizeProviderProjectionMap(settings[key])
    );
    const savedModel = projection('savedProviderModel');
    const savedEffort = projection('savedProviderEffort');
    const savedServiceTier = projection('savedProviderServiceTier');
    const savedBudget = projection('savedProviderThinkingBudget');
    const savedPermissionMode = ensureSavedPermissionModeMap(settings);

    const shouldPreferCurrentProjection = providerId === getSettingsProviderId(settings);
    const currentModelRaw = typeof settings.model === 'string' ? settings.model : '';
    const currentModel = shouldPreferCurrentProjection
      ? (normalizeProviderModel(modelPolicy, settings, currentModelRaw) ?? '')
      : currentModelRaw;
    const currentEffort = typeof settings.effortLevel === 'string' ? settings.effortLevel : undefined;
    const currentServiceTier = typeof settings.serviceTier === 'string' ? settings.serviceTier : undefined;
    const currentBudget = typeof settings.thinkingBudget === 'string' ? settings.thinkingBudget : undefined;
    const modelOptions = modelPolicy.getModelOptions(settings);
    const isDefaultModelOfAnotherProvider = currentModel.length > 0
      && ProviderRegistry.getRegisteredProviderIds()
        .filter(id => id !== providerId)
        .some(id => ProviderRegistry.getModelPolicy(id).isDefaultModel(currentModel));
    const canReuseCurrentModel = currentModel.length > 0
      && !isDefaultModelOfAnotherProvider
      && (
        shouldPreferCurrentProjection
        || modelOptions.some(option => option.value === currentModel)
      );
    const providerDefaultModel = modelPolicy.getDefaultModel?.(settings) ?? null;
    const validProviderDefaultModel = providerDefaultModel
      && modelOptions.some(option => option.value === providerDefaultModel)
      ? providerDefaultModel
      : null;
    const fallbackModel = canReuseCurrentModel
      ? currentModel
      : (validProviderDefaultModel ?? modelOptions[0]?.value ?? currentModel);
    const savedModelValue = normalizeProviderModel(modelPolicy, settings, savedModel?.[providerId]);
    const isSavedModelValid = savedModelValue !== undefined
      && modelOptions.some(option => option.value === savedModelValue);
    const model = (isSavedModelValid ? savedModelValue : undefined) ?? fallbackModel;
    const canReuseCurrentProjection = canReuseCurrentModel && model === currentModel;

    if (model) {
      settings.model = model;
      if (modelPolicy.applyModelProjectionDefaults) {
        modelPolicy.applyModelProjectionDefaults(model, settings);
      } else {
        modelPolicy.applyModelDefaults(model, settings);
      }
    }

    const serviceTierPolicy = modelPolicy.getServiceTierPolicy({
      ...settings,
      ...(model ? { model } : {}),
    }) ?? null;

    const isAdaptive = Boolean(model) && modelPolicy.isAdaptiveReasoningModel(model, settings);
    const acceptsEffortProjection = isAdaptive
      || Object.prototype.hasOwnProperty.call(settings, 'effortLevel');

    if (acceptsEffortProjection) {
      if (savedEffort?.[providerId] !== undefined) {
        settings.effortLevel = savedEffort[providerId];
      } else if (canReuseCurrentProjection && currentEffort !== undefined) {
        settings.effortLevel = currentEffort;
      } else if (isAdaptive) {
        settings.effortLevel = modelPolicy.getDefaultReasoningValue(model, settings);
      }

      if (isAdaptive) {
        settings.effortLevel = normalizeReasoningValue(modelPolicy, settings, model, settings.effortLevel);
      }
    } else {
      delete settings.effortLevel;
    }

    const serviceTierCandidate = savedServiceTier?.[providerId]
      ?? (canReuseCurrentProjection ? currentServiceTier : undefined)
      ?? serviceTierPolicy?.defaultValue
      ?? 'default';
    const projectedServiceTierPolicy = modelPolicy.getServiceTierPolicy({
      ...settings,
      ...(model ? { model } : {}),
      serviceTier: serviceTierCandidate,
    }) ?? serviceTierPolicy;
    settings.serviceTier = projectedServiceTierPolicy?.selectedValue ?? serviceTierCandidate;

    const usesBudget = Boolean(model) && !isAdaptive;

    if (usesBudget) {
      if (savedBudget?.[providerId] !== undefined) {
        settings.thinkingBudget = savedBudget[providerId];
      } else if (canReuseCurrentProjection && currentBudget !== undefined) {
        settings.thinkingBudget = currentBudget;
      } else {
        settings.thinkingBudget = modelPolicy.getDefaultReasoningValue(model, settings);
      }
      settings.thinkingBudget = normalizeReasoningValue(modelPolicy, settings, model, settings.thinkingBudget);
    }

    const permissionPolicy = modelPolicy.getPermissionPolicy(settings);
    if (!permissionPolicy) return;
    // The current mode may belong to another provider and be YOLO; reuse it only for its owner.
    const ownsCurrentPermissionMode = shouldPreferCurrentProjection || settings.settingsProvider === providerId;
    const derivedPermissionMode = ownsCurrentPermissionMode
      ? normalizeStoredPermissionMode(permissionPolicy, modelPolicy.resolvePermissionMode?.(settings))
      : undefined;
    const currentPermissionMode = ownsCurrentPermissionMode
      ? normalizeStoredPermissionMode(permissionPolicy, settings.permissionMode)
      : undefined;
    settings.permissionMode = normalizeStoredPermissionMode(
      permissionPolicy,
      savedPermissionMode[providerId],
    ) ?? derivedPermissionMode
      ?? currentPermissionMode
      ?? permissionPolicy.fallbackValue;
  }

  /** Each provider's reconciler only processes its own conversations. */
  static reconcileAllProviders(
    settings: Record<string, unknown>,
    conversations: Conversation[],
  ): SettingsReconciliationResult {
    return this.reconcileProviders(
      settings,
      conversations,
      ProviderRegistry.getRegisteredProviderIds(),
    );
  }

  static reconcileProviders(
    settings: Record<string, unknown>,
    conversations: Conversation[],
    providerIds: ProviderId[],
    options: ReconcileProviderSettingsOptions = {},
  ): SettingsReconciliationResult {
    const owner = titleOwner(settings);
    let anyChanged = false;
    const allInvalidated: Conversation[] = [];
    const environmentChangedProviderIds: ProviderId[] = [];
    const sessionInvalidationProviderIds: ProviderId[] = [];
    const settingsProvider = getSettingsProviderId(settings);

    for (const providerId of providerIds) {
      const reconciler = ProviderRegistry.getSettingsReconciler(providerId);
      const providerConversations = conversations.filter(c => c.providerId === providerId);
      const reconciliationConversations = options.invalidateConversations === false
        ? []
        : providerConversations;
      const targetSettings = providerId === settingsProvider
        ? settings
        : cloneProviderSettings(settings);

      if (providerId !== settingsProvider) {
        this.projectProviderState(targetSettings, providerId);
      }

      const { changed, invalidatedConversations } = reconcileForOwner(
        targetSettings, owner, providerId,
        () => reconciler.reconcileModelWithEnvironment(targetSettings, reconciliationConversations),
      );

      if (changed) {
        anyChanged = true;
        environmentChangedProviderIds.push(providerId);
        if ((reconciler.environmentSessionPolicy ?? 'invalidate') === 'invalidate') {
          sessionInvalidationProviderIds.push(providerId);
        }
        this.persistProjectedProviderState(targetSettings, providerId);
        if (providerId !== settingsProvider) {
          mergeProviderSettings(settings, targetSettings);
        }
      }
      if (options.invalidateConversations !== false) {
        allInvalidated.push(...invalidatedConversations);
      }
    }

    if (this.reconcileTitleGenerationModelSelection(settings)) {
      anyChanged = true;
    }

    return {
      changed: anyChanged,
      environmentChangedProviderIds,
      sessionInvalidationProviderIds,
      invalidatedConversations: allInvalidated,
    };
  }

  static invalidateConversationSessions(
    conversations: Conversation[],
    providerIds: ProviderId[],
  ): Conversation[] {
    const invalidatedConversations: Conversation[] = [];
    for (const providerId of new Set(providerIds)) {
      const providerConversations = conversations.filter(c => c.providerId === providerId);
      invalidatedConversations.push(
        ...ProviderRegistry.getSettingsReconciler(providerId)
          .invalidateConversationSessions(providerConversations),
      );
    }
    return invalidatedConversations;
  }

  static normalizeAllModelVariants(settings: Record<string, unknown>): boolean {
    const owner = titleOwner(settings);
    let anyChanged = false;
    const settingsProvider = getSettingsProviderId(settings);

    for (const providerId of ProviderRegistry.getRegisteredProviderIds()) {
      const reconciler = ProviderRegistry.getSettingsReconciler(providerId);
      const targetSettings = providerId === settingsProvider
        ? settings
        : cloneProviderSettings(settings);

      if (providerId !== settingsProvider) {
        this.projectProviderState(targetSettings, providerId);
      }

      const changed = reconcileForOwner(targetSettings, owner, providerId,
        () => reconciler.normalizeModelVariantSettings(targetSettings));
      if (changed) {
        anyChanged = true;
        this.persistProjectedProviderState(targetSettings, providerId);
        if (providerId !== settingsProvider) {
          mergeProviderSettings(settings, targetSettings);
        }
      }
    }

    if (this.reconcileTitleGenerationModelSelection(settings)) {
      anyChanged = true;
    }
    return anyChanged;
  }

  /**
   * Project the settings provider's saved values into the top-level
   * model/effortLevel/thinkingBudget fields.
   */
  static projectActiveProviderState(settings: Record<string, unknown>): void {
    this.projectProviderState(settings, getSettingsProviderId(settings));
  }
}
