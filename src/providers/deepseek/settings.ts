import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';
import { projectCliInputs } from '@/core/providers/cli/projectCliInputs';
import { getProviderConfig, setProviderConfig } from '@/core/providers/providerConfig';
import { getProviderEnvironmentVariables } from '@/core/providers/providerEnvironment';
import { normalizeHostnameStringMap } from '@/core/providers/settings/HostnameStringMap';
import { readStoredBoolean, readStoredString } from '@/core/providers/settings/storedSettings';
import { getHostnameKey } from '@/utils/env';

import { decodeDeepSeekModelId, type DeepSeekModel, normalizeDeepSeekModels } from './models';

export interface DeepSeekProviderSettings {
  enabled: boolean;
  codeMode: boolean;
  permissionMode: 'normal' | 'yolo';
  /** Raw YAML list of additional chat preset rows, validated before it is saved. */
  presetPlugins: string;
  cliPath: string;
  cliPathsByHost: Record<string, string>;
  environmentVariables: string;
  environmentHash: string;
  discoveredModels: DeepSeekModel[];
  visibleModels: string[];
  modelAliases: Record<string, string>;
  preferredReasoningByModel: Record<string, string>;
}

export const DEFAULT_DEEPSEEK_PROVIDER_SETTINGS: Readonly<DeepSeekProviderSettings> = Object.freeze({
  enabled: false, codeMode: false, permissionMode: 'normal', presetPlugins: '', cliPath: '', cliPathsByHost: {}, environmentVariables: '',
  environmentHash: '',
  discoveredModels: [], visibleModels: [], modelAliases: {}, preferredReasoningByModel: {},
});

export function getDeepSeekProviderSettings(settings: Record<string, unknown>): DeepSeekProviderSettings {
  const config = getProviderConfig(settings, 'deepseek');
  const visibleModels = Array.isArray(config.visibleModels)
    ? [...new Set(config.visibleModels.filter((value): value is string => typeof value === 'string' && !!decodeDeepSeekModelId(value)))]
    : [];
  return {
    enabled: readStoredBoolean(config.enabled, false),
    permissionMode: config.permissionMode === 'yolo' ? 'yolo' : 'normal',
    codeMode: readStoredBoolean(config.codeMode, false),
    presetPlugins: readStoredString(config.presetPlugins, ''),
    cliPath: readStoredString(config.cliPath, ''),
    cliPathsByHost: normalizeHostnameStringMap(config.cliPathsByHost),
    environmentVariables: getProviderEnvironmentVariables(settings, 'deepseek'),
    environmentHash: readStoredString(config.environmentHash, ''),
    discoveredModels: normalizeDeepSeekModels(config.discoveredModels ?? config.selectedModels),
    visibleModels,
    modelAliases: normalizeModelMap(config.modelAliases),
    preferredReasoningByModel: normalizeModelMap(config.preferredReasoningByModel),
  };
}

function normalizeModelMap(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(decodeModelAliases(value)).filter(([id]) => !!decodeDeepSeekModelId(id)));
}

export function findDeepSeekModel(current: DeepSeekProviderSettings, id: string): DeepSeekModel | undefined {
  return current.discoveredModels.find(model => model.encodedId === id);
}

/** A visible model the latest native catalog still offers. */
export function isDeepSeekModelSelectable(current: DeepSeekProviderSettings, id: string): boolean {
  const model = findDeepSeekModel(current, id);
  return current.visibleModels.includes(id) && !!model && model.available !== false;
}

export function updateDeepSeekProviderSettings(
  settings: Record<string, unknown>, updates: Partial<DeepSeekProviderSettings>,
): DeepSeekProviderSettings {
  const current = getDeepSeekProviderSettings(settings);
  const next = { ...current, ...updates };
  if ('cliPath' in updates && !('cliPathsByHost' in updates)) {
    next.cliPathsByHost = { ...current.cliPathsByHost };
    const key = getHostnameKey();
    const path = typeof updates.cliPath === 'string' ? updates.cliPath.trim() : '';
    if (path) next.cliPathsByHost[key] = path;
    else delete next.cliPathsByHost[key];
    next.cliPath = '';
  }
  setProviderConfig(settings, 'deepseek', { ...getProviderConfig(settings, 'deepseek'), ...next });
  const normalized = getDeepSeekProviderSettings(settings);
  setProviderConfig(settings, 'deepseek', { ...getProviderConfig(settings, 'deepseek'), ...normalized });
  return normalized;
}

function decodeModelAliases(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0).map(([key, alias]) => [key, alias.trim()]));
}

export function projectDeepSeekCliInputs(settings: Record<string, unknown>): ProviderCliSettingsProjection {
  const config = getDeepSeekProviderSettings(settings);
  return projectCliInputs(settings, 'deepseek', config);
}
