import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { getEnabledProviderForModel } from '../../../core/providers/modelRouting';
import type { ProviderId } from '../../../core/providers/types';
import type { Conversation } from '../../../core/types';
import type { TabProviderContext } from './types';

function getStoredConversationProviderId(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
): ProviderId {
  if (tab.conversationId) {
    const conversation = plugin.getConversationSync(tab.conversationId);
    if (conversation?.providerId) {
      return conversation.providerId;
    }
  }

  if (tab.conversationId === null && tab.draftModel) {
    if (tab.session?.explicitDraftModel) return tab.providerId;
    return getEnabledProviderForModel(
      tab.draftModel,
      plugin.settings,
    ) ?? tab.providerId;
  }

  return tab.providerId;
}

export function getTabProviderId(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
  conversation?: Conversation | null,
): ProviderId {
  return conversation?.providerId ?? getStoredConversationProviderId(tab, plugin);
}
