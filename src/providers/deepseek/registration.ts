import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import { NOOP_TASK_RESULT_INTERPRETER } from '@/core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '@/core/providers/providerConfig';
import { hasStoredConfigNormalization } from '@/core/providers/settings/storedSettings';
import type { ProviderModule } from '@/core/providers/types';

import { deepseekWorkspaceRegistration, getDeepSeekWorkspaceServices } from './app/DeepSeekWorkspaceServices';
import { DEEPSEEK_PROVIDER_CAPABILITIES } from './capabilities';
import type { DeepSeekCommandCatalog } from './commands/DeepSeekCommandCatalog';
import { deepseekSettingsReconciler } from './env/DeepSeekSettingsReconciler';
import { DeepSeekExecutionBackend } from './execution/DeepSeekExecutionBackend';
import { DeepSeekConversationHistoryService } from './history/DeepSeekConversationHistoryService';
import { deepseekSubagentAdapter } from './normalization/DeepSeekSubagents';
import { deepseekCliLifecycle } from './runtime/DeepSeekCliLifecycle';
import { getDeepSeekHome } from './runtime/DeepSeekHome';
import {
  getDeepSeekProviderSettings,
  projectDeepSeekCliInputs,
  updateDeepSeekProviderSettings,
} from './settings';
import { deepseekChatUIConfig } from './ui/DeepSeekChatUIConfig';

export const deepseekProviderRegistration: ProviderModule = {
  officialSkillRoot: '.agents/skills',
  async getUserSkillLocations(environment, cwd = process.cwd()) {
    const home = environment.HOME || environment.USERPROFILE || homedir();
    const native = getDeepSeekHome(environment, cwd);
    return { userRoots: [
      resolve(cwd, native, 'skills'),
      resolve(cwd, environment.DSH_AGENTS_HOME || join(home, '.agents'), 'skills'),
    ] };
  },
  cliLifecycle: deepseekCliLifecycle,
  id: 'deepseek', displayName: 'DeepSeek Harness', blankTabOrder: 13,
  isEnabled: settings => getDeepSeekProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => { updateDeepSeekProviderSettings(settings, { enabled }); },
  projectCliInputs: projectDeepSeekCliInputs,
  modelPolicy: createModelPolicy(deepseekChatUIConfig),
  chatUIConfig: deepseekChatUIConfig,
  capabilities: DEEPSEEK_PROVIDER_CAPABILITIES,
  environmentKeyPatterns: [/^DSH_/i, /^DEEPSEEK_/i],
  createExecutionBackend: host => new DeepSeekExecutionBackend(createProviderWorkerHost(host, 'deepseek', 'bridge'), () => getDeepSeekWorkspaceServices().deepseek, getDeepSeekWorkspaceServices().commandCatalog as DeepSeekCommandCatalog),
  historyService: new DeepSeekConversationHistoryService(async () => {
    return getDeepSeekWorkspaceServices().deepseek;
  }),
  subagentAdapter: deepseekSubagentAdapter,
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: deepseekWorkspaceRegistration,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost'],
    normalizeStored(target, stored) {
      const previous = getProviderConfig(stored, 'deepseek');
      updateDeepSeekProviderSettings(target, getDeepSeekProviderSettings(stored));
      return hasStoredConfigNormalization(previous, getProviderConfig(target, 'deepseek'));
    },
  },
  settingsReconciler: deepseekSettingsReconciler,
};
