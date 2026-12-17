import type { App } from 'obsidian';

import type { SharedAppStorage } from '../../core/bootstrap/storage';
import type {
  ProviderExecutionLifecycleRegistry,
  ProviderExecutionTransitionScope,
} from '../../core/execution';
import type { ObsidianWorkspaceAdapter } from '../../core/obsidian/ObsidianWorkspaceAdapter';
import type { ObsidianWorkspaceToolBridge } from '../../core/obsidian/ObsidianWorkspaceToolBridge';
import type { ProviderCliLifecyclePort } from '../../core/providers/cli/ProviderCliLifecycle';
import {
  getProviderConfig,
  getProviderSelectionInputs,
  setProviderConfig,
} from '../../core/providers/providerConfig';
import type { ProviderDiagnosticLogSink } from '../../core/providers/ProviderDiagnosticLog';
import type { ProviderHost } from '../../core/providers/ProviderHost';
import type { ProviderConfigWriter, ProviderRuntimeHost } from '../../core/providers/ProviderRuntimeHost';
import type {
  ProviderCliResolutionContext,
  ProviderId,
} from '../../core/providers/types';
import type { ClaudianSettings } from '../../core/types';
import type { EnvironmentScope } from '../../core/types/settings';
import { getVaultPath } from '../../utils/path';

interface ClaudianProviderHostDependencies {
  readonly cliLifecycle?: ProviderCliLifecyclePort;
  readonly app: App;
  readonly obsidianWorkspace: ObsidianWorkspaceAdapter;
  readonly obsidianWorkspaceToolBridge?: ObsidianWorkspaceToolBridge;
  readonly executionLifecycleRegistry: ProviderExecutionLifecycleRegistry;
  readonly settings: ClaudianSettings;
  readonly storage: SharedAppStorage;
  readonly diagnosticLog: ProviderDiagnosticLogSink;
  readonly manifest?: { version?: string };

  saveSettings(): Promise<void>;
  mutateSettings(
    mutation: (settings: ClaudianSettings) => void | Promise<void>,
  ): Promise<void>;
  mutateSettingsConditionally(
    mutation: (settings: ClaudianSettings) => boolean | Promise<boolean>,
  ): Promise<void>;
  loadData(): Promise<unknown>;
  saveData(data: unknown): Promise<void>;
  normalizeModelVariantSettings(): boolean;
  getActiveEnvironmentVariables(providerId: ProviderId): string;
  getEnvironmentVariablesForScope(scope: EnvironmentScope): string;
  applyEnvironmentVariables(scope: EnvironmentScope, envText: string): Promise<void>;
  applyEnvironmentVariablesBatch(
    updates: Array<{ scope: EnvironmentScope; envText: string }>,
  ): Promise<void>;
  applyProviderRuntimeSettings(
    providerIds: ProviderId[],
    mutation: (settings: ClaudianSettings) => void | Promise<void>,
    onApplied?: () => void | Promise<void>,
  ): Promise<void>;
  getResolvedProviderCliPath(
    providerId: ProviderId,
    context?: ProviderCliResolutionContext,
  ): Promise<string | null>;
  runProviderExecutionTransition<T>(
    providerIds: ProviderId[],
    mutation: (scope: ProviderExecutionTransitionScope) => Promise<T>,
    parentScope?: ProviderExecutionTransitionScope,
  ): Promise<T>;
  notifyProviderChatOptionsChanged(providerId: ProviderId): void;
}

/** Delegates provider-facing capabilities to the application composition root. */
export class ClaudianProviderHost implements ProviderHost {
  constructor(private readonly plugin: ClaudianProviderHostDependencies) {}

  get cliLifecycle(): ProviderCliLifecyclePort | undefined {
    return this.plugin.cliLifecycle;
  }

  get app() {
    return this.plugin.app;
  }

  get obsidianWorkspace(): ObsidianWorkspaceAdapter {
    return this.plugin.obsidianWorkspace;
  }

  get obsidianWorkspaceToolBridge(): ObsidianWorkspaceToolBridge | undefined {
    return this.plugin.obsidianWorkspaceToolBridge;
  }

  get executionLifecycleRegistry() {
    return this.plugin.executionLifecycleRegistry;
  }

  get settings() {
    return this.plugin.settings;
  }

  get storage() {
    return this.plugin.storage;
  }

  get diagnosticLog(): ProviderDiagnosticLogSink {
    return this.plugin.diagnosticLog;
  }

  get manifest() {
    return this.plugin.manifest;
  }

  saveSettings(): Promise<void> {
    return this.plugin.saveSettings();
  }

  mutateSettings(
    mutation: (settings: ClaudianSettings) => void | Promise<void>,
  ): Promise<void> {
    return this.plugin.mutateSettings(mutation);
  }

  mutateSettingsConditionally(
    mutation: (settings: ClaudianSettings) => boolean | Promise<boolean>,
  ): Promise<void> {
    return this.plugin.mutateSettingsConditionally(mutation);
  }

  loadData(): Promise<unknown> {
    return this.plugin.loadData();
  }

  saveData(data: unknown): Promise<void> {
    return this.plugin.saveData(data);
  }

  normalizeModelVariantSettings(): boolean {
    return this.plugin.normalizeModelVariantSettings();
  }

  getActiveEnvironmentVariables(providerId: ProviderId): string {
    return this.plugin.getActiveEnvironmentVariables(providerId);
  }

  getEnvironmentVariablesForScope(scope: EnvironmentScope): string {
    return this.plugin.getEnvironmentVariablesForScope(scope);
  }

  applyEnvironmentVariables(scope: EnvironmentScope, envText: string): Promise<void> {
    return this.plugin.applyEnvironmentVariables(scope, envText);
  }

  applyEnvironmentVariablesBatch(
    updates: Array<{ scope: EnvironmentScope; envText: string }>,
  ): Promise<void> {
    return this.plugin.applyEnvironmentVariablesBatch(updates);
  }

  applyProviderRuntimeSettings(
    providerIds: ProviderId[],
    mutation: (settings: ClaudianSettings) => void | Promise<void>,
    onApplied?: () => void | Promise<void>,
  ): Promise<void> {
    return this.plugin.applyProviderRuntimeSettings(providerIds, mutation, onApplied);
  }

  async getResolvedProviderCliPath(
    providerId: ProviderId,
    context?: ProviderCliResolutionContext,
  ): Promise<string | null> {
    return this.plugin.getResolvedProviderCliPath(providerId, context);
  }

  runProviderExecutionTransition<T>(
    providerIds: ProviderId[],
    mutation: (scope: ProviderExecutionTransitionScope) => Promise<T>,
    parentScope?: ProviderExecutionTransitionScope,
  ): Promise<T> {
    if (!parentScope) {
      return this.plugin.runProviderExecutionTransition(providerIds, mutation);
    }
    return this.plugin.runProviderExecutionTransition(
      providerIds,
      mutation,
      parentScope,
    );
  }

  notifyProviderChatOptionsChanged(providerId: ProviderId): void {
    void this.plugin.notifyProviderChatOptionsChanged(providerId);
  }

  getRuntimeHost(providerId: ProviderId): ProviderRuntimeHost {
    const plugin = this.plugin;
    return {
      get config() {
        return structuredClone(getProviderConfig(plugin.settings, providerId));
      },
      get selection() {
        return getProviderSelectionInputs(plugin.settings, providerId);
      },
      get environmentText() {
        return plugin.getActiveEnvironmentVariables(providerId);
      },
      get clientVersion() {
        return plugin.manifest?.version;
      },
      get workingDirectory() {
        return getVaultPath(plugin.app) ?? process.cwd();
      },
      resolveCliPath: context => plugin.getResolvedProviderCliPath(providerId, context),
    };
  }

  getRuntimeConfigWriter(providerId: ProviderId): ProviderConfigWriter {
    const plugin = this.plugin;
    return {
      async updateConfig(mutation) {
        let changed = false;
        await plugin.mutateSettingsConditionally(async (settings) => {
          const config = structuredClone(getProviderConfig(settings, providerId));
          changed = await mutation(config, getProviderSelectionInputs(settings, providerId));
          if (changed) setProviderConfig(settings, providerId, structuredClone(config));
          return changed;
        });
        return changed;
      },
      notifyChatOptionsChanged: () => plugin.notifyProviderChatOptionsChanged(providerId),
    };
  }
}
