import { createClaudeCatalogHost } from '@/providers/claude/app/ClaudeCatalogHost';

import { McpServerManager } from '../../../core/mcp/McpServerManager';
import type { ProviderCommandCatalog } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderVaultEntryRepository } from '../../../core/providers/commands/ProviderVaultEntryRepository';
import type { ProviderHost } from '../../../core/providers/ProviderHost';
import type {
  AppAgentManager,
  AppAgentStorage,
  AppMcpStorage,
  AppPluginManager,
  ProviderCliResolver,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from '../../../core/providers/types';
import type { VaultFileAdapter } from '../../../core/storage/VaultFileAdapter';
import { parseEnvironmentVariables } from '../../../utils/env';
import { getVaultPath } from '../../../utils/path';
import { AgentManager } from '../agents/AgentManager';
import {
  ClaudeCommandCatalog,
  type CommandProbe,
} from '../commands/ClaudeCommandCatalog';
import { probeRuntimeCommands } from '../commands/probeRuntimeCommands';
import { resolveClaudeConfigDir } from '../config/ClaudeConfigDir';
import { PluginManager } from '../plugins/PluginManager';
import { createClaudeQuota } from '../runtime/ClaudeAccountQuota';
import { ClaudeCliResolver } from '../runtime/ClaudeCliResolver';
import { ClaudeModelCatalog } from '../runtime/ClaudeModelCatalog';
import { StorageService } from '../storage/StorageService';
import { claudeSettingsTabRenderer } from '../ui/ClaudeSettingsTab';

export interface ClaudeWorkspaceServices extends ProviderWorkspaceServices {
  claudeStorage: StorageService;
  cliResolver: ProviderCliResolver;
  mcpStorage: AppMcpStorage;
  mcpManager: McpServerManager;
  pluginManager: AppPluginManager;
  agentStorage: AppAgentStorage;
  agentManager: AppAgentManager;
  commandCatalog: ProviderCommandCatalog;
  vaultCommandRepository: ProviderVaultEntryRepository;
  agentMentionProvider: AppAgentManager;
  dispose(): Promise<void>;
}

export interface ClaudeWorkspaceServicesOptions {
  readonly commandProbe?: CommandProbe;
}

export async function createClaudeWorkspaceServices(
  plugin: ProviderHost,
  adapter: VaultFileAdapter,
  options: ClaudeWorkspaceServicesOptions = {},
): Promise<ClaudeWorkspaceServices> {
  const claudeStorage = new StorageService(plugin, adapter);

  const cliResolver = new ClaudeCliResolver();
  const modelCatalog = new ClaudeModelCatalog(createClaudeCatalogHost(plugin));
  const mcpStorage = claudeStorage.mcp;
  const mcpManager = new McpServerManager(mcpStorage);

  const vaultPath = getVaultPath(plugin.app) ?? '';
  const getClaudeConfigDir = () => resolveClaudeConfigDir({
    environment: {
      ...process.env,
      ...parseEnvironmentVariables(plugin.getActiveEnvironmentVariables('claude')),
    },
    hostPlatform: process.platform,
    vaultPath,
  });
  const pluginManager = new PluginManager(
    vaultPath,
    claudeStorage.ccSettings,
    getClaudeConfigDir,
  );

  const agentStorage = claudeStorage.agents;
  const agentManager = new AgentManager(vaultPath, pluginManager, getClaudeConfigDir);

  const commandCatalog = new ClaudeCommandCatalog(
    claudeStorage.commands,
    claudeStorage.skills,
    options.commandProbe ?? (signal => probeRuntimeCommands(plugin, signal)),
  );
  const accountQuota = createClaudeQuota(createClaudeCatalogHost(plugin), getClaudeConfigDir);
  const unregisterTransitionHook = plugin.executionLifecycleRegistry
    .registerTransitionHook('claude', {
      beforeTransition: async () => {
        accountQuota.suspend();
        await modelCatalog.cancel();
        await commandCatalog.beginEnvironmentTransition();
      },
      afterTransition: () => {
        accountQuota.resume();
        commandCatalog.endEnvironmentTransition();
      },
    });
  let disposePromise: Promise<void> | null = null;

  return {
    accountQuota,
    claudeStorage,
    cliResolver,
    mcpStorage,
    mcpServerManager: mcpManager,
    mcpManager,
    pluginManager,
    agentStorage,
    agentManager,
    commandCatalog,
    vaultCommandRepository: commandCatalog,
    agentMentionProvider: agentManager,
    refreshModelCatalog: context => modelCatalog.refresh(context?.signal),
    settingsTabRenderer: claudeSettingsTabRenderer,
    refreshAgentMentions: async () => {
      await pluginManager.loadPlugins();
      await agentManager.loadAgents();
    },
    prepareSettings: async () => {
      await Promise.all([
        mcpManager.loadServers(),
        pluginManager.loadPlugins(),
      ]);
      await agentManager.loadAgents();
    },
    dispose() {
      if (disposePromise) return disposePromise;
      accountQuota.suspend();
      unregisterTransitionHook();
      disposePromise = Promise.all([commandCatalog.dispose(), modelCatalog.dispose()])
        .then(() => undefined);
      return disposePromise;
    },
  };
}

export const claudeWorkspaceRegistration: ProviderWorkspaceRegistration<ClaudeWorkspaceServices> = {
  initialize: async ({ plugin, vaultAdapter }) => createClaudeWorkspaceServices(plugin, vaultAdapter),
};

export { getClaudeWorkspaceServices,maybeGetClaudeWorkspaceServices } from './workspaceAccess';
