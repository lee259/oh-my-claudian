import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { getVaultPath } from '../../../utils/path';
import { StreamController } from '../controllers/StreamController';
import { getTabProviderId } from './providerResolution';
import type { TabData } from './types';

export type TabBackgroundWorkEnqueuer = (
  work: () => Promise<void>,
) => Promise<void> | null;

/**
 * Creates the stream controller for a tab from its already allocated runtime.
 * Provider history recovery stays behind the provider registry; the caller
 * supplies only the tab background-work queue adapter.
 */
export function createTabStreamController(
  tab: TabData,
  plugin: ChatFeatureHost,
  enqueueBackgroundWork: TabBackgroundWorkEnqueuer,
): StreamController {
  const { state, services } = tab;
  return new StreamController({
    plugin,
    fileEditUndo: tab.session.fileEditUndo,
    state,
    renderer: tab.session.messagePresentation,
    subagentManager: services.subagentManager,
    getMessagesEl: () => tab.session.messagePresentation.messagesElement,
    getFileContextManager: () => tab.ui.fileContextManager,
    getProviderId: () => getTabProviderId(tab, plugin),
    getProviderSessionId: () => tab.executionCoordinator?.snapshot?.providerSessionId ?? null,
    loadSubagentToolCalls: async (request) => {
      const vaultPath = getVaultPath(plugin.app);
      if (!vaultPath) return undefined;
      const service = ProviderRegistry.createSubagentHistoryService(
        plugin.providerHost,
        request.providerId,
      );
      if (!service) return undefined;
      return service.loadToolCalls({
        providerSessionId: request.providerSessionId,
        subagentId: request.subagentId,
        vaultPath,
      });
    },
    loadSubagentFinalResult: async (request) => {
      const vaultPath = getVaultPath(plugin.app);
      if (!vaultPath) return undefined;
      const service = ProviderRegistry.createSubagentHistoryService(
        plugin.providerHost,
        request.providerId,
      );
      if (!service) return undefined;
      return service.loadFinalResult({
        providerSessionId: request.providerSessionId,
        subagentId: request.subagentId,
        vaultPath,
      });
    },
    enqueueBackgroundWork,
    persistConversation: async () => {
      if (tab.state.currentConversationId) {
        await tab.controllers.conversationController?.save(false);
      }
    },
    // Ordinary foreground tool calls already appear in the live timeline header;
    // keep the bottom status strip reserved for openable running subagents.
    updateToolActivity: (activity) => {
      if (activity.kind === 'agent' || activity.subagent) {
        tab.ui.statusPanel?.updateToolActivity(activity);
      }
    },
    removeToolActivity: (id) => tab.ui.statusPanel?.removeToolActivity(id),
    clearToolActivities: () => tab.ui.statusPanel?.clearToolActivities(),
    onQuestionToolUpdate: tool => tab.controllers.inputController?.updateAsyncQuestion(tool),
  });
}
