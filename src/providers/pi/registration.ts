import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import {
  getPiWorkspaceServices,
  piWorkspaceRegistration,
} from './app/PiWorkspaceServices';
import { PI_PROVIDER_CAPABILITIES } from './capabilities';
import { piSettingsReconciler } from './env/PiSettingsReconciler';
import { PiExecutionBackend } from './execution/PiExecutionBackend';
import { PiConversationHistoryService } from './history/PiConversationHistoryService';
import { piCliLifecycle } from './runtime/PiCliLifecycle';
import {
  getPiProviderSettings,
  isPiProviderEnabled,
  projectPiCliInputs,
  updatePiProviderSettings,
} from './settings';
import { ObsidianPiExtensionUiRenderer } from './ui/ObsidianPiExtensionUiRenderer';
import { piChatUIConfig } from './ui/PiChatUIConfig';

export const piProviderRegistration: ProviderModule = {
  officialSkillCommands: name => [`skill:${name}`],
  officialSkillRoot: '.agents/skills',
  async getUserSkillLocations(environment, cwd = process.cwd()) {
    const home = environment.HOME || environment.USERPROFILE || homedir();
    const native = environment.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent');
    return { userRoots: [
      resolve(cwd, native, 'skills'),
      resolve(cwd, join(home, '.agents'), 'skills'),
    ] };
  },
  cliLifecycle: piCliLifecycle,
  id: 'pi',
  blankTabOrder: 11,
  capabilities: PI_PROVIDER_CAPABILITIES,
  projectCliInputs: projectPiCliInputs,
  modelPolicy: createModelPolicy(piChatUIConfig),
  chatUIConfig: piChatUIConfig,
  createExecutionBackend: (plugin) => new PiExecutionBackend(
    createProviderWorkerHost(plugin, 'pi', 'bridge'),
    getPiWorkspaceServices(),
    { extensionUiRenderer: new ObsidianPiExtensionUiRenderer(plugin.app) },
  ),
  resolveTitleGenerationModel: (plugin) => {
    const settings = plugin.settings as unknown as Record<string, unknown>;
    const titleModel = typeof settings.titleGenerationModel === 'string'
      ? settings.titleGenerationModel
      : '';
    return piChatUIConfig.ownsModel(titleModel, settings) ? titleModel : undefined;
  },
  displayName: 'Pi',
  environmentKeyPatterns: [/^PI_/i],
  historyService: new PiConversationHistoryService(),
  isEnabled: isPiProviderEnabled,
  setEnabled: (settings, enabled) => updatePiProviderSettings(settings, { enabled }),
  settingsReconciler: piSettingsReconciler,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'pi');
      updatePiProviderSettings(target, getPiProviderSettings(stored));
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'pi'),
      );
    },
  },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: piWorkspaceRegistration,
};
