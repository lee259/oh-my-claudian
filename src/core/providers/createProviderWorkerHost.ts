import { getVaultPath } from '@/utils/path';

import type { ClaudianSettings } from '../types';
import { getProviderConfig } from './providerConfig';
import { getProviderEnvironmentVariables, getSharedEnvironmentVariables } from './providerEnvironment';
import type { ProviderHost } from './ProviderHost';
import type { ProviderId } from './types';

export type WorkerSettings = Pick<ClaudianSettings,
  'model' | 'permissionMode' | 'effortLevel' | 'serviceTier' | 'customContextLimits' |
  'systemPrompt' | 'mediaFolder' | 'userName' | 'locale' | 'providerConfigs'
> & Record<string, unknown>;

export interface ProviderWorkerHost extends Pick<ProviderHost,
  'manifest' | 'diagnosticLog' | 'getResolvedProviderCliPath' | 'getActiveEnvironmentVariables'
> {
  readonly vaultPath: string | null;
  readonly settings: WorkerSettings;
  readonly obsidianWorkspaceToolBridge?: ProviderHost['obsidianWorkspaceToolBridge'];
}

export type WorkspaceToolHost = ProviderWorkerHost & Pick<ProviderHost, 'obsidianWorkspace'>;

const maps = [
  'providerAdditionalArguments', 'savedProviderModel', 'savedProviderEffort',
  'savedProviderServiceTier', 'savedProviderThinkingBudget', 'savedProviderPermissionMode',
] as const;

function workerSettings(settings: ClaudianSettings, id: ProviderId, metadata: boolean): WorkerSettings {
  const config = getProviderConfig(settings, id);
  const scoped = Object.fromEntries(maps.map(key => [key, { [id]: settings[key]?.[id] }]));
  return structuredClone({
    ...scoped,
    providerConfigs: { [id]: { ...config, environmentVariables: getProviderEnvironmentVariables(settings, id) } },
    sharedEnvironmentVariables: getSharedEnvironmentVariables(settings),
    settingsProvider: settings.settingsProvider,
    model: metadata ? '' : settings.model,
    permissionMode: metadata ? 'normal' : settings.permissionMode,
    thinkingBudget: settings.thinkingBudget,
    effortLevel: settings.effortLevel,
    serviceTier: settings.serviceTier,
    providerDiagnosticLogsEnabled: settings.providerDiagnosticLogsEnabled,
    customContextLimits: metadata ? {} : settings.customContextLimits,
    locale: settings.locale,
    systemPrompt: metadata ? '' : settings.systemPrompt,
    mediaFolder: metadata ? '' : settings.mediaFolder,
    userName: metadata ? '' : settings.userName,
  });
}

export function createProviderWorkerHost(source: ProviderHost, id: ProviderId, mode: 'tools'): WorkspaceToolHost;
export function createProviderWorkerHost(source: ProviderHost, id: ProviderId, mode?: 'metadata' | 'bridge' | 'execution'): ProviderWorkerHost;
export function createProviderWorkerHost(
  source: ProviderHost, id: ProviderId, mode: 'metadata' | 'tools' | 'bridge' | 'execution' = 'execution',
): ProviderWorkerHost {
  return {
    get settings() { return workerSettings(source.settings, id, mode === 'metadata'); },
    get vaultPath() { return source.app?.vault ? getVaultPath(source.app) : null; },
    get manifest() { return { version: source.manifest?.version }; },
    get diagnosticLog() { return source.diagnosticLog; },
    ...(mode === 'tools' ? { obsidianWorkspace: source.obsidianWorkspace } : {}),
    ...(mode === 'bridge' ? { obsidianWorkspaceToolBridge: source.obsidianWorkspaceToolBridge } : {}),
    getResolvedProviderCliPath(target, context) {
      if (target !== id) return Promise.reject(new Error('Provider worker cannot address another provider'));
      return source.getResolvedProviderCliPath(id, context);
    },
    getActiveEnvironmentVariables(target) {
      if (target !== id) throw new Error('Provider worker cannot address another provider');
      return source.getActiveEnvironmentVariables(id);
    },
  };
}

/** A nested metadata query inherits the launch binding but no prompt, tools or workspace access. */
export function createMetadataProbeHost(source: ProviderWorkerHost): ProviderWorkerHost {
  return {
    get vaultPath() { return source.vaultPath; },
    get manifest() { return source.manifest; },
    get diagnosticLog() { return source.diagnosticLog; },
    get settings() {
      return {
        ...source.settings, model: '', permissionMode: 'normal' as const, customContextLimits: {},
        systemPrompt: '', mediaFolder: '', userName: '',
      };
    },
    getResolvedProviderCliPath: (id, context) => source.getResolvedProviderCliPath(id, context),
    getActiveEnvironmentVariables: id => source.getActiveEnvironmentVariables(id),
  };
}
