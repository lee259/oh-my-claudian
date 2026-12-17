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
import { type ClaudianSettings, type Conversation } from '../../../core/types';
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
  const settings = getProviderSettingsSnapshotWithModel(
    plugin.settings,
    providerId,
    getTabSelectedModel(tab, plugin),
  );
  if (!tab.conversationId && tab.session.explicitDraftModel && tab.draftModel) settings.model = tab.draftModel;
  const uiConfig = getTabChatUIConfig(tab, plugin);
  const permissionSelection = tab.session.permissionSelections.get(providerId)
    ?? uiConfig.resolvePermissionModeOption?.(settings) ?? uiConfig.resolvePermissionMode?.(settings) ?? settings.permissionMode;
  tab.session.permissionSelections.set(providerId, permissionSelection);
  if (uiConfig.applyPermissionMode) {
    uiConfig.applyPermissionMode(permissionSelection, settings);
  } else if (permissionSelection === 'plan' || permissionSelection === 'normal' || permissionSelection === 'yolo') {
    settings.permissionMode = permissionSelection;
  }
  return resolveTabReasoningSettings(
    settings,
    providerId,
    tab.session.reasoningSelections,
    getTabChatUIConfig(tab, plugin),
  );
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
