import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

import { getProviderConfig } from '../../core/providers/providerConfig';
import { assessProviderReadiness } from '../../core/providers/ProviderReadiness';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import { parseEnvironmentVariables } from '../../utils/env';
import {
  claudeWorkspaceRegistration,
  getClaudeWorkspaceServices,
} from './app/ClaudeWorkspaceServices';
import { CLAUDE_PROVIDER_CAPABILITIES } from './capabilities';
import { resolveClaudeConfigDir } from './config/ClaudeConfigDir';
import { claudeSettingsReconciler } from './env/ClaudeSettingsReconciler';
import { ClaudeExecutionBackend } from './execution/ClaudeExecutionBackend';
import { ClaudeConversationHistoryService } from './history/ClaudeConversationHistoryService';
import { ClaudeSubagentHistoryService } from './history/ClaudeSubagentHistoryService';
import {
  findClaudeModelOption,
  getClaudeModelOptions,
  resolveClaudeModelSelection,
} from './modelOptions';
import { toClaudeRuntimeModelId } from './modelSelection';
import { claudeCliLifecycle } from './runtime/ClaudeCliLifecycle';
import { ClaudeTaskResultInterpreter } from './runtime/ClaudeTaskResultInterpreter';
import {
  getClaudeProviderSettings,
  projectClaudeCliInputs,
  updateClaudeProviderSettings,
} from './settings';
import { ClaudeSkillMigration } from './skills/ClaudeSkillMigration';
import { readFileEditEvidence } from './stream/readFileEditEvidence';
import { claudeSubagentAdapter } from './subagentAdapter';
import { claudeChatUIConfig } from './ui/ClaudeChatUIConfig';

const LEGACY_CLAUDE_1M_SETTINGS = ['enableOpus1M', 'enableSonnet1M'] as const;

export const claudeProviderRegistration: ProviderModule = {
  officialSkillRoot: '.claude/skills',
  async getUserSkillLocations(environment) {
    const home = resolveClaudeConfigDir({ environment });
    const disabled: string[] = [];
    try {
      const config = JSON.parse(await readFile(join(home, 'settings.json'), 'utf8')) as { skillOverrides?: Record<string, string> };
      for (const [name, value] of Object.entries(config.skillOverrides ?? {})) {
        if (value === 'off') disabled.push(name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { userRoots: [join(home, 'skills')], disabled };
  },
  cliLifecycle: claudeCliLifecycle,
  id: 'claude',
  displayName: 'Claude Code',
  blankTabOrder: 20,
  isEnabled: settings => getClaudeProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateClaudeProviderSettings(settings, { enabled }),
  readFileEditEvidence,
  capabilities: CLAUDE_PROVIDER_CAPABILITIES,
  environmentKeyPatterns: [/^ANTHROPIC_/i, /^CLAUDE_/i],
  projectCliInputs: projectClaudeCliInputs,
  modelPolicy: createModelPolicy(claudeChatUIConfig),
  chatUIConfig: claudeChatUIConfig,
  collectDiagnostics: async (context) => {
    const settings = getClaudeProviderSettings(context.settings);
    const cliPath = context.resolveCliPath ? await context.resolveCliPath() : null;
    const modelOptions = getClaudeModelOptions(context.settings);
    return {
      readiness: assessProviderReadiness({
        cliPath,
        discoveredModelCount: modelOptions.length,
        enabled: settings.enabled,
        selectedModelCount: resolveClaudeModelSelection(
          context.settings,
          context.selectedModel ?? settings.defaultModel,
        ) ? 1 : 0,
      }),
      environment: {
        cliPathConfigured: Boolean(cliPath || settings.cliPath),
        workingDirectoryAvailable: true,
      },
    };
  },
  settingsReconciler: claudeSettingsReconciler,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost'],
    legacyTopLevelFields: [
      'claudeSafeMode',
      'claudeCliPath',
      'claudeCliPathsByHost',
      'loadUserClaudeSettings',
      'lastClaudeModel',
      'enableChrome',
      'enableBangBash',
      ...LEGACY_CLAUDE_1M_SETTINGS,
      'environmentVariables',
      'lastEnvHash',
    ],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'claude');
      const removedLegacy1MSettings = LEGACY_CLAUDE_1M_SETTINGS.some(key => key in storedConfig);
      updateClaudeProviderSettings(target, getClaudeProviderSettings(stored));
      return removedLegacy1MSettings || hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'claude'),
      );
    },
  },
  createExecutionBackend: (plugin) => {
    const workspace = getClaudeWorkspaceServices();
    return new ClaudeExecutionBackend(createProviderWorkerHost(plugin, 'claude', 'tools'), workspace);
  },
  createSubagentHistoryService: plugin => new ClaudeSubagentHistoryService(plugin),
  createSkillMigrationService: files => new ClaudeSkillMigration(files),
  resolveTitleGenerationModel: (plugin) => {
    const titleModel = plugin.settings.titleGenerationModel;
    const titleOption = titleModel
      ? findClaudeModelOption(getClaudeModelOptions(plugin.settings), titleModel)
      : undefined;
    if (titleOption) {
      return toClaudeRuntimeModelId(titleOption.value);
    }
    const envVars = parseEnvironmentVariables(
      plugin.getActiveEnvironmentVariables('claude'),
    );
    return envVars.ANTHROPIC_DEFAULT_HAIKU_MODEL || 'claude-haiku-4-5';
  },
  historyService: new ClaudeConversationHistoryService(),
  taskResultInterpreter: new ClaudeTaskResultInterpreter(),
  subagentAdapter: claudeSubagentAdapter,
  workspace: claudeWorkspaceRegistration,
};
