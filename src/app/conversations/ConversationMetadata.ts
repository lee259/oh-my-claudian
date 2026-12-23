import { getRuntimeEnvironmentVariables } from '../../core/providers/providerEnvironment';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import type { ProviderHistoryPathContext } from '../../core/providers/types';
import { type ProviderId } from '../../core/providers/types';
import { type Conversation, type ConversationModelRecoverySource, type SessionMetadata } from '../../core/types';
import { captureTurnModels } from './ConversationTurnModels';

export function getStoredModelSelection(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function cloneModelRecoverySource(
  source: ConversationModelRecoverySource,
): ConversationModelRecoverySource {
  return {
    sessionId: source.sessionId,
    ...(source.providerState
      ? { providerState: { ...source.providerState } }
      : {}),
    ...(source.resumeAtMessageId
      ? { resumeAtMessageId: source.resumeAtMessageId }
      : {}),
  };
}

export function getModelRecoverySource(
  conversation: Conversation,
): ConversationModelRecoverySource | null {
  if (conversation.modelRecoverySource) {
    return cloneModelRecoverySource(conversation.modelRecoverySource);
  }
  if (
    conversation.sessionId === null
    && !conversation.providerState
    && !conversation.resumeAtMessageId
  ) {
    return null;
  }
  return {
    sessionId: conversation.sessionId,
    ...(conversation.providerState
      ? { providerState: { ...conversation.providerState } }
      : {}),
    ...(conversation.resumeAtMessageId
      ? { resumeAtMessageId: conversation.resumeAtMessageId }
      : {}),
  };
}

export function applyModelRecoverySource(
  conversation: Conversation,
  source: ConversationModelRecoverySource,
): Conversation {
  return {
    ...conversation,
    sessionId: source.sessionId,
    providerState: source.providerState
      ? { ...source.providerState }
      : undefined,
    resumeAtMessageId: source.resumeAtMessageId,
  };
}

export class ConversationMetadata {
  constructor(
    private readonly deps: {
      getSettings(): Record<string, unknown>;
      getVaultPath(): string | null;
    },
    private readonly isHydrated: (id: string) => boolean,
  ) {}

  serialize(
    conversation: Conversation,
    options: { preserveProviderState?: boolean } = {},
  ): SessionMetadata {
    const historyService = ProviderRegistry.getConversationHistoryService(
      conversation.providerId,
    );
    const getNativeHistory = () => {
      const vaultPath = this.deps.getVaultPath();
      return { vaultPath, pathContext: this.getHistoryPathContext(conversation.providerId, vaultPath) };
    };
    const providerState = historyService.buildPersistedProviderState
      ? historyService.buildPersistedProviderState(conversation, { ...options, getNativeHistory })
      : conversation.providerState;
    const modelRecoverySource = !getStoredModelSelection(conversation.selectedModel)
      && conversation.modelRecoverySource
      ? cloneModelRecoverySource(conversation.modelRecoverySource)
      : undefined;
    if (modelRecoverySource && historyService.buildPersistedProviderState) {
      modelRecoverySource.providerState = historyService.buildPersistedProviderState(
        {
          ...conversation,
          sessionId: modelRecoverySource.sessionId,
          providerState: modelRecoverySource.providerState,
          messages: [],
        },
        { preserveProviderState: true, getNativeHistory },
      );
    }
    return {
      id: conversation.id,
      providerId: conversation.providerId,
      title: conversation.title,
      titleGenerationStatus: conversation.titleGenerationStatus,
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
      sessionId: conversation.sessionId,
      selectedModel: conversation.selectedModel,
      ...(conversation.selectedReasoning !== undefined ? { selectedReasoning: conversation.selectedReasoning } : {}),
      ...(conversation.selectedPermissionMode !== undefined ? { selectedPermissionMode: conversation.selectedPermissionMode } : {}),
      ...(conversation.selectedServiceTier !== undefined ? { selectedServiceTier: conversation.selectedServiceTier } : {}),
      turnModels: historyService.needsConversationHistoryHydration?.(conversation, { projectionOnly: true })
        ? conversation.turnModels
        : this.isHydrated(conversation.id) || conversation.messages.some(message => message.modelName)
          ? captureTurnModels(conversation.messages)
          : conversation.turnModels,
      providerState:
        providerState && Object.keys(providerState).length > 0
          ? providerState
          : undefined,
      task: conversation.task,
      ...(modelRecoverySource ? { modelRecoverySource } : {}),
      ...(conversation.origin ? { origin: conversation.origin } : {}),
      currentNote: conversation.currentNote,
      isPinned: conversation.isPinned,
      isUnread: conversation.isUnread,
      isArchived: conversation.isArchived,
      externalContextPaths: conversation.externalContextPaths,
      enabledMcpServers: conversation.enabledMcpServers,
      usage: conversation.usage,
      resumeAtMessageId: conversation.resumeAtMessageId,
    };
  }

  getHistoryPathContext(
    providerId: ProviderId,
    vaultPath: string | null = this.deps.getVaultPath(),
  ): ProviderHistoryPathContext {
    const settings = this.deps.getSettings();
    return {
      environment: {
        ...process.env,
        ...getRuntimeEnvironmentVariables(settings, providerId),
      },
      hostPlatform: process.platform,
      settings,
      vaultPath,
    };
  }
}
