import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import type { ProviderCliLifecyclePort } from '../../../core/providers/cli/ProviderCliLifecycle';
import { getHiddenProviderCommandSet } from '../../../core/providers/commands/hiddenCommands';
import {
  getProviderSettingsSnapshotWithModel,
  normalizeProviderModelSelection,
  resolveConversationModel,
} from '../../../core/providers/conversationModel';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import type { ProviderCapabilities, ProviderChatUIConfig, ProviderUIOption } from '../../../core/providers/types';
import {
  type ClaudianSettings,
  type Conversation,
  type ConversationSelections,
} from '../../../core/types';
import { getTabProviderId } from './providerResolution';
import { resolveTabReasoningSettings } from './TabReasoningSettings';
import type { TabData, TabProviderContext } from './types';

export type TabProviderSettings = Record<string, unknown> & {
  model: string;
  thinkingBudget: string;
  effortLevel: string;
  serviceTier: string;
  permissionMode: string;
  customContextLimits?: Record<string, number>;
};

/**
 * Returns model options for a blank tab.
 * Uses provider registration metadata to determine which providers are
 * available and how they should appear in the mixed picker.
 */
export function getBlankTabModelOptions(
  settings: Record<string, unknown>,
  cliLifecycle?: Pick<ProviderCliLifecyclePort, 'getSnapshot'>,
): ProviderUIOption[] {
  return ProviderRegistry.getEnabledProviderIds(settings).flatMap((providerId) => {
    const installation = cliLifecycle?.getSnapshot(providerId);
    if (installation?.status === 'missing' || installation?.status === 'broken') return [];
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const providerIcon = uiConfig.getProviderIcon?.() ?? undefined;
    const group = ProviderRegistry.getProviderDisplayName(providerId);

    return uiConfig.getModelOptions(settings)
      .map(model => ({
        ...model,
        group,
        providerIcon,
        providerId,
      }));
  });
}

export function getTabCapabilities(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
  conversation?: Conversation | null,
): ProviderCapabilities {
  const providerId = getTabProviderId(tab, plugin, conversation);
  const providerState = conversation === undefined && tab.conversationId
    ? plugin.getConversationSync(tab.conversationId)?.providerState
    : conversation?.providerState;
  return ProviderRegistry.getCapabilities(providerId, providerState);
}

export function getTabChatUIConfig(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
  conversation?: Conversation | null,
): ProviderChatUIConfig {
  return ProviderRegistry.getChatUIConfig(getTabProviderId(tab, plugin, conversation));
}

export function getTabSettingsSnapshot(
  tab: TabData,
  plugin: ChatFeatureHost,
): TabProviderSettings {
  const providerId = getTabProviderId(tab, plugin);
  const conversation = getTabConversation(tab, plugin);
  const settings = getProviderSettingsSnapshotWithModel(
    plugin.settings,
    providerId,
    getTabSelectedModel(tab, plugin),
  );
  if (!tab.conversationId && tab.session.explicitDraftModel && tab.draftModel) settings.model = tab.draftModel;
  const uiConfig = getTabChatUIConfig(tab, plugin);
  const permissionSelection = tab.session.permissionSelections.get(providerId)
    ?? conversation?.selectedPermissionMode
    ?? uiConfig.resolvePermissionModeOption?.(settings)
    ?? uiConfig.resolvePermissionMode?.(settings)
    ?? settings.permissionMode;
  tab.session.permissionSelections.set(providerId, permissionSelection);
  if (uiConfig.applyPermissionMode) {
    uiConfig.applyPermissionMode(permissionSelection, settings);
  } else if (permissionSelection === 'plan' || permissionSelection === 'normal' || permissionSelection === 'yolo') {
    settings.permissionMode = permissionSelection;
  }
  const serviceTierSelection = tab.session.serviceTierSelections?.get(providerId)
    ?? conversation?.selectedServiceTier
    ?? settings.serviceTier;
  if (serviceTierSelection !== undefined) {
    tab.session.serviceTierSelections?.set(providerId, serviceTierSelection);
    settings.serviceTier = serviceTierSelection;
  }
  return resolveTabReasoningSettings(
    settings,
    providerId,
    tab.session.reasoningSelections,
    uiConfig,
    conversation?.selectedReasoning,
  );
}

/** Captures the active per-session control selections for persisting on conversation creation or fork. */
export function getTabConversationSelections(
  tab: TabData,
  plugin: ChatFeatureHost,
): ConversationSelections {
  const providerId = getTabProviderId(tab, plugin);
  const snapshot = getTabSettingsSnapshot(tab, plugin);
  const uiConfig = getTabChatUIConfig(tab, plugin);
  const hasReasoning = uiConfig.getReasoningOptions(snapshot.model, snapshot).length > 0;
  const selectedReasoning = hasReasoning
    ? (uiConfig.isAdaptiveReasoningModel(snapshot.model, snapshot) ? snapshot.effortLevel : snapshot.thinkingBudget)
    : undefined;
  const selectedPermissionMode = tab.session.permissionSelections.get(providerId)
    ?? uiConfig.resolvePermissionModeOption?.(snapshot)
    ?? uiConfig.resolvePermissionMode?.(snapshot)
    ?? snapshot.permissionMode;
  const selectedServiceTier = tab.session.serviceTierSelections?.get(providerId) ?? snapshot.serviceTier;
  return {
    ...(selectedReasoning !== undefined ? { selectedReasoning } : {}),
    ...(typeof selectedPermissionMode === 'string' && selectedPermissionMode ? { selectedPermissionMode } : {}),
    ...(typeof selectedServiceTier === 'string' && selectedServiceTier ? { selectedServiceTier } : {}),
  };
}

export function getWritableTabSettingsSnapshot(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
  settings: ClaudianSettings = plugin.settings,
  modelOverride?: string | null,
): TabProviderSettings {
  return getProviderSettingsSnapshotWithModel(
    settings,
    getTabProviderId(tab, plugin),
    modelOverride ?? getTabSelectedModel(tab, plugin),
  );
}

function getTabConversation(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
): Conversation | null {
  return tab.conversationId ? plugin.getConversationSync(tab.conversationId) : null;
}

export function getTabSelectedModel(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
): string | null {
  const providerId = getTabProviderId(tab, plugin);
  if (tab.conversationId === null) {
    return normalizeProviderModelSelection(providerId, plugin.settings, tab.draftModel)
      ?? tab.draftModel
      ?? null;
  }

  const conversation = getTabConversation(tab, plugin);
  if (conversation) {
    return resolveConversationModel(plugin.settings, providerId, conversation).model;
  }

  return null;
}

export function getTabPermissionMode(
  tab: TabData,
  plugin: ChatFeatureHost,
): string {
  const permissionMode = getTabSettingsSnapshot(tab, plugin).permissionMode;
  return typeof permissionMode === 'string' && permissionMode
    ? permissionMode
    : 'normal';
}

export function getTabHiddenCommands(
  tab: TabProviderContext,
  plugin: ChatFeatureHost,
  conversation?: Conversation | null,
): Set<string> {
  return getHiddenProviderCommandSet(
    plugin.settings,
    getTabProviderId(tab, plugin, conversation),
  );
}
