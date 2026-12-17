import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';
import { projectCliInputs } from '@/core/providers/cli/projectCliInputs';

import { getProviderConfig, setProviderConfig } from '../../core/providers/providerConfig';
import { getProviderEnvironmentVariables } from '../../core/providers/providerEnvironment';
import { normalizeHostnameStringMap } from '../../core/providers/settings/HostnameStringMap';
import {
  readStoredBoolean,
  readStoredString,
} from '../../core/providers/settings/storedSettings';
import type { HostnameCliPaths } from '../../core/types/settings';
import {
  normalizeOmpDiscoveredModels,
  normalizeOmpThinkingConfig,
  normalizeOmpVisibleModels,
  type OmpDiscoveredModel,
  type OmpThinkingConfig,
} from './models';

export interface OmpProviderSettings {
  cliPath: string;
  cliPathsByHost: HostnameCliPaths;
  enabled: boolean;
  environmentHash: string;
  environmentVariables: string;
  thinking: OmpThinkingConfig | null;
  discoveredModels: OmpDiscoveredModel[];
  catalogTimestamp: number;
  visibleModels: string[];
  modelAliases: Record<string, string>;
}

export const DEFAULT_OMP_PROVIDER_SETTINGS: Readonly<OmpProviderSettings> = Object.freeze({
  cliPath: '',
  cliPathsByHost: {},
  enabled: false,
  environmentHash: '',
  environmentVariables: '',
  thinking: null,
  discoveredModels: [],
  catalogTimestamp: 0,
  visibleModels: [],
  modelAliases: {},
});

/** Reads availability without decoding the model catalog. */
export function isOmpProviderEnabled(settings: Record<string, unknown>): boolean {
  return readStoredBoolean(getProviderConfig(settings, 'omp').enabled, DEFAULT_OMP_PROVIDER_SETTINGS.enabled);
}

export function getOmpProviderSettings(settings: Record<string, unknown>): OmpProviderSettings {
  const config = getProviderConfig(settings, 'omp');
  const discoveredModels = normalizeOmpDiscoveredModels(config.discoveredModels);
  return {
    cliPath: readStoredString(config.cliPath, DEFAULT_OMP_PROVIDER_SETTINGS.cliPath),
    cliPathsByHost: normalizeHostnameStringMap(config.cliPathsByHost),
    enabled: isOmpProviderEnabled(settings),
    environmentHash: readStoredString(
      config.environmentHash,
      DEFAULT_OMP_PROVIDER_SETTINGS.environmentHash,
    ),
    environmentVariables: readStoredString(
      config.environmentVariables,
      getProviderEnvironmentVariables(settings, 'omp')
        ?? DEFAULT_OMP_PROVIDER_SETTINGS.environmentVariables,
    ),
    thinking: normalizeOmpThinkingConfig(config.thinking),
    discoveredModels,
    modelAliases: normalizeModelAliases(config.modelAliases),
    catalogTimestamp: typeof config.catalogTimestamp === 'number'
      && Number.isFinite(config.catalogTimestamp)
      && config.catalogTimestamp >= 0
      ? Math.floor(config.catalogTimestamp)
      : DEFAULT_OMP_PROVIDER_SETTINGS.catalogTimestamp,
    visibleModels: normalizeOmpVisibleModels(config.visibleModels, discoveredModels),
  };
}

export function updateOmpProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<OmpProviderSettings>,
): OmpProviderSettings {
  const current = getOmpProviderSettings(settings);
  const discoveredModels = normalizeOmpDiscoveredModels(
    updates.discoveredModels ?? current.discoveredModels,
  );
  const next = {
    ...current,
    ...updates,
    discoveredModels,
    modelAliases: normalizeModelAliases(updates.modelAliases ?? current.modelAliases),
    visibleModels: normalizeOmpVisibleModels(
      updates.visibleModels ?? current.visibleModels,
      discoveredModels,
    ),
  };
  setProviderConfig(settings, 'omp', { ...getProviderConfig(settings, 'omp'), ...next });
  return next;
}

function normalizeModelAliases(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter((entry): entry is [string, string] => entry[0].trim().length > 0
      && typeof entry[1] === 'string' && entry[1].trim().length > 0)
    .map(([id, alias]) => [id, alias.trim()]));
}

export function projectOmpCliInputs(settings: Record<string, unknown>): ProviderCliSettingsProjection {
  const config = getOmpProviderSettings(settings);
  return projectCliInputs(settings, 'omp', config);
}
