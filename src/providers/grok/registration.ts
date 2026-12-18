import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { ProviderWorkspaceRegistry } from '../../core/providers/ProviderWorkspaceRegistry';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import type { GrokWorkspaceServices } from './app/GrokWorkspaceServices';
import {
  getGrokWorkspaceServices,
  grokWorkspaceRegistration,
} from './app/GrokWorkspaceServices';
import { getGrokConversationCapabilities, GROK_PROVIDER_CAPABILITIES } from './capabilities';
import { grokSettingsReconciler } from './env/GrokSettingsReconciler';
import { GrokExecutionBackend } from './execution/GrokExecutionBackend';
import { GrokConversationHistoryService } from './history/GrokConversationHistoryService';
import { isGrokModelSelectionId } from './models';
import { grokSubagentLifecycleAdapter } from './normalization/grokSubagentNormalization';
import { GrokCliBuildDetector } from './runtime/GrokCliBuild';
import { grokCliLifecycle } from './runtime/GrokCliLifecycle';
import {
  getGrokProviderSettings,
  projectGrokCliInputs,
  updateGrokProviderSettings,
} from './settings';
import { grokChatUIConfig } from './ui/GrokChatUIConfig';

const cliBuild = new GrokCliBuildDetector();

export const grokProviderRegistration: ProviderModule = {
  officialSkillRoot: '.agents/skills',
  async getUserSkillLocations(environment, cwd = process.cwd()) {
    const home = environment.HOME || environment.USERPROFILE || homedir();
    const native = environment.GROK_HOME || join(home, '.grok');
    return { userRoots: [
      resolve(cwd, native, 'skills'),
      resolve(cwd, join(home, '.agents'), 'skills'),
    ] };
  },
  cliLifecycle: grokCliLifecycle,
  id: 'grok',
  blankTabOrder: 12,
  capabilities: GROK_PROVIDER_CAPABILITIES,
  getConversationCapabilities: getGrokConversationCapabilities,
  projectCliInputs: projectGrokCliInputs,
  modelPolicy: createModelPolicy(grokChatUIConfig),
  chatUIConfig: grokChatUIConfig,
  createExecutionBackend: (plugin) => {
    const workspace = getGrokWorkspaceServices();
    return new GrokExecutionBackend(createProviderWorkerHost(plugin, 'grok', 'execution'), {
      commandCatalog: workspace.commandCatalog,
      modelCatalogCoordinator: workspace.modelCatalogCoordinator,
      cliBuild,
      sessionLeases: workspace.sessionLeases,
    });
  },
  resolveTitleGenerationModel: (plugin) => {
    const model = typeof plugin.settings.titleGenerationModel === 'string'
      ? plugin.settings.titleGenerationModel.trim()
      : '';
    return model && isGrokModelSelectionId(model) ? model : undefined;
  },
  displayName: 'Grok Build',
  environmentKeyPatterns: [/^GROK_/i, /^XAI_/i],
  historyService: new GrokConversationHistoryService(cliBuild, () =>
    (ProviderWorkspaceRegistry.getServices('grok') as GrokWorkspaceServices | null)?.sessionLeases,
  ),
  isEnabled: settings => getGrokProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateGrokProviderSettings(settings, { enabled }),
  settingsReconciler: grokSettingsReconciler,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost', 'catalogsByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'grok');
      updateGrokProviderSettings(target, getGrokProviderSettings(stored));
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'grok'),
      );
    },
  },
  subagentAdapter: grokSubagentLifecycleAdapter,
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: grokWorkspaceRegistration,
};
