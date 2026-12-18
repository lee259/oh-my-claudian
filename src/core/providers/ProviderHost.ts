import type { App } from 'obsidian';

import type { SharedAppStorage } from '../bootstrap/storage';
import type {
  ProviderExecutionLifecycleRegistry,
  ProviderExecutionTransitionScope,
} from '../execution';
import type { ObsidianWorkspaceAdapter } from '../obsidian/ObsidianWorkspaceAdapter';
import type { ObsidianWorkspaceToolBridge } from '../obsidian/ObsidianWorkspaceToolBridge';
import type { ClaudianSettings } from '../types';
import type { EnvironmentScope } from '../types/settings';
import type { ProviderCliLifecyclePort } from './cli/ProviderCliLifecycle';
import type { ProviderDiagnosticLogSink } from './ProviderDiagnosticLog';
import type { ProviderConfigWriter, ProviderRuntimeHost } from './ProviderRuntimeHost';
import type { ProviderCliResolutionContext, ProviderId } from './types';

/**
 * Application capabilities available to provider adapters.
 *
 * The host deliberately excludes plugin lifecycle, command registration, and
 * conversation ownership. Providers receive only the settings, environment,
 * path, CLI, storage, and interaction capabilities they currently consume.
 */
export interface ProviderHost {
  readonly cliLifecycle?: ProviderCliLifecyclePort;
  readonly app: App;
  readonly obsidianWorkspace: ObsidianWorkspaceAdapter;
  readonly obsidianWorkspaceToolBridge?: ObsidianWorkspaceToolBridge;
  readonly executionLifecycleRegistry: ProviderExecutionLifecycleRegistry;
  readonly settings: ClaudianSettings;
  readonly storage: SharedAppStorage;
  readonly diagnosticLog?: ProviderDiagnosticLogSink;
  readonly manifest?: { version?: string };

  saveSettings(): Promise<void>;
  mutateSettings(
    mutation: (settings: ClaudianSettings) => void | Promise<void>,
  ): Promise<void>;
  /** Returning false discards the mutation without persisting any settings changes. */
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
  /**
   * Persists runtime inputs, their reconciled fingerprints, and any durable
   * session-invalidation marker in one settings transaction.
   */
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

  /** Provider-scoped view for provider-owned configuration and metadata services. */
  getRuntimeHost(providerId: ProviderId): ProviderRuntimeHost;
  getRuntimeConfigWriter(providerId: ProviderId): ProviderConfigWriter;
}
