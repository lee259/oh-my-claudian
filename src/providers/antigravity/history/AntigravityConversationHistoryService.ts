import { t } from '@/i18n/i18n';

import { mergePersistedProviderState } from '../../../core/providers/providerState';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryPathContext,
} from '../../../core/providers/types';
import type { Conversation } from '../../../core/types';
import {
  ANTIGRAVITY_PROVIDER_STATE_KEYS,
  buildPersistedAntigravityProviderState,
  parseAntigravityProviderState,
} from '../types';
import { resolveAntigravityStoreRoot } from './AntigravityHistoryPaths';
import {
  loadAntigravityHistory,
  readAntigravityHistoryRevision,
  readAntigravityTranscriptEnd,
} from './AntigravityHistoryStore';

export class AntigravityConversationHistoryService implements ProviderConversationHistoryService {
  constructor(private readonly forkSession: (sessionId: string) => Promise<string>) {}

  async hydrateConversationHistory(
    conversation: Conversation,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void> {
    const state = parseAntigravityProviderState(conversation.providerState);
    const sessionId = conversation.sessionId ?? state.forkSessionId ?? state.historySessionId;
    const storeRoot = pathContext
      ? resolveAntigravityStoreRoot(pathContext.environment, pathContext.hostPlatform)
      : null;
    if (!sessionId || !storeRoot) return;
    const inherited = await Promise.all((state.inheritedHistory ?? []).map(
      segment => loadAntigravityHistory(storeRoot, segment.sessionId, segment.endStep),
    ));
    // Keep the last readable local projection if an ancestor transcript went missing.
    if (inherited.some(segment => segment.length === 0)) return;
    const messages = [...inherited.flat(), ...await loadAntigravityHistory(storeRoot, sessionId)];
    if (messages.length === 0) return;
    conversation.messages = messages;
    if (conversation.sessionId && state.nativeConversationContextEstablished === false) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        ANTIGRAVITY_PROVIDER_STATE_KEYS,
        buildPersistedAntigravityProviderState({
          ...state,
          nativeConversationContextEstablished: true,
        }) as Record<string, unknown> | undefined,
      );
    }
  }

  async readNativeHistoryRevision(
    conversation: Conversation,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    if (!conversation.sessionId || !pathContext) return null;
    const storeRoot = resolveAntigravityStoreRoot(
      pathContext.environment,
      pathContext.hostPlatform,
    );
    return storeRoot
      ? readAntigravityHistoryRevision(storeRoot, conversation.sessionId)
      : null;
  }

  resolveSessionIdForConversation(conversation: Conversation | null): string | null {
    return conversation?.sessionId ?? parseAntigravityProviderState(conversation?.providerState).forkSessionId ?? null;
  }

  isPendingForkConversation(): boolean {
    return false;
  }

  async buildForkProviderState(
    sourceSessionId: string,
    _resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    _vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<Record<string, unknown>> {
    const storeRoot = pathContext && resolveAntigravityStoreRoot(pathContext.environment, pathContext.hostPlatform);
    if (!storeRoot) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    const source = parseAntigravityProviderState(sourceProviderState);
    const inherited = source.inheritedHistory ?? [];
    const revision = await readAntigravityHistoryRevision(storeRoot, sourceSessionId);
    const endStep = revision ? await readAntigravityTranscriptEnd(storeRoot, sourceSessionId) : null;
    const unpromptedFork = !revision && source.forkSessionId === sourceSessionId && inherited.length > 0;
    if (endStep === null && !unpromptedFork) throw new Error(t('chat.fork.errorHistoryUnavailable'));
    if (await readAntigravityHistoryRevision(storeRoot, sourceSessionId) !== revision) {
      throw new Error(t('chat.fork.unavailableNotLatest'));
    }

    const forkSessionId = await this.forkSession(sourceSessionId);
    if (await readAntigravityHistoryRevision(storeRoot, sourceSessionId) !== revision) {
      throw new Error(t('chat.fork.unavailableNotLatest'));
    }
    return {
      forkSessionId,
      inheritedHistory: endStep === null ? inherited : [...inherited, { sessionId: sourceSessionId, endStep }],
      nativeConversationContextEstablished: true,
    };
  }

  buildPersistedProviderState(conversation: Conversation): Record<string, unknown> | undefined {
    return mergePersistedProviderState(
      conversation.providerState,
      ANTIGRAVITY_PROVIDER_STATE_KEYS,
      buildPersistedAntigravityProviderState(
        parseAntigravityProviderState(conversation.providerState),
      ) as Record<string, unknown> | undefined,
    );
  }
}
