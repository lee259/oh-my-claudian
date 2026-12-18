import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { createModelPolicy } from '@/core/providers/createModelPolicy';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

import { NOOP_TASK_RESULT_INTERPRETER } from '../../core/providers/NoopTaskResultInterpreter';
import { getProviderConfig } from '../../core/providers/providerConfig';
import { hasStoredConfigNormalization } from '../../core/providers/settings/storedSettings';
import type { ProviderModule } from '../../core/providers/types';
import { cursorWorkspaceRegistration } from './app/CursorWorkspaceServices';
import { CURSOR_PROVIDER_CAPABILITIES } from './capabilities';
import { cursorSettingsReconciler } from './env/CursorSettingsReconciler';
import { CursorExecutionBackend } from './execution/CursorExecutionBackend';
import { CursorConversationHistoryService } from './history/CursorConversationHistoryService';
import { cursorCliLifecycle } from './runtime/CursorCliLifecycle';
import {
  getCursorProviderSettings,
  projectCursorCliInputs,
  updateCursorProviderSettings,
} from './settings';
import { cursorChatUIConfig } from './ui/CursorChatUIConfig';

export const cursorProviderRegistration: ProviderModule = {
  officialSkillRoot: '.agents/skills',
  async getUserSkillLocations(environment, cwd = process.cwd()) {
    const home = environment.HOME || environment.USERPROFILE || homedir();
    const native = join(home, '.cursor');
    return { userRoots: [
      resolve(cwd, native, 'skills'),
      resolve(cwd, join(home, '.agents'), 'skills'),
    ] };
  },
  cliLifecycle: cursorCliLifecycle,
  id: 'cursor',
  blankTabOrder: 12,
  capabilities: CURSOR_PROVIDER_CAPABILITIES,
  projectCliInputs: projectCursorCliInputs,
  modelPolicy: createModelPolicy(cursorChatUIConfig),
  chatUIConfig: cursorChatUIConfig,
  createExecutionBackend: plugin => new CursorExecutionBackend(createProviderWorkerHost(plugin, 'cursor', 'execution')),
  displayName: 'Cursor',
  environmentKeyPatterns: [/^CURSOR_/i],
  historyService: new CursorConversationHistoryService(),
  isEnabled: settings => getCursorProviderSettings(settings).enabled,
  setEnabled: (settings, enabled) => updateCursorProviderSettings(settings, { enabled }),
  settingsReconciler: cursorSettingsReconciler,
  settingsStorage: {
    hostScopedFields: ['cliPathsByHost'],
    normalizeStored(target, stored) {
      const storedConfig = getProviderConfig(stored, 'cursor');
      updateCursorProviderSettings(target, getCursorProviderSettings(stored));
      return hasStoredConfigNormalization(
        storedConfig,
        getProviderConfig(target, 'cursor'),
      );
    },
  },
  taskResultInterpreter: NOOP_TASK_RESULT_INTERPRETER,
  workspace: cursorWorkspaceRegistration,
};
