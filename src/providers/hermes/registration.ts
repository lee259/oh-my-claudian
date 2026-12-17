import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse } from 'yaml';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import { NOOP_TASK_RESULT_INTERPRETER } from '@/core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '@/core/providers/providerConfig';
import { hasStoredConfigNormalization } from '@/core/providers/settings/storedSettings';
import type { ProviderModule } from '@/core/providers/types';

import { hermesCliLifecycle } from './app/HermesCliLifecycle';
import { hermesWorkspaceRegistration, maybeGetHermesWorkspaceServices } from './app/HermesWorkspaceServices';
import { HERMES_PROVIDER_CAPABILITIES } from './capabilities';
import { hermesSettingsReconciler } from './env/HermesSettingsReconciler';
import { HermesExecutionBackend } from './execution/HermesExecutionBackend';
import { HermesConversationHistoryService } from './history/HermesConversationHistoryService';
import { resolveHermesHome } from './history/HermesHistoryStore';
import {
  getHermesProviderSettings,
  projectHermesCliInputs,
  updateHermesProviderSettings,
} from './settings';
import { hermesChatUIConfig } from './ui/HermesChatUIConfig';
export const hermesProviderRegistration: ProviderModule = {
  officialSkillRoot: '.agents/skills',
  async getUserSkillLocations(environment) {
    const home = resolveHermesHome({ environment, hostPlatform: process.platform });
    const disabled: string[] = [];
    try {
      const config = parse(await readFile(join(home, 'config.yaml'), 'utf8')) as {
        skills?: { disabled?: unknown; platform_disabled?: Record<string, unknown> };
      };
      const platform = environment.HERMES_PLATFORM || environment.HERMES_SESSION_PLATFORM || '';
      for (const values of [config?.skills?.disabled, config?.skills?.platform_disabled?.[platform]]) {
        for (const name of [values].flat()) if (typeof name === 'string') disabled.push(name);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { userRoots: [join(home, 'skills')], disabled };
  },
  id: 'hermes', displayName: 'Hermes', blankTabOrder: 12,
  capabilities: HERMES_PROVIDER_CAPABILITIES,
  projectCliInputs: projectHermesCliInputs,
  modelPolicy: createModelPolicy(hermesChatUIConfig),
  chatUIConfig: hermesChatUIConfig,
  cliLifecycle: hermesCliLifecycle, createExecutionBackend: plugin => new HermesExecutionBackend(createProviderWorkerHost(plugin, 'hermes', 'execution'), {
    commandCatalog: maybeGetHermesWorkspaceServices()?.commandCatalog ?? undefined,
  }),
  historyService: new HermesConversationHistoryService(),
  environmentKeyPatterns: [/^HERMES_/i],
  isEnabled: settings => getHermesProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateHermesProviderSettings(settings, { enabled }),
  settingsReconciler: hermesSettingsReconciler,
  settingsStorage: { hostScopedFields: ['cliPathsByHost'], normalizeStored(target, stored) {
    const config = getProviderConfig(stored, 'hermes');
    updateHermesProviderSettings(target, getHermesProviderSettings(stored));
    return hasStoredConfigNormalization(config, getProviderConfig(target, 'hermes'));
  } },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER, workspace: hermesWorkspaceRegistration,
};
