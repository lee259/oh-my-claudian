import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createOpencodeWorkerHost } from '@/providers/opencode/app/OpencodeWorkerHost';

import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getOpencodeWorkspaceServices,
  opencodeWorkspaceRegistration,
} from './app/OpencodeWorkspaceServices';
import { getOpencodeConversationCapabilities, OPENCODE_PROVIDER_CAPABILITIES } from './capabilities';
import { opencodeSettingsReconciler } from './env/OpencodeSettingsReconciler';
import { OpencodeExecutionBackend } from './execution/OpencodeExecutionBackend';
import { OpencodeConversationHistoryService } from './history/OpencodeConversationHistoryService';
import { decodeOpencodeModelId } from './models';
import { opencodeCliLifecycle } from './runtime/OpencodeCliLifecycle';
import { opencodeTaskResultInterpreter } from './runtime/OpencodeTaskResultInterpreter';
import {
  getOpencodeProviderSettings,
  projectOpencodeCliInputs,
  updateOpencodeProviderSettings,
} from './settings';
import { opencodeSubagentAdapter } from './subagentAdapter';
import { opencodeChatUIConfig } from './ui/OpencodeChatUIConfig';

export const opencodeProviderRegistration: ProviderModule = {
  officialSkillRoot: '.agents/skills',
  async getUserSkillLocations(environment, cwd = process.cwd()) {
    const home = environment.HOME || environment.USERPROFILE || homedir();
    const native = join(environment.XDG_CONFIG_HOME || join(home, '.config'), 'opencode');
    return { userRoots: [
      resolve(cwd, native, 'skills'),
      resolve(cwd, join(home, '.agents'), 'skills'),
    ] };
  },
  cliLifecycle: opencodeCliLifecycle,
  id: 'opencode',
  blankTabOrder: 10,
  capabilities: OPENCODE_PROVIDER_CAPABILITIES,
  getConversationCapabilities: getOpencodeConversationCapabilities,
  projectCliInputs: projectOpencodeCliInputs,
  modelPolicy: createModelPolicy(opencodeChatUIConfig),
  chatUIConfig: opencodeChatUIConfig,
  createExecutionBackend: (plugin) => {
    const workspace = getOpencodeWorkspaceServices();
    return new OpencodeExecutionBackend(createOpencodeWorkerHost(plugin, 'execution'), {
      commandCatalog: workspace.commandCatalog,
      refreshModelCatalog: (signal) => workspace.metadataService.loadCatalog(signal),
    });
  },
  resolveTitleGenerationModel: (plugin) => {
    const settings = plugin.settings as unknown as Record<string, unknown>;
    const titleModel = typeof settings.titleGenerationModel === 'string'
      ? settings.titleGenerationModel
      : '';
    return opencodeChatUIConfig.ownsModel(titleModel, settings)
      ? decodeOpencodeModelId(titleModel) ?? undefined
      : undefined;
  },
  displayName: 'OpenCode',
  environmentKeyPatterns: [/^OPENCODE_/i],
  historyService: new OpencodeConversationHistoryService(),
  isEnabled: (settings) => getOpencodeProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateOpencodeProviderSettings(settings, { enabled }),
  settingsReconciler: opencodeSettingsReconciler,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'opencode');
      const normalized = getOpencodeProviderSettings(stored);
      updateOpencodeProviderSettings(target, {
        ...normalized,
      });
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'opencode'),
      );
    },
  },
  taskResultInterpreter: opencodeTaskResultInterpreter,
  subagentAdapter: opencodeSubagentAdapter,
  workspace: opencodeWorkspaceRegistration,
};
