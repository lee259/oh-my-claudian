import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import { createCodexCatalogHost, createCodexDiscoveryHost } from '@/providers/codex/app/CodexCatalogHost';

import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import type {
  ProviderCliResolver,
  ProviderModelCatalogRefreshResult,
  ProviderTransitionOwnerContext,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import type { VaultFileAdapter } from '../../../core/storage/VaultFileAdapter';
import { CodexAgentMentionProvider } from '../agents/CodexAgentMentionProvider';
import { CodexSkillCatalog } from '../commands/CodexSkillCatalog';
import { CodexThreadArchiveService } from '../history/CodexThreadArchiveService';
import { createCodexQuota } from '../runtime/CodexAccountQuota';
import { CodexCliResolver } from '../runtime/CodexCliResolver';
import { CodexModelCatalogCoordinator } from '../runtime/CodexModelCatalogCoordinator';
import { CodexModelDiscoveryService } from '../runtime/CodexModelDiscoveryService';
import { getCodexProviderSettings } from '../settings';
import { CodexSkillListingService } from '../skills/CodexSkillListingService';
import { CodexSubagentStorage } from '../storage/CodexSubagentStorage';
import { codexSettingsTabRenderer } from '../ui/CodexSettingsTab';

export interface CodexWorkspaceServices extends ProviderWorkspaceServices {
  subagentStorage: CodexSubagentStorage;
  commandCatalog: ProviderCommandCatalog;
  agentMentionProvider: CodexAgentMentionProvider;
  cliResolver: ProviderCliResolver;
  modelCatalogCoordinator: CodexModelCatalogCoordinator;
  refreshModelCatalog(
    context?: ProviderTransitionOwnerContext,
  ): Promise<ProviderModelCatalogRefreshResult>;
  dispose(): Promise<void>;
}

export interface CodexWorkspaceServicesOptions {
  readonly modelCatalogCoordinator?: CodexModelCatalogCoordinator;
  readonly skillListingService?: CodexSkillListingService;
}

function createCodexCliResolver(): ProviderCliResolver {
  return new CodexCliResolver();
}

export async function createCodexWorkspaceServices(
  plugin: ProviderHost,
  vaultAdapter: VaultFileAdapter,
  options: CodexWorkspaceServicesOptions = {},
): Promise<CodexWorkspaceServices> {
  const subagentStorage = new CodexSubagentStorage(vaultAdapter);
  const agentMentionProvider = new CodexAgentMentionProvider(subagentStorage);

  const skillListProvider = options.skillListingService
    ?? new CodexSkillListingService(plugin);
  const modelCatalogCoordinator = options.modelCatalogCoordinator
    ?? new CodexModelCatalogCoordinator(
      createCodexCatalogHost(plugin),
      new CodexModelDiscoveryService(createCodexDiscoveryHost(plugin)),
    );
  const commandCatalog = new CodexSkillCatalog(skillListProvider);
  const sessionArchive = new CodexThreadArchiveService(plugin);
  const accountQuota = createCodexQuota(createProviderLaunchHost(plugin, 'codex'));
  const unregisterTransitionHook = plugin.executionLifecycleRegistry
    .registerTransitionHook('codex', {
      beforeTransition: async () => {
        accountQuota.suspend();
        modelCatalogCoordinator.beginEnvironmentTransition();
        skillListProvider.beginEnvironmentTransition();
        sessionArchive.beginEnvironmentTransition();
        await Promise.all([
          modelCatalogCoordinator.quiesceForEnvironmentChange(),
          skillListProvider.quiesceForEnvironmentChange(),
          sessionArchive.quiesceForEnvironmentChange(),
        ]);
      },
      afterTransition: () => {
        accountQuota.resume();
        modelCatalogCoordinator.endEnvironmentTransition();
        skillListProvider.endEnvironmentTransition();
        sessionArchive.endEnvironmentTransition();
      },
    });
  let disposePromise: Promise<void> | null = null;

  if (getCodexProviderSettings(plugin.settings).enabled) {
    plugin.app.workspace.onLayoutReady(() => {
      void modelCatalogCoordinator.ensureFresh('layout-ready');
    });
  }

  return {
    accountQuota,
    subagentStorage,
    commandCatalog,
    sessionArchive,
    agentMentionProvider,
    cliResolver: createCodexCliResolver(),
    modelCatalogCoordinator,
    settingsTabRenderer: codexSettingsTabRenderer,
    refreshAgentMentions: async () => {
      await agentMentionProvider.loadAgents();
    },
    refreshModelCatalog: async context => modelCatalogCoordinator.refreshModelCatalog(context),
    prepareSettings: async () => agentMentionProvider.loadAgents(),
    dispose() {
      if (disposePromise) return disposePromise;
      accountQuota.suspend();
      unregisterTransitionHook();
      disposePromise = Promise.all([
        modelCatalogCoordinator.dispose(),
        skillListProvider.dispose(),
        sessionArchive.dispose(),
      ]).then(() => undefined);
      return disposePromise;
    },
  };
}

export const codexWorkspaceRegistration: ProviderWorkspaceRegistration<CodexWorkspaceServices> = {
  providesSessionArchive: true,
  initialize: async ({ plugin, vaultAdapter }) => createCodexWorkspaceServices(
    plugin,
    vaultAdapter,
  ),
};

export { getCodexWorkspaceServices,maybeGetCodexWorkspaceServices } from './workspaceAccess';
