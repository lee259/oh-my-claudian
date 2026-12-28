import { setIcon } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { createCatalogCommandDiscoveryStore } from '../../../core/providers/commands/catalogCommandDiscovery';
import { findProviderModelOption } from '../../../core/providers/conversationModel';
import { getEnabledProviderForModel } from '../../../core/providers/modelRouting';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type { ProviderCapabilities, ProviderId } from '../../../core/providers/types';
import { type Conversation } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { toggleServiceTier } from '../actions/toggleServiceTier';
import { getTabProviderId } from './providerResolution';
import {
  getTabCapabilities,
  getTabChatUIConfig,
  getTabHiddenCommands,
  getTabPermissionMode,
  getTabSettingsSnapshot,
  getWritableTabSettingsSnapshot,
  type TabProviderSettings,
} from './TabProviderSettings';
import type { ProviderCatalogInfo, ProviderCatalogResolver, TabData } from './types';

function getRegistryProviderCatalogInfo(providerId: ProviderId): ProviderCatalogInfo {
  const catalog = ProviderWorkspaceRegistry.getCommandCatalog(providerId);
  if (!catalog) {
    return null;
  }

  return {
    config: catalog.getDropdownConfig(),
    discovery: createCatalogCommandDiscoveryStore(catalog, { includeBuiltIns: true }),
  };
}

export function getProviderMcpManager(providerId: ProviderId) {
  return ProviderWorkspaceRegistry.getMcpServerManager(providerId);
}

export function syncSlashCommandDropdownForProvider(
  tab: TabData,
  plugin: ChatFeatureHost,
  getProviderCatalogConfig?: ProviderCatalogResolver,
  conversation?: Conversation | null,
): void {
  const dropdown = tab.ui.slashCommandDropdown;
  if (!dropdown) {
    return;
  }

  const providerId = getTabProviderId(tab, plugin, conversation);
  const catalogInfo = (getProviderCatalogConfig ?? tab.providerCatalogResolver)?.()
    ?? getRegistryProviderCatalogInfo(providerId);

  dropdown.setProviderId(providerId);
  tab.dom.inputEl.setSkillProvider?.(providerId);

  if (catalogInfo) {
    dropdown.setProviderCatalog?.(catalogInfo.config, catalogInfo.discovery);
  } else {
    dropdown.clearProviderCatalog?.();
  }

  dropdown.setHiddenCommands(getTabHiddenCommands(tab, plugin, conversation));
}

export function invalidateTabProviderCommands(
  tab: TabData,
  getProviderCatalogConfig?: ProviderCatalogResolver,
): void {
  const catalogInfo = (getProviderCatalogConfig ?? tab.providerCatalogResolver)?.() ?? null;
  catalogInfo?.discovery.invalidate();
}

export async function updateTabProviderSettings(
  tab: TabData,
  plugin: ChatFeatureHost,
  update: (settings: TabProviderSettings) => void,
  modelOverride?: string | null,
): Promise<TabProviderSettings> {
  const providerId = getTabProviderId(tab, plugin);
  let snapshot!: TabProviderSettings;
  await plugin.mutateSettings((settings) => {
    snapshot = getWritableTabSettingsSnapshot(tab, plugin, settings, modelOverride);
    const uiConfig = getTabChatUIConfig(tab, plugin);
    const permissionSelection = tab.session.permissionSelections.get(providerId);
    if (permissionSelection) uiConfig.applyPermissionMode?.(permissionSelection, snapshot);
    update(snapshot);
    ProviderSettingsCoordinator.commitProviderSettingsSnapshot(
      settings,
      providerId,
      snapshot,
    );
  });
  const uiConfig = getTabChatUIConfig(tab, plugin);
  tab.session.permissionSelections.set(providerId, uiConfig.resolvePermissionModeOption?.(snapshot)
    ?? uiConfig.resolvePermissionMode?.(snapshot) ?? snapshot.permissionMode);
  return snapshot;
}

export async function updateTabServiceTier(
  tab: TabData,
  plugin: ChatFeatureHost,
  serviceTier: string,
): Promise<void> {
  const providerId = getTabProviderId(tab, plugin);
  await updateTabProviderSettings(tab, plugin, (settings) => {
    settings.serviceTier = serviceTier;
  });
  tab.session.serviceTierSelections?.set(providerId, serviceTier);
  if (tab.conversationId) {
    await plugin.updateConversation(tab.conversationId, { selectedServiceTier: serviceTier });
  }
  tab.ui.serviceTierToggle?.updateDisplay();
}

export async function toggleTabServiceTier(
  tab: TabData,
  plugin: ChatFeatureHost,
): Promise<boolean> {
  return await toggleServiceTier({
    getUIConfig: () => getTabChatUIConfig(tab, plugin),
    getSettings: () => getTabSettingsSnapshot(tab, plugin),
    onServiceTierChange: serviceTier => updateTabServiceTier(tab, plugin, serviceTier),
  });
}

export function refreshTabProviderUI(tab: TabData): void {
  tab.ui.modelSelector?.updateDisplay();
  tab.ui.modeSelector?.updateDisplay();
  // ModelSelector also owns reasoning and service-tier presentation.
  tab.ui.permissionToggle?.updateDisplay();
}

/**
 * Hides or disables UI elements that the active provider does not support.
 * Called after toolbar initialization and on provider switches.
 */
export function applyProviderUIGating(tab: TabData, plugin: ChatFeatureHost): void {
  const capabilities = getTabCapabilities(tab, plugin);
  const uiConfig = getTabChatUIConfig(tab, plugin);
  const mcpManager = capabilities.supportsMcpTools
    ? getProviderMcpManager(capabilities.providerId)
    : null;
  const hasPermissionModeOptions = Boolean(
    uiConfig.getPermissionModeOptions?.(getTabSettingsSnapshot(tab, plugin))?.length,
  );

  if (!capabilities.supportsMcpTools) {
    tab.ui.mcpServerSelector?.clearEnabled();
  }
  tab.ui.permissionToggle?.setVisible(hasPermissionModeOptions);
  tab.ui.fileContextManager?.setMcpManager(mcpManager);

  tab.ui.fileContextManager?.setAgentService(
    ProviderWorkspaceRegistry.getAgentMentionProvider(capabilities.providerId),
  );

  tab.ui.imageContextManager?.setEnabled(capabilities.supportsImageAttachments);
  tab.ui.contextUsageMeter?.update(tab.state.usage);
}

export function refreshTabWorkspaceServices(tab: TabData, plugin: ChatFeatureHost): void {
  const providerId = getTabProviderId(tab, plugin);
  tab.ui.mcpServerSelector?.setMcpManager(getProviderMcpManager(providerId));
  syncSlashCommandDropdownForProvider(tab, plugin);
  applyProviderUIGating(tab, plugin);
}

export function syncTabProviderServices(
  tab: TabData,
  plugin: ChatFeatureHost,
): void {
  tab.services.instructionRefineService?.cancel();
  tab.services.instructionRefineService?.resetConversation();
  tab.services.instructionRefineService = ProviderWorkspaceRegistry.getIfInitialized(tab.providerId, plugin.providerHost)
    ? ProviderRegistry.createInstructionRefineService(
      plugin.providerHost,
      tab.providerId,
    )
    : null;
  tab.services.subagentManager.setTaskResultInterpreter?.(
    ProviderRegistry.getTaskResultInterpreter(tab.providerId)
  );
}

export function ensureTitleGenerationService(tab: TabData, plugin: ChatFeatureHost): void {
  if (!tab.services.titleGenerationService) {
    tab.services.titleGenerationService = ProviderRegistry.createTitleGenerationService(
      plugin.providerHost,
    );
  }
}

export async function cleanupTabExecution(tab: TabData): Promise<void> {
  await tab.session.disposeExecutionCoordinator();
}

function resolveBlankTabFallback(
  settings: Record<string, unknown>,
  enabledProviderIds: ProviderId[],
  preferredProviderId: ProviderId,
): { model: string; providerId: ProviderId } | null {
  const providerIds = [
    ...(enabledProviderIds.includes(preferredProviderId) ? [preferredProviderId] : []),
    ...ProviderRegistry.getBlankTabProviderIds(settings)
      .filter(providerId => providerId !== preferredProviderId),
  ];

  for (const providerId of providerIds) {
    const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
    const modelOptions = uiConfig.getModelOptions(settings);
    if (modelOptions.length === 0) {
      continue;
    }

    const defaultModel = uiConfig.getDefaultModel?.(settings);
    const availableDefault = defaultModel
      ? findProviderModelOption(providerId, defaultModel, settings)
      : null;
    return {
      model: availableDefault ?? modelOptions[0].value,
      providerId,
    };
  }

  return null;
}

/**
 * Reconciles blank drafts after provider or model availability changes.
 * Prefer the draft provider's advertised default before crossing providers.
 */
export function onProviderAvailabilityChanged(tab: TabData, plugin: ChatFeatureHost): boolean {
  if (tab.conversationId !== null) return false;

  const settingsSnapshot = plugin.settings as unknown as Record<string, unknown>;
  const enabledProviderIds = ProviderRegistry.getEnabledProviderIds(settingsSnapshot);
  const previousDraftModel = tab.draftModel;
  const previousProviderId = tab.providerId;
  let nextProviderId = tab.providerId;

  if (tab.draftModel) {
    const draftProvider = getEnabledProviderForModel(
      tab.draftModel,
      settingsSnapshot,
    );
    const availableDraftModel = draftProvider && enabledProviderIds.includes(draftProvider)
      ? findProviderModelOption(draftProvider, tab.draftModel, settingsSnapshot)
      : null;
    if (tab.session.explicitDraftModel && (!availableDraftModel || draftProvider !== tab.providerId)) {
      refreshTabProviderUI(tab);
      applyProviderUIGating(tab, plugin);
      return false;
    }
    if (!availableDraftModel || !draftProvider) {
      const fallback = resolveBlankTabFallback(
        settingsSnapshot,
        enabledProviderIds,
        tab.providerId,
      );
      if (fallback) {
        tab.draftModel = fallback.model;
        nextProviderId = fallback.providerId;
      }
    } else {
      tab.draftModel = availableDraftModel;
      nextProviderId = draftProvider;
    }
  } else {
    const fallback = resolveBlankTabFallback(
      settingsSnapshot,
      enabledProviderIds,
      tab.providerId,
    );
    if (fallback) {
      tab.draftModel = fallback.model;
      nextProviderId = fallback.providerId;
    }
  }

  const modelChanged = tab.draftModel !== previousDraftModel;
  const providerChanged = nextProviderId !== previousProviderId;
  tab.providerId = nextProviderId;

  if (providerChanged) {
    syncTabProviderServices(tab, plugin);
    syncSlashCommandDropdownForProvider(tab, plugin);
    invalidateTabProviderCommands(tab);
  }
  refreshTabProviderUI(tab);
  applyProviderUIGating(tab, plugin);
  return modelChanged || providerChanged;
}

export async function restorePrePlanMode(tab: TabData, plugin: ChatFeatureHost, syncExecution = false): Promise<void> {
  if (getTabPermissionMode(tab, plugin) !== 'plan') return;
  const restoreMode = tab.state.prePlanPermissionMode ?? 'normal';
  try {
    await updatePlanModeUI(tab, plugin, restoreMode, { syncExecution });
  } finally {
    if (getTabPermissionMode(tab, plugin) !== 'plan') {
      tab.state.prePlanPermissionMode = null;
    }
  }
}

export async function applyProviderModeChange(
  tab: TabData,
  plugin: ChatFeatureHost,
  mode: string,
): Promise<void> {
  const previousMode = getTabPermissionMode(tab, plugin);
  if (mode === 'plan' && previousMode !== 'plan') {
    tab.state.prePlanPermissionMode ??= tab.session.permissionSelections.get(tab.providerId) ?? previousMode;
  }
  await updatePlanModeUI(tab, plugin, mode);
}

/** Names a background turn the tab itself ended without a reviewable completion; other traffic is normal. */
export function normalizeProviderMode(tab: TabData, plugin: ChatFeatureHost, mode: string): string {
  const uiConfig = ProviderRegistry.getChatUIConfig(getTabProviderId(tab, plugin));
  const options = uiConfig.getPermissionModeOptions?.(getTabSettingsSnapshot(tab, plugin)) ?? [];
  if (options.some(option => option.value === mode)) return mode;
  if (mode === 'bypassPermissions' || mode === 'yolo') return 'yolo';
  if (mode === 'plan') return 'plan';
  return 'normal';
}

export function getLiveTabCapabilities(tab: TabData): ProviderCapabilities {
  const snapshot = tab.executionCoordinator?.snapshot;
  return ProviderRegistry.getCapabilities(tab.session.providerId,
    snapshot?.providerId === tab.session.providerId ? snapshot.providerState : undefined);
}

export function updateSendButton(tab: TabData): void {
  if (!tab.session.presentation) return;
  const { inputEl, sendButtonEl, stopButtonEl } = tab.dom;
  const isStreaming = tab.state.isStreaming;
  const isStopping = isStreaming && tab.state.cancelRequested;
  const supportsSteer = getLiveTabCapabilities(tab).supportsTurnSteer === true;
  if (!supportsSteer) tab.state.followUpMode = 'queue';
  const canSteer = tab.controllers.inputController?.canSteerFollowUp?.() ?? supportsSteer;
  const canSend = inputEl.value.trim().length > 0 || tab.ui.quotedMessages.length > 0
    || tab.state.diffNotes.length > 0
    || tab.ui.imageContextManager?.hasImages() === true;
  const isSteer = isStreaming && tab.state.followUpMode === 'steer';
  const showSend = !isStreaming || (canSend && !isStopping);
  const showStop = isStreaming && !showSend;
  const steerBlocked = isSteer && !canSteer && canSend && !isStopping;
  sendButtonEl.disabled = !canSend || isStopping;
  if (steerBlocked) sendButtonEl.setAttribute('aria-disabled', 'true');
  else sendButtonEl.removeAttribute('aria-disabled');
  sendButtonEl.toggleClass('is-streaming', false);
  if (sendButtonEl.getAttribute('data-claudian-icon') !== 'arrow-up' || !sendButtonEl.firstChild) {
    setIcon(sendButtonEl, 'arrow-up');
    sendButtonEl.setAttribute('data-claudian-icon', 'arrow-up');
  }
  sendButtonEl.toggleClass('claudian-hidden', !showSend);
  const label = tab.ui.promptEdit ? t('chat.branching.sendVersion')
    : isStreaming ? t(isSteer ? 'chat.followUp.submitSteer' : 'chat.followUp.submitQueue') : t('chat.followUp.send');
  sendButtonEl.setAttribute('aria-label', label);
  sendButtonEl.setAttribute('data-tooltip-position', 'top');
  sendButtonEl.removeAttribute('title');
  sendButtonEl.setAttribute('aria-haspopup', isStreaming && supportsSteer ? 'menu' : 'false');
  stopButtonEl.toggleClass('claudian-hidden', !showStop);
  stopButtonEl.toggleClass('claudian-input-stop-button--primary', showStop);
  stopButtonEl.disabled = isStopping;
  const stopLabel = t(isStopping ? 'chat.backgroundTasks.stopping' : 'chat.followUp.stop');
  if (isStopping) stopButtonEl.setAttribute('data-stopping-label', stopLabel);
  else stopButtonEl.removeAttribute('data-stopping-label');
  stopButtonEl.setAttribute('aria-label', stopLabel);
  stopButtonEl.setAttribute('data-tooltip-position', 'top');
  stopButtonEl.removeAttribute('title');
}

export function isClosingLifecycleState(state: TabData['lifecycleState']): boolean {
  return state === 'closing';
}

export function commitProvisionalTab(tab: TabData): void {
  if (tab.lifecycleState === 'provisional') {
    tab.lifecycleState = 'cold';
  }
}

export async function updatePlanModeUI(
  tab: TabData,
  plugin: ChatFeatureHost,
  mode: string,
  options: { syncExecution?: boolean } = {},
): Promise<void> {
  const providerId = getTabProviderId(tab, plugin);
  const uiConfig = ProviderRegistry.getChatUIConfig(providerId);
  const previousMode = getTabPermissionMode(tab, plugin);
  const previousSelection = tab.session.permissionSelections.get(providerId) ?? previousMode;
  let committedSelection = mode;
  try {
    await plugin.mutateSettings((settings) => {
      const snapshot = getWritableTabSettingsSnapshot(tab, plugin, settings);
      if (uiConfig.applyPermissionMode) {
        uiConfig.applyPermissionMode(mode, snapshot);
      } else {
        snapshot.permissionMode = mode;
      }
      committedSelection = uiConfig.resolvePermissionModeOption?.(snapshot)
        ?? uiConfig.resolvePermissionMode?.(snapshot) ?? snapshot.permissionMode;
      ProviderSettingsCoordinator.commitProviderSettingsSnapshot(
        settings,
        providerId,
        snapshot,
      );
    });
    if (committedSelection === 'plan' && previousSelection !== 'plan') {
      tab.state.prePlanPermissionMode ??= previousSelection;
    }
    tab.session.permissionSelections.set(providerId, committedSelection);
    if (tab.conversationId !== null) {
      await plugin.updateConversation(tab.conversationId, {
        selectedPermissionMode: committedSelection,
      });
    }
    if (options.syncExecution && tab.conversationId !== null) {
      try {
        await tab.executionCoordinator?.setMode(getTabPermissionMode(tab, plugin));
      } catch (error) {
        await plugin.mutateSettings((settings) => {
          const snapshot = getWritableTabSettingsSnapshot(tab, plugin, settings);
          if (uiConfig.applyPermissionMode) {
            uiConfig.applyPermissionMode(previousSelection, snapshot);
          } else {
            snapshot.permissionMode = previousMode;
          }
          ProviderSettingsCoordinator.commitProviderSettingsSnapshot(
            settings,
            providerId,
            snapshot,
          );
        });
        tab.session.permissionSelections.set(providerId, previousSelection);
        await plugin.updateConversation(tab.conversationId, {
          selectedPermissionMode: previousSelection,
        });
        throw error;
      }
    }
  } finally {
    tab.ui.permissionToggle?.updateDisplay();
  }
}
