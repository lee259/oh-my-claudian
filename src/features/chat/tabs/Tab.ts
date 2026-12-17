import type { Component } from 'obsidian';
import { Menu, Notice, Platform, setIcon } from 'obsidian';

import type {
  BackgroundTurnCompletionDropCause,
  ProviderBackgroundOutputEvent,
  ProviderInteractionPort,
  ProviderSessionEvent,
} from '../../../core/execution';
import { reportBackgroundTurnCompletionDrop } from '../../../core/execution';
import type { ProviderCliLifecyclePort } from '../../../core/providers/cli/ProviderCliLifecycle';
import { createCatalogCommandDiscoveryStore } from '../../../core/providers/commands/catalogCommandDiscovery';
import { getHiddenProviderCommandSet } from '../../../core/providers/commands/hiddenCommands';
import {
  findProviderModelOption,
  getConversationModelLabel,
  getProviderSettingsSnapshotWithModel,
  normalizeProviderModelSelection,
  resolveConversationModel,
  resolveNewConversationModel,
} from '../../../core/providers/conversationModel';
import { getEnabledProviderForModel, getProviderForModel } from '../../../core/providers/modelRouting';
import {
  createProviderDiagnosticError,
  createProviderDiagnosticReport,
  formatProviderDiagnosticNotice,
  stringifyDiagnosticError,
} from '../../../core/providers/ProviderDiagnostics';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderCapabilities,
  ProviderChatUIConfig,
  ProviderId,
  ProviderUIOption,
} from '../../../core/providers/types';
import {
  DEFAULT_CHAT_PROVIDER_ID,
} from '../../../core/providers/types';
import { TOOL_AGENT_OUTPUT } from '../../../core/tools/toolNames';
import {
  type ChatMessage,
  type ClaudianSettings,
  type Conversation,
  isCanonicalUserMessage,
  type StreamChunk,
  type SubagentInfo,
} from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { SlashCommandDropdown } from '../../../shared/components/SlashCommandDropdown';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '../../../utils/animationFrame';
import { formatDiffNote } from '../../../utils/diffNotes';
import { getEnhancedPath } from '../../../utils/env';
import { openVaultFile } from '../../../utils/obsidianCompat';
import { getVaultPath } from '../../../utils/path';
import type { FeatureHost } from '../../FeatureHost';
import { toggleServiceTier } from '../actions/toggleServiceTier';
import {
  MessageQuoteController,
} from '../controllers/MessageQuoteController';
import { ReplyNoteController } from '../controllers/ReplyNoteController';
import { SIDE_CHAT_COMMANDS } from '../controllers/sideChatCommand';
import {
  providerOutputEventToStreamChunk,
} from '../controllers/StreamController';
import {
  ChatExecutionCoordinator,
  type ChatExecutionEventContext,
} from '../execution/ChatExecutionCoordinator';
import { clearPromptScroll, followTranscript } from '../rendering/promptScroll';
import { isNestedScrollEvent } from '../rendering/ScrollFollowController';
import { unmountWelcomeElement } from '../rendering/WelcomeRenderer';
import { BangBashService } from '../services/BangBashService';
import { ResponseModel } from '../state/ResponseModel';
import { BangBashModeManager as BangBashModeManagerClass } from '../ui/BangBashModeManager';
import { ChangedFilesPanel } from '../ui/ChangedFilesPanel';
import { ComposerContextTray } from '../ui/ComposerContextTray';
import { type ComposerKeyIntent, isPlatformModifierChord, resolveComposerKeyIntent } from '../ui/ComposerKeyIntent';
import { FileContextManager } from '../ui/FileContext';
import { ImageContextManager } from '../ui/ImageContext';
import { createInputToolbar } from '../ui/InputToolbar';
import { InstructionModeManager as InstructionModeManagerClass } from '../ui/InstructionModeManager';
import { NavigationSidebar } from '../ui/NavigationSidebar';
import { PromptSuggestionController } from '../ui/PromptSuggestionController';
import { renderProviderDiagnosticCard } from '../ui/ProviderDiagnosticCard';
import { StatusPanel } from '../ui/StatusPanel';
import { installTextareaSizing } from '../ui/textareaSizing';
import { collectWorkingContextFiles } from '../ui/workingContextSummary';
import { InputHistoryController } from './InputHistoryController';
import { getTabProviderId } from './providerResolution';
import { initializeTabPresentationControllers } from './TabControllerFactory';
import { createTabConversationController } from './TabConversationControllerFactory';
import { createTabInputController } from './TabInputControllerFactory';
import { TabModelSelectionCoordinator } from './TabModelSelectionCoordinator';
import { initializeTabNavigationController } from './TabNavigationControllerFactory';
import { resolveTabReasoningSettings } from './TabReasoningSettings';
import { TabRuntimeCleanup } from './TabRuntimeCleanup';
import { createTabRuntime } from './TabRuntimeFactory';
import { createTabStreamController } from './TabStreamControllerFactory';
import type {
  ProviderCatalogInfo,
  ProviderCatalogResolver,
  TabCreateOptions,
  TabData,
  TabProviderContext,
} from './types';

type TabProviderSettings = Record<string, unknown> & {
  model: string;
  thinkingBudget: string;
  effortLevel: string;
  serviceTier: string;
  permissionMode: string;
  customContextLimits?: Record<string, number>;
};

interface BackgroundTurnRenderState {
  assistantMsg: ChatMessage;
  responseStartTime: number;
  hasVisibleContent: boolean;
  hiddenToolIds: Set<string>;
  contentEl: HTMLElement | null;
  textEl: HTMLElement | null;
  response: ResponseModel;
  thinkingState: TabData['state']['currentThinkingState'];
  toolCallElements: Map<string, HTMLElement>;
}

const backgroundTurnBuffers = new WeakMap<
  TabData['session'],
  Map<string, Map<string, BackgroundTurnRenderState>>
>();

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

export { getTabProviderId } from './providerResolution';

function getTabCapabilities(
  tab: TabProviderContext,
  plugin: FeatureHost,
  conversation?: Conversation | null,
): ProviderCapabilities {
  const providerId = getTabProviderId(tab, plugin, conversation);
  const providerState = conversation === undefined && tab.conversationId
    ? plugin.getConversationSync(tab.conversationId)?.providerState
    : conversation?.providerState;
  return ProviderRegistry.getCapabilities(providerId, providerState);
}

function getTabChatUIConfig(
  tab: TabProviderContext,
  plugin: FeatureHost,
  conversation?: Conversation | null,
): ProviderChatUIConfig {
  return ProviderRegistry.getChatUIConfig(getTabProviderId(tab, plugin, conversation));
}

function getTabSettingsSnapshot(
  tab: TabData,
  plugin: FeatureHost,
): TabProviderSettings {
  const providerId = getTabProviderId(tab, plugin);
  const settings = getProviderSettingsSnapshotWithModel(
    plugin.settings,
    providerId,
    getTabSelectedModel(tab, plugin),
  );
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

function getWritableTabSettingsSnapshot(
  tab: TabProviderContext,
  plugin: FeatureHost,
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
  plugin: FeatureHost,
): Conversation | null {
  return tab.conversationId ? plugin.getConversationSync(tab.conversationId) : null;
}

function getTabSelectedModel(
  tab: TabProviderContext,
  plugin: FeatureHost,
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

function getTabPermissionMode(
  tab: TabData,
  plugin: FeatureHost,
): string {
  const permissionMode = getTabSettingsSnapshot(tab, plugin).permissionMode;
  return typeof permissionMode === 'string' && permissionMode
    ? permissionMode
    : 'normal';
}

function getTabHiddenCommands(
  tab: TabProviderContext,
  plugin: FeatureHost,
  conversation?: Conversation | null,
): Set<string> {
  return getHiddenProviderCommandSet(
    plugin.settings,
    getTabProviderId(tab, plugin, conversation),
  );
}

function isTabInputFocused(tab: TabData): boolean {
  return tab.dom.inputEl.contains(tab.dom.inputEl.ownerDocument.activeElement);
}

function sendTabInputMessage(
  tab: TabData,
  e: KeyboardEvent,
  intent: ComposerKeyIntent,
  options?: { requireInputFocus?: boolean },
): boolean {
  if (options?.requireInputFocus && !isTabInputFocused(tab)) {
    return false;
  }

  const inputController = tab.controllers.inputController;
  if (!inputController) {
    return false;
  }

  e.preventDefault();
  // A steer handed in by key is delivered as a steer even when the follow-up mode is queue.
  const deliveryMode = intent === 'steer' ? 'steer' : tab.state.followUpMode;
  void inputController.sendMessage(tab.state.isStreaming || intent === 'steer' ? { deliveryMode } : undefined);
  return true;
}

export function sendTabInputMessageFromExplicitEnterShortcut(
  tab: TabData,
  settings: Pick<ClaudianSettings, 'requireCommandOrControlEnterToSend'>,
  e: KeyboardEvent,
  options?: { requireInputFocus?: boolean },
): boolean {
  if (!isPlatformModifierChord(e)) return false;
  const intent = resolveComposerKeyIntent(e, settings);
  return intent !== null && sendTabInputMessage(tab, e, intent, options);
}

function sendTabInputMessageFromEnterKey(
  tab: TabData,
  settings: Pick<ClaudianSettings, 'requireCommandOrControlEnterToSend'>,
  e: KeyboardEvent,
): boolean {
  const intent = resolveComposerKeyIntent(e, settings);
  return intent !== null && sendTabInputMessage(tab, e, intent);
}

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

function getProviderMcpManager(providerId: ProviderId) {
  return ProviderWorkspaceRegistry.getMcpServerManager(providerId);
}

function syncSlashCommandDropdownForProvider(
  tab: TabData,
  plugin: FeatureHost,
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

function invalidateTabProviderCommands(
  tab: TabData,
  getProviderCatalogConfig?: ProviderCatalogResolver,
): void {
  const catalogInfo = (getProviderCatalogConfig ?? tab.providerCatalogResolver)?.() ?? null;
  catalogInfo?.discovery.invalidate();
}

async function updateTabProviderSettings(
  tab: TabData,
  plugin: FeatureHost,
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

async function updateTabServiceTier(
  tab: TabData,
  plugin: FeatureHost,
  serviceTier: string,
): Promise<void> {
  await updateTabProviderSettings(tab, plugin, (settings) => {
    settings.serviceTier = serviceTier;
  });
  tab.ui.serviceTierToggle?.updateDisplay();
}

async function toggleTabServiceTier(
  tab: TabData,
  plugin: FeatureHost,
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
function applyProviderUIGating(tab: TabData, plugin: FeatureHost): void {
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

export function refreshTabWorkspaceServices(tab: TabData, plugin: FeatureHost): void {
  const providerId = getTabProviderId(tab, plugin);
  tab.ui.mcpServerSelector?.setMcpManager(getProviderMcpManager(providerId));
  syncSlashCommandDropdownForProvider(tab, plugin);
  applyProviderUIGating(tab, plugin);
}

function syncTabProviderServices(
  tab: TabData,
  plugin: FeatureHost,
): void {
  tab.services.instructionRefineService?.cancel();
  tab.services.instructionRefineService?.resetConversation();
  tab.services.instructionRefineService = ProviderWorkspaceRegistry.getIfInitialized(tab.providerId)
    ? ProviderRegistry.createInstructionRefineService(
      plugin.providerHost,
      tab.providerId,
    )
    : null;
  tab.services.subagentManager.setTaskResultInterpreter?.(
    ProviderRegistry.getTaskResultInterpreter(tab.providerId)
  );
}

function ensureTitleGenerationService(tab: TabData, plugin: FeatureHost): void {
  if (!tab.services.titleGenerationService) {
    tab.services.titleGenerationService = ProviderRegistry.createTitleGenerationService(
      plugin.providerHost,
    );
  }
}

async function cleanupTabExecution(tab: TabData): Promise<void> {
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
export function onProviderAvailabilityChanged(tab: TabData, plugin: FeatureHost): boolean {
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
      tab.providerId,
    );
    const availableDraftModel = enabledProviderIds.includes(draftProvider)
      ? findProviderModelOption(draftProvider, tab.draftModel, settingsSnapshot)
      : null;
    if (!availableDraftModel) {
      const fallback = resolveBlankTabFallback(
        settingsSnapshot,
        enabledProviderIds,
        draftProvider,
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

/** Creates a new Tab instance with all required state. */
export function createTab(options: TabCreateOptions): TabData {
  const tab = createTabRuntime(options, {
    onDiffNotesChanged: updateDiffNoteContext,
    onStreamingStateChanged: updateSendButton,
  });
  updateSendButton(tab);
  tab.executionCoordinator ??= createTabExecutionCoordinator(tab, options.plugin);
  if (options.plugin.conversationRuntimes && !options.plugin.conversationRuntimes.getByRuntimeId(tab.id)) {
    options.plugin.conversationRuntimes.register(tab.session);
  }
  return tab;
}

function createConversationExecutionBinding(conversation: Conversation) {
  return {
    conversationId: conversation.id,
    providerId: conversation.providerId,
    resumeSeed: {
      ...(conversation.sessionId ? { providerSessionId: conversation.sessionId } : {}),
      ...(conversation.providerState ? { providerState: conversation.providerState } : {}),
      ...(conversation.resumeAtMessageId
        ? { resumeCheckpoint: conversation.resumeAtMessageId }
        : {}),
    },
  };
}

function createTabExecutionCoordinator(
  tab: TabData,
  plugin: FeatureHost,
): ChatExecutionCoordinator {
  const interactionPort: ProviderInteractionPort = {
    requestApproval: (request, signal) => tab.state.interactions.requestApproval(request, signal),
    askUserQuestion: (request, signal) => tab.state.interactions.askUserQuestion(request, signal),
    requestPlanDecision: async (request, signal) => {
      const response = await tab.state.interactions.requestPlanDecision({
        ...request,
        input: tab.state.planFilePath ? { ...request.input, planFilePath: tab.state.planFilePath } : request.input,
      }, signal);
      const decision = response.decision;
      if (!signal.aborted && decision !== null && decision.type !== 'feedback') {
        await restorePrePlanMode(tab, plugin);
        if (decision.type === 'approve-new-session') {
          tab.state.pendingNewSessionPlan = decision.planContent;
          tab.state.cancelRequested = true;
        }
      }
      return response;
    },
    dismissInteraction: (id, reason) => tab.state.interactions.dismissInteraction(id, reason),
  };
  return new ChatExecutionCoordinator({
    lifecycleRegistry: plugin.providerHost.executionLifecycleRegistry,
    resolveBackend: providerId => ProviderRegistry.createExecutionBackend(
      plugin.providerHost,
      providerId,
    ),
    onBackgroundTurnCompletionDropped: report =>
      reportBackgroundTurnCompletionDrop(plugin.providerHost.diagnosticLog, report),
    persistence: plugin.executionPersistence,
    interactionPort,
    vaultWorkingDirectory: getVaultPath(plugin.app) ?? '.',
    createId: generateMessageId,
    onRequestedEvent: async event => {
      if (event.type === 'mode_changed') {
        await applyProviderModeChange(tab, plugin, normalizeProviderMode(tab, plugin, event.mode));
        return;
      }
      await tab.controllers.inputController?.handleExecutionEvent(event);
    },
    onSessionEvent: (event, context) => enqueueTabSessionEvent(
      tab,
      plugin,
      event,
      context,
    ),
    resolveMissingProviderSession: (conversationId, missingProviderSessionId) =>
      plugin.handleMissingProviderSession(conversationId, missingProviderSessionId),
    onError: error => {
      const message = stringifyDiagnosticError(error);
      const diagnosticError = createProviderDiagnosticError(message);
      new Notice(formatProviderDiagnosticNotice(diagnosticError));
      const rebuildSession = tab.session.conversationId
        ? () => {
            const conversationId = tab.session.conversationId;
            if (!conversationId) return;
            void plugin.handleMissingProviderSession(conversationId)
              .then((resolution) => {
                if (resolution === 'deleted' || resolution === 'not_found') {
                  new Notice(t('chat.errors.sessionRemoved'));
                  return;
                }
                return tab.controllers.inputController?.sendMessage();
              })
              .catch(() => new Notice(t('chat.errors.rebuildSession')));
          }
        : undefined;
      void ProviderRegistry.collectDiagnostics(tab.providerId, {
        settings: plugin.settings,
        resolveCliPath: () => plugin.providerHost.getResolvedProviderCliPath(tab.providerId),
      }).then((diagnostics) => {
        const environment = diagnostics?.environment
          ? {
              platform: Platform.isMacOS ? 'macOS' : Platform.isWin ? 'Windows' : 'Linux',
              cliPathConfigured: diagnostics.environment.cliPathConfigured ?? false,
              workingDirectoryAvailable: diagnostics.environment.workingDirectoryAvailable ?? true,
              ...(diagnostics.environment.cliVersion
                ? { cliVersion: diagnostics.environment.cliVersion }
                : {}),
            }
          : undefined;
        const messagesEl = tab.session.presentation?.dom.messagesEl;
        if (!messagesEl) return;
        renderProviderDiagnosticCard(
          messagesEl,
          plugin.app,
          createProviderDiagnosticReport(tab.providerId, diagnosticError, {
            platform: environment?.platform,
            runtimeStatus: getDiagnosticRuntimeStatus(tab.executionCoordinator?.state),
            readiness: diagnostics?.readiness,
            environment,
          }),
          { onRetry: () => void tab.controllers.inputController?.sendMessage(), onRebuildSession: rebuildSession },
        );
      }).catch(() => {
        const messagesEl = tab.session.presentation?.dom.messagesEl;
        if (!messagesEl) return;
        renderProviderDiagnosticCard(
          messagesEl,
          plugin.app,
          createProviderDiagnosticReport(tab.providerId, diagnosticError, {
            platform: Platform.isMacOS ? 'macOS' : Platform.isWin ? 'Windows' : 'Linux',
            runtimeStatus: getDiagnosticRuntimeStatus(tab.executionCoordinator?.state),
          }),
          { onRetry: () => void tab.controllers.inputController?.sendMessage(), onRebuildSession: rebuildSession },
        );
      });
    },
    warmExecution: {
      ownerId: tab.id,
      pool: plugin.warmExecutionPool,
      canCool: () => (
        !tab.state.isStreaming
        && !tab.state.isRewinding
        && !tab.state.requiresAction
        && tab.session.activeTurn === null
        && tab.lifecycleState !== 'closing'
      ),
      canCoolForHistoryRefresh: turn => (
        !tab.state.isStreaming
        && !tab.state.isRewinding
        && !tab.state.requiresAction
        && tab.session.activeTurn === turn
        && tab.lifecycleState !== 'closing'
      ),
      onWarmStateChanged: (isWarm) => {
        if (tab.lifecycleState === 'closing') return;
        tab.lifecycleState = isWarm ? 'warm' : 'cold';
      },
    },
  });
}

function getDiagnosticRuntimeStatus(
  state: ChatExecutionCoordinator['state'] | undefined,
): 'idle' | 'starting' | 'running' | 'failed' {
  switch (state) {
    case 'active': return 'running';
    case 'absent': return 'starting';
    case 'stale':
    case 'disposed': return 'failed';
    default: return 'idle';
  }
}

function showPreHandoffDiagnostic(plugin: FeatureHost, tab: TabData, error: unknown): void {
  const diagnosticError = createProviderDiagnosticError(error);
  new Notice(formatProviderDiagnosticNotice(diagnosticError));
  void ProviderRegistry.collectDiagnostics(tab.providerId, {
    settings: plugin.settings,
    resolveCliPath: () => plugin.providerHost.getResolvedProviderCliPath(tab.providerId),
  }).then((diagnostics) => {
    const messagesEl = tab.session.presentation?.dom.messagesEl;
    if (!messagesEl) return;
    const platform = Platform.isMacOS ? 'macOS' : Platform.isWin ? 'Windows' : 'Linux';
    const environment = diagnostics?.environment
      ? {
          platform,
          cliPathConfigured: diagnostics.environment.cliPathConfigured ?? false,
          workingDirectoryAvailable: diagnostics.environment.workingDirectoryAvailable ?? true,
          ...(diagnostics.environment.cliVersion
            ? { cliVersion: diagnostics.environment.cliVersion }
            : {}),
        }
      : undefined;
    renderProviderDiagnosticCard(
      messagesEl,
      plugin.app,
      createProviderDiagnosticReport(tab.providerId, diagnosticError, {
        platform,
        runtimeStatus: getDiagnosticRuntimeStatus(tab.executionCoordinator?.state),
        readiness: diagnostics?.readiness,
        environment,
      }),
      { onRetry: () => void tab.controllers.inputController?.sendMessage() },
    );
  }).catch(() => {
    const messagesEl = tab.session.presentation?.dom.messagesEl;
    if (!messagesEl) return;
    renderProviderDiagnosticCard(
      messagesEl,
      plugin.app,
      createProviderDiagnosticReport(tab.providerId, diagnosticError, {
        platform: Platform.isMacOS ? 'macOS' : Platform.isWin ? 'Windows' : 'Linux',
        runtimeStatus: getDiagnosticRuntimeStatus(tab.executionCoordinator?.state),
      }),
      { onRetry: () => void tab.controllers.inputController?.sendMessage() },
    );
  });
}

async function restorePrePlanMode(tab: TabData, plugin: FeatureHost, syncExecution = false): Promise<void> {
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

async function applyProviderModeChange(
  tab: TabData,
  plugin: FeatureHost,
  mode: string,
): Promise<void> {
  const previousMode = getTabPermissionMode(tab, plugin);
  if (mode === 'plan' && previousMode !== 'plan') {
    tab.state.prePlanPermissionMode ??= tab.session.permissionSelections.get(tab.providerId) ?? previousMode;
  }
  await updatePlanModeUI(tab, plugin, mode);
}

/** Names a background turn the tab itself ended without a reviewable completion; other traffic is normal. */
function reportBackgroundCompletionDrop(
  tab: TabData,
  plugin: FeatureHost,
  event: ProviderSessionEvent,
  cause: BackgroundTurnCompletionDropCause,
): void {
  if (event.scope.kind !== 'background') return;
  if (
    event.type !== 'background_turn_started'
    && event.type !== 'background_turn_completed'
  ) {
    return;
  }
  reportBackgroundTurnCompletionDrop(plugin.providerHost.diagnosticLog, {
    cause,
    providerId: tab.providerId,
    sequence: event.scope.sequence,
    sessionInstanceId: event.scope.sessionInstanceId,
    turnId: event.scope.turnId,
  });
}

/** Projects the runtime's unsent diff review notes into the composer context tray. */
function updateDiffNoteContext(tab: TabData): void {
  const notes = tab.state.diffNotes;
  if (notes.length === 0) {
    tab.ui.contextTray?.clearItems('diff-notes');
    return;
  }
  tab.ui.contextTray?.setItems('diff-notes', notes.map(note => {
    const fileName = note.filePath.split('/').pop() || note.filePath;
    const location = note.startLine !== undefined && note.startLine !== note.line
      ? `${fileName}:${note.startLine}-${note.line}`
      : `${fileName}:${note.line}`;
    return {
      id: note.id,
      kind: 'selection' as const,
      label: location,
      icon: 'message-square-plus',
      title: formatDiffNote(note),
      ariaLabel: t('chat.diffNotes.itemLabel', { location }),
      removeLabel: t('common.remove'),
      preview: {
        heading: `${t('chat.diffNotes.heading')}:`,
        content: note.body,
        deleteLabel: t('common.delete'),
        onDelete: () => tab.state.removeDiffNote(note.id),
      },
      onRemove: () => tab.state.removeDiffNote(note.id),
    };
  }));
}

async function handleTabSessionEvent(
  tab: TabData,
  plugin: FeatureHost,
  event: ProviderSessionEvent,
  context: ChatExecutionEventContext,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) {
    reportBackgroundCompletionDrop(tab, plugin, event, 'superseded-presentation');
    return;
  }
  if (event.type === 'session_state_changed') {
    tab.controllers.inputController?.updateQueueIndicator();
    updateSendButton(tab);
    return;
  }
  if (event.type === 'subagent_progress') {
    tab.controllers.streamController?.updateSubagentProgress(event.progress);
    return;
  }
  if (event.type === 'prompt_suggestion') {
    tab.ui.promptSuggestion?.setSuggestion(event.suggestion);
    return;
  }
  if (event.type === 'mode_changed') {
    await applyProviderModeChange(tab, plugin, normalizeProviderMode(tab, plugin, event.mode));
    if (!isCurrent()) return;
    return;
  }
  if (event.type === 'session_error') {
    new Notice(event.message);
    return;
  }
  if (event.scope.kind !== 'background') return;

  const turns = getBackgroundTurnBuffers(tab, context.bindingId);
  if (event.type === 'background_turn_started') {
    const conversation = tab.conversationId
      ? plugin.getConversationSync(tab.conversationId)
      : null;
    const turn = createBackgroundTurnRenderState(
      getConversationModelLabel(conversation, plugin.settings),
    );
    tab.controllers.streamController?.setTranscriptExecutionScope?.(turn.assistantMsg.id, {
      turnId: event.scope.turnId,
    });
    turns.set(event.scope.turnId, turn);
    return;
  }
  if (event.type === 'background_turn_completed') {
    const turn = turns.get(event.scope.turnId);
    turns.delete(event.scope.turnId);
    deleteBackgroundTurnBuffersIfEmpty(tab, context.bindingId, turns);
    if (!turn) {
      reportBackgroundCompletionDrop(tab, plugin, event, 'missing-render-state');
      return;
    }
    if (event.nativeAssistantId) {
      turn.assistantMsg.assistantMessageId = event.nativeAssistantId;
    }
    const hasVisibleOutput = await finalizeBackgroundTurn(tab, turn, isCurrent, plugin);
    if (!hasVisibleOutput) {
      reportBackgroundCompletionDrop(
        tab,
        plugin,
        event,
        isCurrent() ? 'no-visible-output' : 'superseded-presentation',
      );
    }
    if (isCurrent()) {
      const reportReviewableSettlement = hasVisibleOutput
        ? tab.captureReviewableSettlement?.('completed', {
          messageId: turn.assistantMsg.id,
          nativeMessageId: turn.assistantMsg.assistantMessageId,
        })
        : null;
      try {
        await tab.controllers.conversationController?.save(true);
      } finally {
        if (isCurrent()) reportReviewableSettlement?.();
      }
    }
    return;
  }
  const turn = turns.get(event.scope.turnId);
  if (!turn) return;
  await renderBackgroundTurnEvent(tab, turn, event as ProviderBackgroundOutputEvent, isCurrent);
}

function enqueueTabSessionEvent(
  tab: TabData,
  plugin: FeatureHost,
  event: ProviderSessionEvent,
  context: ChatExecutionEventContext,
): Promise<void> | undefined {
  const coordinator = tab.executionCoordinator;
  const isCurrent = () => (
    tab.executionCoordinator === coordinator
    && coordinator?.isEventContextCurrent(context) === true
  );
  if (!isCurrent()) {
    discardBackgroundTurnBuffers(tab, context.bindingId);
    return undefined;
  }

  if (event.type === 'subagent_updated') {
    const streamController = tab.controllers.streamController;
    const conversationController = tab.controllers.conversationController;
    if (!streamController || !conversationController) return undefined;
    const previousStatus = findSubagentStatus(tab.state.messages, event.subagent.id);
    if (!streamController.handleSessionSubagentUpdate(event.subagent)) return undefined;
    if (previousStatus === event.subagent.status) {
      return conversationController.scheduleProgressSave(() => enqueueTabBackgroundWork(tab, async () => {
        if (!isCurrent()) return;
        await conversationController.save(true);
        if (isCurrent()) coordinator?.notifyMayCool();
      }));
    }
    const pending = enqueueTabBackgroundWork(tab, async () => {
      if (!isCurrent()) return;
      await tab.controllers.conversationController?.save(true);
      if (isCurrent()) coordinator?.notifyMayCool();
    });
    return pending ?? undefined;
  }

  // A completed background task must update its card immediately. Keeping this
  // behind the general background FIFO makes the UI appear frozen while the
  // parent agent is still producing output or while transcript recovery runs.
  if (event.type === 'async_subagent_completed') {
    const streamController = tab.controllers.streamController;
    if (!streamController) return undefined;
    const providerSessionId = event.providerSessionId
      ?? tab.executionCoordinator?.snapshot?.providerSessionId;
    if (!providerSessionId) return undefined;

    const subagent = streamController.applyAsyncSubagentCompletion({
      type: 'async_subagent_completion',
      providerSessionId,
      taskId: event.subagentId,
      ...(event.toolCallId !== undefined ? { toolUseId: event.toolCallId } : {}),
      status: event.status,
      ...(event.result !== undefined ? { result: event.result } : {}),
    });
    if (!subagent) return undefined;

    const pending = enqueueTabBackgroundWork(tab, async () => {
      if (!isCurrent()) return;
      await streamController.recoverAsyncSubagentCompletion(
        subagent,
        providerSessionId,
      );
      if (!isCurrent()) return;
      const owner = subagent && tab.state.messages.find(message => message.toolCalls
        ?.some(tool => tool.subagent?.id === subagent.id));
      const reportReviewableSettlement = tab.captureReviewableSettlement?.(
        event.status === 'error' ? 'error' : 'completed',
        owner ? { messageId: owner.id, nativeMessageId: owner.assistantMessageId } : undefined,
      );
      try {
        await tab.controllers.conversationController?.save(true);
      } finally {
        if (isCurrent()) reportReviewableSettlement?.();
      }
    });
    return pending ?? undefined;
  }

  const pending = enqueueTabBackgroundWork(tab, async () => {
    if (!isCurrent()) {
      discardBackgroundTurnBuffers(tab, context.bindingId);
      return;
    }
    await handleTabSessionEvent(tab, plugin, event, context, isCurrent);
  });
  if (!pending) {
    discardBackgroundTurnBuffers(tab, context.bindingId);
  }
  return pending ?? undefined;
}

function findSubagentStatus(
  messages: readonly ChatMessage[],
  id: string,
): SubagentInfo['status'] | undefined {
  for (const message of messages) {
    const tool = message.toolCalls?.find(candidate => candidate.id === id);
    if (tool) return tool.subagent?.status;
  }
  return undefined;
}

function getBackgroundTurnBuffers(
  tab: TabData,
  bindingId: string,
): Map<string, BackgroundTurnRenderState> {
  let bindings = backgroundTurnBuffers.get(tab.session);
  if (!bindings) {
    bindings = new Map();
    backgroundTurnBuffers.set(tab.session, bindings);
  }
  let turns = bindings.get(bindingId);
  if (!turns) {
    turns = new Map();
    bindings.set(bindingId, turns);
  }
  return turns;
}

function deleteBackgroundTurnBuffersIfEmpty(
  tab: TabData,
  bindingId: string,
  turns: Map<string, BackgroundTurnRenderState>,
): void {
  if (turns.size > 0) return;
  const bindings = backgroundTurnBuffers.get(tab.session);
  bindings?.delete(bindingId);
  if (bindings?.size === 0) backgroundTurnBuffers.delete(tab.session);
}

function discardBackgroundTurnBuffers(tab: TabData, bindingId: string): void {
  const bindings = backgroundTurnBuffers.get(tab.session);
  bindings?.delete(bindingId);
  if (bindings?.size === 0) backgroundTurnBuffers.delete(tab.session);
}

function normalizeProviderMode(tab: TabData, plugin: FeatureHost, mode: string): string {
  const uiConfig = ProviderRegistry.getChatUIConfig(getTabProviderId(tab, plugin));
  const options = uiConfig.getPermissionModeOptions?.(getTabSettingsSnapshot(tab, plugin)) ?? [];
  if (options.some(option => option.value === mode)) return mode;
  if (mode === 'bypassPermissions' || mode === 'yolo') return 'yolo';
  if (mode === 'plan') return 'plan';
  return 'normal';
}

function getLiveTabCapabilities(tab: TabData): ProviderCapabilities {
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
    || tab.ui.imageContextManager?.hasImages() === true;
  const isSteer = isStreaming && tab.state.followUpMode === 'steer';
  const showSend = !isStreaming || (canSend && !isStopping);
  const showStop = isStreaming && (!canSend || isStopping);
  sendButtonEl.disabled = !canSend || (isSteer && !canSteer) || isStopping;
  sendButtonEl.toggleClass('is-streaming', false);
  setIcon(sendButtonEl, 'send');
  sendButtonEl.toggleClass('claudian-hidden', !showSend);
  const label = isStreaming ? t(isSteer ? 'chat.followUp.submitSteer' : 'chat.followUp.submitQueue') : t('chat.followUp.send');
  sendButtonEl.setAttribute('aria-label', label);
  const titleParts = [label];
  if (isStreaming && supportsSteer) {
    titleParts.push(`${t('chat.followUp.mode')} (${Platform.isMacOS ? 'Cmd' : 'Ctrl'}+Shift+Enter)`);
  }
  if (isStreaming && canSend && !isStopping) {
    titleParts.push(`${t('chat.followUp.stop')} (Esc)`);
  }
  sendButtonEl.setAttribute('title', titleParts.join(' · '));
  sendButtonEl.setAttribute('aria-haspopup', isStreaming && supportsSteer ? 'menu' : 'false');
  stopButtonEl.toggleClass('claudian-hidden', !showStop);
  stopButtonEl.toggleClass('claudian-input-stop-button--primary', isStreaming);
  stopButtonEl.disabled = isStopping;
  const stopLabel = t(isStopping ? 'chat.backgroundTasks.stopping' : 'chat.followUp.stop');
  if (isStopping) stopButtonEl.setAttribute('data-stopping-label', stopLabel);
  else stopButtonEl.removeAttribute('data-stopping-label');
  stopButtonEl.setAttribute('aria-label', stopLabel);
  stopButtonEl.setAttribute('title', isStopping ? stopLabel : `${stopLabel} (Esc)`);
}

/**
 * Binds and prepares the tab's provider execution session.
 */
export async function initializeTabExecution(
  tab: TabData,
  plugin: FeatureHost,
  conversationOverride?: Conversation | null,
): Promise<void>;
export async function initializeTabExecution(
  tab: TabData,
  plugin: FeatureHost,
  _legacyArg: unknown,
  conversationOverride?: Conversation | null,
): Promise<void>;
export async function initializeTabExecution(
  tab: TabData,
  plugin: FeatureHost,
  argOrOverride?: unknown,
  maybeOverride?: Conversation | null,
): Promise<void> {
  if (tab.lifecycleState === 'closing') {
    return;
  }

  // Support legacy 4-arg call sites (3rd arg was previously an MCP manager)
  const conversationOverride = isConversationLike(argOrOverride)
    ? argOrOverride
    : (argOrOverride === null ? null : maybeOverride);

  const conversation = conversationOverride ?? (
    tab.conversationId
      ? await plugin.getConversationById(tab.conversationId)
      : null
  );
  if (isClosingLifecycleState(tab.lifecycleState)) {
    return;
  }
  const providerId = getTabProviderId(tab, plugin, conversation);
  await ProviderWorkspaceRegistry.ensureInitialized(plugin.providerHost, providerId, 'tab-execution');
  if (isClosingLifecycleState(tab.lifecycleState)) {
    return;
  }
  refreshTabWorkspaceServices(tab, plugin);
  syncTabProviderServices(tab, plugin);
  if (!tab.executionCoordinator) {
    tab.executionCoordinator = createTabExecutionCoordinator(tab, plugin);
  }
  await tab.executionCoordinator.bindConversation(conversation
    ? {
      conversationId: conversation.id,
      providerId,
      resumeSeed: {
        ...(conversation.sessionId ? { providerSessionId: conversation.sessionId } : {}),
        ...(conversation.providerState ? { providerState: conversation.providerState } : {}),
        ...(conversation.resumeAtMessageId
          ? { resumeCheckpoint: conversation.resumeAtMessageId }
          : {}),
      },
    }
    : null);
  if (conversation) {
    await tab.executionCoordinator.prepare();
  }
  if (isClosingLifecycleState(tab.lifecycleState)) return;

  tab.providerId = providerId;
  if (conversation) {
    tab.draftModel = null;
    tab.lifecycleState = 'warm';
  }
}

function isConversationLike(value: unknown): value is Conversation {
  return !!value
    && typeof value === 'object'
    && typeof (value as Conversation).id === 'string'
    && Array.isArray((value as Conversation).messages);
}

function initializeContextManagers(
  tab: TabData,
  plugin: FeatureHost,
  onUserModified?: () => void,
): void {
  const { dom } = tab;
  const app = plugin.app;
  const contextTray = tab.ui.contextTray;
  if (!contextTray) {
    throw new Error('Composer context tray must be initialized before context managers');
  }

  tab.ui.fileContextManager = new FileContextManager(
    app,
    dom.contextRowEl,
    dom.inputEl,
    {
      getExcludedTags: () => plugin.settings.excludedTags,
      getAutoAttachFocusedNote: () => plugin.settings.autoAttachFocusedNote !== false,
      getExternalContexts: () => tab.ui.externalContextSelector?.getExternalContexts() || [],
      onUserChipsChanged: onUserModified,
      onCurrentNoteChanged: (notePath) => {
        if (!tab.conversationId) return;
        void plugin.updateConversation(tab.conversationId, {
          currentNote: notePath ?? undefined,
        });
      },
      onScopeChanged: (notePath) => tab.ui.scopePreview?.setCurrentNote(notePath),
    },
    dom.inputContainerEl,
    contextTray,
  );
  tab.ui.fileContextManager.setMcpManager(getProviderMcpManager(getTabProviderId(tab, plugin)));

  tab.ui.imageContextManager = new ImageContextManager(
    dom.inputContainerEl,
    dom.inputEl,
    { onUserImagesChanged: onUserModified },
    dom.contextRowEl,
    contextTray,
    plugin.app,
  );
}

function initializeSlashCommands(
  tab: TabData,
  plugin: FeatureHost,
  catalogInfo?: ProviderCatalogInfo,
): void {
  const { dom, state } = tab;
  const canActOnSession = () => !state.isCreatingConversation && !state.isSwitchingConversation && !state.isRewinding;
  let changingPlanMode = false;
  const canChangePlanMode = () => canActOnSession() && !changingPlanMode && !state.isStreaming
    && tab.executionCoordinator?.state !== 'active' && getTabCapabilities(tab, plugin).supportsPlanMode;
  const getPlanOption = () => {
    if (!canChangePlanMode()) return undefined;
    const settings = getTabSettingsSnapshot(tab, plugin);
    if (settings.permissionMode === 'plan') return undefined;
    return getTabChatUIConfig(tab, plugin).getPermissionModeOptions?.(settings)
      ?.find(option => option.isPlanMode || option.value === 'plan');
  };

  const changePlanMode = (change: () => Promise<void>): void => {
    changingPlanMode = true;
    commitProvisionalTab(tab);
    void change().catch((error: unknown) => {
      new Notice(error instanceof Error ? error.message : t('chat.composer.permissionModeChangeFailed'));
    }).finally(() => { changingPlanMode = false; });
  };

  dom.inputEl.setSkillProvider?.(getTabProviderId(tab, plugin));
  tab.ui.slashCommandDropdown = new SlashCommandDropdown(
    dom.inputContainerEl,
    dom.inputEl,
    {
      onSelect: () => {},
      onHide: () => {},
    },
    {
      providerId: getTabProviderId(tab, plugin),
      hiddenCommands: getTabHiddenCommands(tab, plugin),
      providerConfig: catalogInfo?.config,
      providerDiscovery: catalogInfo?.discovery,
      sessionActions: [
        {
          name: 'plan',
          get description() { return t('chat.composer.modePlanGenericDescription'); },
          get label() { return t('chat.slashMenu.switchMode'); },
          canRun: () => Boolean(getPlanOption()),
          run: () => {
            const option = getPlanOption();
            if (!option) return;
            changePlanMode(() => updatePlanModeUI(tab, plugin, option.value, { syncExecution: true }));
          },
        },
        {
          name: 'default',
          get description() { return t('chat.slashMenu.exitPlan'); },
          get label() { return t('chat.slashMenu.switchMode'); },
          canRun: () => canChangePlanMode() && getTabChatUIConfig(tab, plugin).planExitSlashCommand === 'default'
            && getTabPermissionMode(tab, plugin) === 'plan',
          run: () => changePlanMode(() => restorePrePlanMode(tab, plugin, true)),
        },
        {
          name: 'mcp',
          get description() { return t('chat.slashMenu.mcpDescription'); },
          get label() { return t('chat.slashMenu.openMcp'); },
          canRun: () => canActOnSession() && getTabCapabilities(tab, plugin).supportsMcpTools
            && Boolean(tab.ui.mcpServerSelector?.canOpen()),
          run: () => {
            const conversationId = tab.conversationId;
            tab.ui.mcpServerSelector?.open(plugin.app, enabled => {
              tab.session.captureMetadataContext();
              if (!conversationId || tab.conversationId !== conversationId) return;
              void plugin.updateConversation(conversationId, {
                enabledMcpServers: enabled.size ? [...enabled] : undefined,
              }).catch(() => new Notice(t('chat.slashMenu.mcpSaveFailed')));
            });
          },
        },
        ...SIDE_CHAT_COMMANDS.map(name => ({
          name,
          get description() { return t('chat.slashMenu.sideDescription'); },
          get label() { return t('chat.slashMenu.sideDraft'); },
          canRun: () => getSideChatCheckpoint(tab, plugin) !== null,
        })),
        {
          name: 'resume',
          get description() { return t('chat.commands.resume'); },
          get label() { return t('chat.slashMenu.openHistory'); },
          canRun: () => canActOnSession() && getTabCapabilities(tab, plugin).supportsNativeHistory
            && Boolean(tab.controllers.inputController),
          run: () => tab.controllers.inputController?.showResumeDropdown(),
        },
      ],
    }
  );
}

/**
 * Initializes instruction mode and todo panel for a tab.
 */
function initializeInstructionAndTodo(tab: TabData, plugin: FeatureHost): void {
  const { dom } = tab;

  syncTabProviderServices(tab, plugin);
  ensureTitleGenerationService(tab, plugin);
  tab.ui.instructionModeManager = new InstructionModeManagerClass(
    dom.inputEl,
    {
      onSubmit: async (rawInstruction) => {
        await tab.controllers.inputController?.handleInstructionSubmit(rawInstruction);
      },
      getInputWrapper: () => dom.inputWrapper,
    }
  );

  // Bang bash mode (! command execution)
  if (isBangBashEnabled(plugin.settings)) {
    const vaultPath = getVaultPath(plugin.app);
    if (vaultPath) {
      const enhancedPath = getEnhancedPath();
      const bashService = new BangBashService(vaultPath, enhancedPath);

      tab.ui.bangBashModeManager = new BangBashModeManagerClass(
        dom.inputEl,
        {
          onSubmit: async (command) => {
            const statusPanel = tab.ui.statusPanel;
            if (!statusPanel) return;

            const id = `bash-${Date.now()}`;
            statusPanel.addBashOutput({ id, command, status: 'running', output: '' });

            const result = await bashService.execute(command);
            const output = [result.stdout, result.stderr, result.error].filter(Boolean).join('\n').trim();
            const status = result.exitCode === 0 ? 'completed' : 'error';
            statusPanel.updateBashOutput(id, { status, output, exitCode: result.exitCode });
          },
          getInputWrapper: () => dom.inputWrapper,
        }
      );
    }
  }

  tab.ui.statusPanel = new StatusPanel();
  tab.ui.statusPanel.mount(dom.statusPanelContainerEl);

  tab.ui.changedFilesPanel = new ChangedFilesPanel({
    onOpenFile: (path) => {
      void openVaultFile(plugin.app, { path });
    },
    onJumpToMessage: (messageId) => {
      const message = tab.renderer?.revealMessage(messageId);
      if (message) tab.ui.navigationSidebar?.jumpToMessage(message);
    },
  });
  tab.ui.changedFilesPanel.mount(dom.inputContainerEl, dom.queueIndicatorEl);
}

function isBangBashEnabled(settings: Record<string, unknown>): boolean {
  return ProviderRegistry.getEnabledProviderIds(settings).some((providerId) => (
    ProviderRegistry.getChatUIConfig(providerId).isBangBashEnabled?.(settings) ?? false
  ));
}

/**
 * Creates and wires the input toolbar for a tab.
 */
function initializeInputToolbar(
  tab: TabData,
  plugin: FeatureHost,
  getProviderCatalogConfig?: () => ProviderCatalogInfo,
  onProviderChanged?: (providerId: ProviderId) => void | Promise<void>,
  onUserModified?: () => void,
  onCommandContextChanged?: () => void,
): void {
  const { dom } = tab;

  const inputToolbar = dom.inputWrapper.createDiv({ cls: 'claudian-input-toolbar' });

  // Blank-tab UI config wrapper that returns mixed model options
  const blankTabUIConfigProxy = (): ProviderChatUIConfig => {
    const draftProvider = tab.providerId;
    const baseConfig = ProviderRegistry.getChatUIConfig(draftProvider);
    return {
      ...baseConfig,
      getModelOptions: (settings: Record<string, unknown>) =>
        getBlankTabModelOptions(settings, plugin.providerHost.cliLifecycle),
    };
  };

  const modelSelection = new TabModelSelectionCoordinator({
    readDraft: () => ({
      providerId: tab.providerId,
      model: tab.draftModel,
    }),
    applyModel: (model) => {
      tab.draftModel = model;
    },
    applyProviderTarget: ({ providerId, model }) => {
      tab.draftModel = model;
      tab.providerId = providerId;
      syncTabProviderServices(tab, plugin);
      tab.ui.slashCommandDropdown?.clearProviderCatalog?.();
      tab.controllers.conversationController?.initializeWelcome();
    },
    restoreDraft: ({ providerId, model }) => {
      tab.draftModel = model;
      tab.providerId = providerId;
      syncTabProviderServices(tab, plugin);
      syncSlashCommandDropdownForProvider(tab, plugin, getProviderCatalogConfig);
      refreshTabProviderUI(tab);
      applyProviderUIGating(tab, plugin);
    },
    initializeProvider: async (providerId) => {
      await onProviderChanged?.(providerId);
    },
  });

  const toolbarComponents = createInputToolbar(inputToolbar, {
    reasoningReturnPoints: tab.session.reasoningReturnPoints,
    getModelProvider: () => ({
      id: tab.providerId,
      label: ProviderRegistry.getProviderDisplayName(tab.providerId),
    }),
    getFavoriteModels: () => plugin.settings.favoriteModels ?? [],
    onFavoriteModelToggle: async (model) => {
      const providerId = model.providerId ?? tab.providerId;
      await plugin.mutateSettings((settings) => {
        const favorites = settings.favoriteModels ?? [];
        const exists = favorites.some(favorite => favorite.providerId === providerId && favorite.model === model.value);
        settings.favoriteModels = exists
          ? favorites.filter(favorite => favorite.providerId !== providerId || favorite.model !== model.value)
          : [...favorites, { providerId, model: model.value }];
      });
      for (const view of plugin.getAllViews()) view.refreshModelSelector();
    },
    getUIConfig: () => {
      if (tab.conversationId === null) {
        return blankTabUIConfigProxy();
      }
      return getTabChatUIConfig(tab, plugin);
    },
    getCapabilities: () => getTabCapabilities(tab, plugin),
    getSettings: () => getTabSettingsSnapshot(tab, plugin),
    getEnvironmentVariables: () => plugin.getActiveEnvironmentVariables(),
    onAddContext: () => tab.ui.fileContextManager?.openMentionPicker(),
    onAddPdf: () => tab.ui.fileContextManager?.openPdfPicker(),
    onExternalFilesSelected: (paths) => tab.ui.fileContextManager?.addExternalFiles(paths),
    onContextPathActivate: (contextPath) => tab.ui.fileContextManager?.activateContextPath(contextPath),
    onModelChange: async (model: string, selectedProviderId?: ProviderId) => {
      // For blank tabs, update draft model and derive provider
      if (tab.conversationId === null) {
        const selectionIntent = plugin.chatModelSelection.beginIntent();
        const request = modelSelection.beginRequest();
        const newProvider = selectedProviderId ?? getEnabledProviderForModel(model, plugin.settings);
        const result = await modelSelection.selectBlank(request, {
          providerId: newProvider,
          model,
        });
        if (result.status === 'superseded') return;

        const uiConfig = ProviderRegistry.getChatUIConfig(newProvider);
        await plugin.chatModelSelection.commitIntent(
          selectionIntent,
          { providerId: newProvider, model },
        );
        if (!result.isCurrent()) return;

        syncSlashCommandDropdownForProvider(tab, plugin, getProviderCatalogConfig);
        onUserModified?.();
        await uiConfig.prepareModelMetadata?.(
          model,
          getProviderSettingsSnapshotWithModel(plugin.settings, newProvider, model),
          { plugin: plugin.providerHost },
        );
        tab.ui.thinkingBudgetSelector?.updateDisplay();
        tab.ui.serviceTierToggle?.updateDisplay();
        tab.ui.modelSelector?.updateDisplay();
        tab.ui.modeSelector?.updateDisplay();
        // Re-render options (provider may have changed reasoning controls)
        tab.ui.modelSelector?.renderOptions();
        tab.ui.modeSelector?.renderOptions();
        applyProviderUIGating(tab, plugin);
        return;
      }

      // For bound tabs, reject cross-provider model changes
      const boundProvider = tab.providerId;
      const modelProvider = getProviderForModel(model, plugin.settings);
      if (modelProvider !== boundProvider) {
        new Notice(t('chat.errors.boundProvider'));
        tab.ui.modelSelector?.updateDisplay();
        return;
      }
      const selectionIntent = plugin.chatModelSelection.beginIntent();
      const request = modelSelection.beginRequest();

      const uiConfig: ProviderChatUIConfig = getTabChatUIConfig(tab, plugin);
      const normalizedModel = normalizeProviderModelSelection(boundProvider, plugin.settings, model) ?? model;
      const providerSettings = getProviderSettingsSnapshotWithModel(
        plugin.settings,
        boundProvider,
        normalizedModel,
      ) as TabProviderSettings;

      if (tab.conversationId) {
        await plugin.updateConversation(tab.conversationId, {
          selectedModel: normalizedModel,
        });
      }
      onUserModified?.();
      await plugin.chatModelSelection.commitIntent(
        selectionIntent,
        { providerId: boundProvider, model: normalizedModel },
      );
      if (!modelSelection.isCurrent(request)) return;

      await uiConfig.prepareModelMetadata?.(
        normalizedModel,
        providerSettings,
        { plugin: plugin.providerHost },
      );
      tab.ui.thinkingBudgetSelector?.updateDisplay();
      tab.ui.serviceTierToggle?.updateDisplay();
      tab.ui.modelSelector?.updateDisplay();
      tab.ui.modelSelector?.renderOptions();
    },
    onModeChange: async (mode: string) => {
      await updateTabProviderSettings(tab, plugin, (settings) => {
        getTabChatUIConfig(tab, plugin).applyModeSelection?.(mode, settings);
      });
      tab.ui.modeSelector?.updateDisplay();
      tab.ui.modeSelector?.renderOptions();
      onUserModified?.();
    },
    onThinkingBudgetChange: async (budget: string) => {
      const providerId = getTabProviderId(tab, plugin);
      const model = getTabSelectedModel(tab, plugin) ?? getTabSettingsSnapshot(tab, plugin).model;
      await updateTabProviderSettings(tab, plugin, (settings) => {
        settings.thinkingBudget = budget;
        getTabChatUIConfig(tab, plugin).applyReasoningSelection?.(model, budget, settings);
      }, model);
      tab.session.reasoningSelections.set(`${providerId}:${model}`, budget);
      onUserModified?.();
    },
    onEffortLevelChange: async (effort: string) => {
      const providerId = getTabProviderId(tab, plugin);
      const model = getTabSelectedModel(tab, plugin) ?? getTabSettingsSnapshot(tab, plugin).model;
      await updateTabProviderSettings(tab, plugin, (settings) => {
        settings.effortLevel = effort;
        getTabChatUIConfig(tab, plugin).applyReasoningSelection?.(model, effort, settings);
      }, model);
      tab.session.reasoningSelections.set(`${providerId}:${model}`, effort);
      onUserModified?.();
    },
    onServiceTierChange: async (serviceTier: string) => {
      await updateTabServiceTier(tab, plugin, serviceTier);
      onUserModified?.();
    },
    onPermissionModeChange: async (mode: string) => {
      await updateTabProviderSettings(tab, plugin, (settings) => {
        const uiConfig = getTabChatUIConfig(tab, plugin);
        if (uiConfig.applyPermissionMode) {
          uiConfig.applyPermissionMode(mode, settings);
        } else {
          settings.permissionMode = mode;
        }
      });
      tab.ui.permissionToggle?.updateDisplay();
      onUserModified?.();
    },
  });

  // Keep the primary action in the toolbar flow so it never overlaps provider controls.
  toolbarComponents.sendButtonSlot.appendChild(dom.sendButtonEl);
  toolbarComponents.sendButtonSlot.appendChild(dom.stopButtonEl);

  dom.eventCleanups.push(() => {
    toolbarComponents.destroy();
    tab.ui.refreshComposerLocale = null;
  });

  tab.ui.modelSelector = toolbarComponents.modelSelector;
  tab.ui.modeSelector = toolbarComponents.modeSelector;
  tab.ui.thinkingBudgetSelector = toolbarComponents.thinkingBudgetSelector;
  tab.ui.contextUsageMeter = toolbarComponents.contextUsageMeter;
  tab.ui.externalContextSelector = toolbarComponents.externalContextSelector;
  if (tab.ui.contextTray) {
    toolbarComponents.externalContextSelector.setContextTray(tab.ui.contextTray);
  }
  tab.ui.mcpServerSelector = toolbarComponents.mcpServerSelector;
  tab.ui.permissionToggle = toolbarComponents.permissionToggle;
  tab.ui.serviceTierToggle = toolbarComponents.serviceTierToggle;
  tab.ui.refreshComposerLocale = () => {
    toolbarComponents.refreshLocale();
    updateSendButton(tab);
    tab.controllers.inputController?.updateQueueIndicator();
    tab.controllers.conversationController?.refreshWelcomeLocale();
  };

  tab.ui.mcpServerSelector.setMcpManager(getProviderMcpManager(getTabProviderId(tab, plugin)));
  tab.ui.mcpServerSelector.setOnChange(() => {
    onUserModified?.();
  });

  // Sync @-mentions to UI selector
  tab.ui.fileContextManager?.setOnMcpMentionChange((servers) => {
    tab.ui.mcpServerSelector?.addMentionedServers(servers);
  });

  // Wire external context changes
  tab.ui.externalContextSelector.setOnChange((paths) => {
    tab.ui.scopePreview?.setExternalContextPaths(paths);
    if (tab.conversationId) {
      void plugin.updateConversation(tab.conversationId, {
        externalContextPaths: paths.length > 0 ? [...paths] : undefined,
      });
    }
    tab.ui.fileContextManager?.preScanExternalContexts();
    onCommandContextChanged?.();
    onUserModified?.();
  });

  // Initialize persistent paths
  tab.ui.externalContextSelector.setPersistentPaths(
    plugin.settings.persistentExternalContextPaths || []
  );

  // Wire persistence changes
  tab.ui.externalContextSelector.setOnPersistenceChange((paths) => {
    void plugin.mutateSettings((settings) => {
      settings.persistentExternalContextPaths = paths;
    });
  });

  refreshTabProviderUI(tab);

  // Gate provider-specific UI elements
  applyProviderUIGating(tab, plugin);
}

export interface InitializeTabUIOptions {
  getProviderCatalogConfig?: ProviderCatalogResolver;
  onProviderChanged?: (providerId: ProviderId) => void | Promise<void>;
  onCommandContextChanged?: () => void;
}

/**
 * Initializes the tab's UI components.
 * Call this after the tab is created and before it becomes active.
 */
export function initializeTabUI(
  tab: TabData,
  plugin: FeatureHost,
  options: InitializeTabUIOptions = {}
): void {
  const { dom, state } = tab;
  const onUserModified = (): void => commitProvisionalTab(tab);
  tab.providerCatalogResolver = options.getProviderCatalogConfig ?? null;

  tab.ui.contextTray = new ComposerContextTray(dom.contextRowEl, {
    onDidChange: () => {
      tab.renderer?.scrollToBottomIfNeeded();
    },
  });
  // Track the editor's height cap without measuring layout on every keystroke.
  dom.eventCleanups.push(installTextareaSizing(dom.inputEl));
  dom.inputEl.setCommandResolver?.((token, atInputStart) =>
    tab.ui.slashCommandDropdown?.resolveCommandKind(token, atInputStart) ?? null);
  initializeContextManagers(tab, plugin, onUserModified);

  const catalogInfo = options.getProviderCatalogConfig?.() ?? null;
  initializeSlashCommands(tab, plugin, catalogInfo);

  if (dom.messagesEl.parentElement) {
    tab.ui.navigationSidebar = new NavigationSidebar(
      dom.messagesEl.parentElement,
      dom.messagesEl,
      (intent) => {
        if (intent === 'bottom') clearPromptScroll(dom.messagesEl);
        state.navigationScrollIntent = intent;
        state.autoScrollEnabled = intent === 'bottom'
          && (plugin.settings.enableAutoScroll ?? true);
      },
      plugin.app,
      () => tab.renderer?.revealAllMessages() ?? null,
    );
    dom.setHeaderDirectoryHandler?.(() => tab.ui.navigationSidebar?.toggleDirectory());
  }

  initializeInstructionAndTodo(tab, plugin);
  tab.ui.promptSuggestion = new PromptSuggestionController(dom.inputComposerEl, dom.inputEl);
  initializeInputToolbar(
    tab,
    plugin,
    options.getProviderCatalogConfig,
    options.onProviderChanged,
    onUserModified,
    options.onCommandContextChanged,
  );

  const openVaultPath = (path: string) => {
    void openVaultFile(plugin.app, { path });
  };
  let pendingArtifactsFrame: ScheduledAnimationFrame | null = null;
  const runSyncConversationArtifacts = () => {
    const messages = state.messages;
    tab.ui.changedFilesPanel?.update(messages, state.currentConversationId);
    tab.ui.contextUsageMeter?.setWorkingContext(
      collectWorkingContextFiles(messages),
      { onOpenFile: openVaultPath },
    );
  };
  const scheduleSyncConversationArtifacts = () => {
    if (pendingArtifactsFrame !== null) return;
    pendingArtifactsFrame = scheduleAnimationFrame(() => {
      pendingArtifactsFrame = null;
      runSyncConversationArtifacts();
    }, dom.messagesEl.ownerDocument.defaultView ?? null);
  };
  dom.eventCleanups.push(() => {
    if (pendingArtifactsFrame !== null) {
      cancelScheduledAnimationFrame(pendingArtifactsFrame);
      pendingArtifactsFrame = null;
    }
  });

  dom.eventCleanups.push(tab.session.bindPresentationCallbacks('widgets', {
    onMessagesChanged: scheduleSyncConversationArtifacts,
    onStreamingStateChanged: scheduleSyncConversationArtifacts,
    onUsageChanged: (usage) => {
      tab.ui.contextUsageMeter?.update(usage);
    },
    onTodosChanged: (todos) => tab.ui.statusPanel?.updateTodos(todos),
    onAutoScrollChanged: () => tab.ui.navigationSidebar?.updateVisibility(),
  }));
  tab.ui.contextUsageMeter?.update(state.usage);
  runSyncConversationArtifacts();

  // ResizeObserver to detect overflow changes (e.g., content growth)
  const resizeObserver = new ResizeObserver(() => {
    tab.ui.navigationSidebar?.updateVisibility();
  });
  resizeObserver.observe(dom.messagesEl);
  dom.eventCleanups.push(() => resizeObserver.disconnect());
}

export interface ForkContext {
  messages: ChatMessage[];
  /** A fork captured during execution must never replace its running source. */
  requireNewTab?: boolean;
  sourceTabId?: string;
  sourceConversationId?: string | null;
  providerId?: ProviderId;
  sourceSessionId: string;
  sourceProviderState?: Record<string, unknown>;
  sourceSelectedModel?: string;
  resumeAt: string;
  sourceTitle?: string;
  /** 1-based index used for fork title suffix (counts only canonical user messages). */
  forkAtUserMessage?: number;
  currentNote?: string;
  /** Present for side chats, including when the child has no initial question. */
  sideQuestion?: string;
}

function deepCloneMessages(messages: ChatMessage[]): ChatMessage[] {
  if (typeof structuredClone === 'function') {
    return structuredClone(messages);
  }
  return JSON.parse(JSON.stringify(messages)) as ChatMessage[];
}

function isClosingLifecycleState(state: TabData['lifecycleState']): boolean {
  return state === 'closing';
}

export function commitProvisionalTab(tab: TabData): void {
  if (tab.lifecycleState === 'provisional') {
    tab.lifecycleState = 'cold';
  }
}

interface ForkSource {
  providerId?: ProviderId;
  sourceSessionId: string;
  sourceProviderState?: Record<string, unknown>;
  sourceSelectedModel?: string;
  sourceTitle?: string;
  currentNote?: string;
}

/**
 * Resolves session ID and conversation metadata needed for forking.
 * Prefers the live service session ID; falls back to persisted conversation metadata.
 * Shows a notice and returns null when no session can be resolved.
 */
async function resolveForkSource(
  tab: TabData,
  plugin: FeatureHost,
  assistantCheckpointId: string,
): Promise<ForkSource | null> {
  const streaming = tab.state.isStreaming;
  const conversation = tab.conversationId
    ? plugin.getConversationSync(tab.conversationId)
    : null;

  const fallback = async (): Promise<string | null> => {
    const history = ProviderRegistry.getConversationHistoryService(conversation?.providerId ?? tab.providerId);
    return history.resolveForkSourceSessionId?.(conversation) ?? history.resolveSessionIdForConversation(conversation);
  };
  const coordinatedSource = tab.executionCoordinator
    ? await tab.executionCoordinator.resolveForkSource(assistantCheckpointId, fallback)
    : null;
  const sourceSessionId = coordinatedSource?.sessionId ?? await fallback();
  // Background work can start while we resolve the source checkpoint.
  if (streaming && tab.executionCoordinator?.blocksStreamingFork) {
    new Notice(t('chat.fork.unavailableStreaming'));
    return null;
  }

  if (!sourceSessionId) {
    new Notice(t('chat.fork.failed', { error: t('chat.fork.errorNoSession') }));
    return null;
  }

  const providerId = getTabProviderId(tab, plugin, conversation);

  return {
    providerId,
    sourceSessionId,
    sourceProviderState: conversation?.providerState,
    sourceSelectedModel: conversation
      ? resolveConversationModel(plugin.settings, providerId, conversation).model
      : getTabSelectedModel(tab, plugin) ?? undefined,
    sourceTitle: conversation?.title,
    currentNote: conversation?.currentNote,
  };
}

function getSideChatCheckpoint(tab: TabData, plugin: FeatureHost): { index: number; id: string } | null {
  const { state } = tab;
  const capabilities = getTabCapabilities(tab, plugin);
  if (!capabilities.supportsFork || !tab.conversationId || !tab.session.presentation?.hooks?.forkRequest
    || state.isCreatingConversation || state.isSwitchingConversation || state.isRewinding
    || state.followUps.editingMessage) return null;

  const active = state.isStreaming || tab.executionCoordinator?.state === 'active';
  if (capabilities.forkMode === 'full-session'
    || (capabilities.forkMode === 'checkpoint' && capabilities.supportsForkDuringTurn === false)) {
    const index = state.messages.length - 1;
    const latest = state.messages[index];
    return !active && !tab.session.activeTurn && !tab.session.hasBackgroundWork
      && latest?.role === 'assistant' && !latest.isInterrupt
      ? { index, id: latest.assistantMessageId ?? latest.id } : null;
  }
  if (active && capabilities.supportsForkDuringTurn === false) return null;
  if (capabilities.supportsForkDuringTurn && active) {
    const history = getForkHistory(tab, capabilities);
    return history ? lastSettledCheckpoint(history) : null;
  }
  const messages = state.messages;
  let end = messages.length;
  if (active) {
    while (end > 0 && !isCanonicalUserMessage(messages[end - 1])) end--;
    end--;
  }
  for (let index = end - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'assistant' && message.assistantMessageId) {
      return { index, id: message.assistantMessageId };
    }
  }
  return null;
}

async function openSideChat(tab: TabData, plugin: FeatureHost, question: string): Promise<boolean> {
  const checkpoint = getSideChatCheckpoint(tab, plugin);
  const fork = tab.session.presentation?.hooks?.forkRequest;
  if (!checkpoint || !fork) return false;
  const sourceConversationId = tab.conversationId;
  const messages = deepCloneMessages(tab.state.messages.slice(0, checkpoint.index + 1));
  const source = await resolveForkSource(tab, plugin, checkpoint.id);
  if (!source || tab.conversationId !== sourceConversationId) return false;
  return await fork({
    ...source,
    messages,
    sourceTabId: tab.id,
    sourceConversationId,
    resumeAt: checkpoint.id,
    forkAtUserMessage: messages.filter(isCanonicalUserMessage).length,
    sideQuestion: question,
  }) === true;
}

function lastSettledCheckpoint(messages: ChatMessage[]): { index: number; id: string } | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === 'assistant' && !message.isInterrupt && message.assistantMessageId) {
      return { index, id: message.assistantMessageId };
    }
  }
  return null;
}

function getForkHistory(tab: TabData, capabilities: ProviderCapabilities): ChatMessage[] | null {
  if (capabilities.forkMode === 'checkpoint' && capabilities.supportsForkDuringTurn === false
    && (tab.session.activeTurn || tab.session.hasBackgroundWork || tab.executionCoordinator?.state === 'active')) return null;
  if (capabilities.supportsForkDuringTurn && (tab.session.hasBackgroundWork || backgroundTurnBuffers.has(tab.session))) {
    return null;
  }
  if (!tab.state.isStreaming) return tab.state.messages;
  if (tab.executionCoordinator?.blocksStreamingFork) return null;
  if (!capabilities.supportsForkDuringTurn || capabilities.forkMode === 'full-session'
    || !tab.conversationId || tab.state.isSwitchingConversation || tab.state.isCreatingConversation) return null;
  return tab.state.messagesBeforeStream;
}

async function handleForkRequest(
  tab: TabData,
  plugin: FeatureHost,
  assistantMessageId: string,
  forkRequestCallback: (forkContext: ForkContext) => Promise<void | boolean>,
): Promise<void> {
  const { state } = tab;

  const capabilities = getTabCapabilities(tab, plugin);
  if (!capabilities.supportsFork) {
    new Notice(t('chat.errors.forkUnsupported'));
    return;
  }

  const msgs = getForkHistory(tab, capabilities);
  if (!msgs) {
    new Notice(t('chat.fork.unavailableStreaming'));
    return;
  }
  if (state.isRewinding) {
    new Notice(t('chat.rewind.inProgress'));
    return;
  }

  const assistantIdx = msgs.findIndex(
    message => message.id === assistantMessageId && message.role === 'assistant',
  );
  if (state.isStreaming && (assistantIdx === -1 || msgs[assistantIdx].isInterrupt)) {
    new Notice(t('chat.fork.unavailableStreaming'));
    return;
  }
  if (assistantIdx === -1) {
    new Notice(t('chat.fork.failed', { error: t('chat.fork.errorMessageNotFound') }));
    return;
  }

  const assistantMessage = msgs[assistantIdx];
  const fullSession = capabilities.forkMode === 'full-session';
  if (fullSession && (assistantIdx !== msgs.length - 1 || assistantMessage.isInterrupt)) {
    new Notice(t('chat.fork.unavailableNotLatest'));
    return;
  }
  const checkpointId = assistantMessage.assistantMessageId ?? (fullSession ? assistantMessage.id : undefined);
  if (!checkpointId) {
    new Notice(t('chat.fork.unavailableNoUuid'));
    return;
  }

  const messages = deepCloneMessages(msgs.slice(0, assistantIdx + 1));
  const sourceConversationId = tab.conversationId;
  const requireNewTab = state.isStreaming;
  const source = await resolveForkSource(tab, plugin, checkpointId);
  if (!source || tab.conversationId !== sourceConversationId) return;

  await forkRequestCallback({
    messages,
    ...(requireNewTab ? { requireNewTab: true } : {}),
    sourceTabId: tab.id,
    sourceConversationId,
    providerId: source.providerId,
    sourceSessionId: source.sourceSessionId,
    sourceProviderState: source.sourceProviderState,
    sourceSelectedModel: source.sourceSelectedModel,
    resumeAt: checkpointId,
    sourceTitle: source.sourceTitle,
    forkAtUserMessage: messages.filter(isCanonicalUserMessage).length,
    currentNote: source.currentNote,
  });
}

async function handleForkAll(
  tab: TabData,
  plugin: FeatureHost,
  forkRequestCallback: (forkContext: ForkContext) => Promise<void | boolean>,
): Promise<void> {
  const { state } = tab;

  const capabilities = getTabCapabilities(tab, plugin);
  if (!capabilities.supportsFork) {
    new Notice(t('chat.errors.forkUnsupported'));
    return;
  }

  const msgs = getForkHistory(tab, capabilities);
  if (!msgs) {
    new Notice(t('chat.fork.unavailableStreaming'));
    return;
  }
  if (state.isRewinding) {
    new Notice(t('chat.rewind.inProgress'));
    return;
  }

  if (state.isStreaming) {
    const latest = lastSettledCheckpoint(msgs);
    if (latest) await handleForkRequest(tab, plugin, msgs[latest.index].id, forkRequestCallback);
    else new Notice(t('chat.fork.unavailableStreaming'));
    return;
  }
  if (msgs.length === 0) {
    new Notice(t('chat.fork.commandNoMessages'));
    return;
  }

  const fullSession = capabilities.forkMode === 'full-session';
  const latest = msgs.at(-1)!;
  if (fullSession && (latest.role !== 'assistant' || latest.isInterrupt)) {
    new Notice(t('chat.fork.unavailableNotLatest'));
    return;
  }
  let lastAssistantUuid = fullSession ? latest.assistantMessageId ?? latest.id : undefined;
  for (let i = msgs.length - 1; i >= 0 && !lastAssistantUuid; i--) {
    if (msgs[i].role === 'assistant') lastAssistantUuid = msgs[i].assistantMessageId;
  }

  if (!lastAssistantUuid) {
    new Notice(t('chat.fork.commandNoAssistantUuid'));
    return;
  }

  const source = await resolveForkSource(tab, plugin, lastAssistantUuid);
  if (!source) return;

  await forkRequestCallback({
    messages: deepCloneMessages(msgs),
    sourceTabId: tab.id,
    sourceConversationId: tab.conversationId,
    providerId: source.providerId,
    sourceSessionId: source.sourceSessionId,
    sourceProviderState: source.sourceProviderState,
    sourceSelectedModel: source.sourceSelectedModel,
    resumeAt: lastAssistantUuid,
    sourceTitle: source.sourceTitle,
    forkAtUserMessage: msgs.filter(isCanonicalUserMessage).length + 1,
    currentNote: source.currentNote,
  });
}

interface TabControllerInitializer {
  (
    tab: TabData,
    plugin: FeatureHost,
    component: Component,
    forkRequestCallback?: (forkContext: ForkContext) => Promise<void | boolean>,
    openConversation?: (conversationId: string) => Promise<void>,
    getProviderCatalogConfig?: () => ProviderCatalogInfo,
  ): void;
  /** @deprecated Legacy 7-arg overload — 4th arg was previously an MCP manager. */
  (
    tab: TabData,
    plugin: FeatureHost,
    component: Component,
    _legacyArg: unknown,
    forkRequestCallback?: (forkContext: ForkContext) => Promise<void | boolean>,
    openConversation?: (conversationId: string) => Promise<void>,
    getProviderCatalogConfig?: () => ProviderCatalogInfo,
  ): void;
}

export const initializeTabRuntimeControllers: TabControllerInitializer = initializeTabRuntimeControllersImpl;

function initializeTabRuntimeControllersImpl(
  tab: TabData,
  plugin: FeatureHost,
  component: Component,
  arg4?: unknown,
  arg5?: unknown,
  arg6?: unknown,
  arg7?: unknown,
): void {
  // Support legacy 7-arg call sites (4th arg was previously an MCP manager)
  const isLegacy = arg4 !== undefined && typeof arg4 !== 'function';
  const forkRequestCallback = (isLegacy ? arg5 : arg4) as
    ((forkContext: ForkContext) => Promise<void | boolean>) | undefined;
  const openConversation = (isLegacy ? arg6 : arg5) as
    ((conversationId: string) => Promise<void>) | undefined;
  const getProviderCatalogConfig = (isLegacy ? arg7 : arg6) as
    (() => ProviderCatalogInfo) | undefined;
  if (tab.session.presentation) {
    tab.session.presentation.viewHost = component;
    tab.session.presentation.hooks = { openConversation, forkRequest: forkRequestCallback, getProviderCatalog: getProviderCatalogConfig };
  }
  const currentViewHost = () => tab.session.presentation?.viewHost;
  const currentCatalog = () => tab.session.presentation?.hooks?.getProviderCatalog?.() ?? null;

  const { dom, services } = tab;
  const ensureExecutionInitialized = async (): Promise<boolean> => {
    if (
      tab.lifecycleState === 'warm'
      && (tab.executionCoordinator?.state === 'idle'
        || tab.executionCoordinator?.state === 'active')
    ) {
      return true;
    }

    try {
      if (tab.conversationId === null && tab.draftModel) {
        tab.providerId = getEnabledProviderForModel(tab.draftModel, plugin.settings);
      }

      await initializeTabExecution(tab, plugin);
      if (isClosingLifecycleState(tab.lifecycleState)) {
        return false;
      }

      refreshTabProviderUI(tab);
      applyProviderUIGating(tab, plugin);
      return true;
    } catch (error) {
      new Notice(error instanceof Error ? error.message : 'Failed to initialize chat execution');
      return false;
    }
  };

  const replyNotes = new ReplyNoteController(plugin.app, plugin.replyNoteWriter);
  dom.eventCleanups.push(() => replyNotes.dispose());
  initializeTabPresentationControllers(tab, {
    plugin,
    component,
    getCapabilities: () => getTabCapabilities(tab, plugin),
    onRewind: (id, mode) => tab.controllers.conversationController!.rewind(id, mode),
    onForkRequest: forkRequestCallback
      ? (id) => handleForkRequest(tab, plugin, id, forkRequestCallback)
      : undefined,
    onCommitProvisional: () => commitProvisionalTab(tab),
    onSaveReply: markdown => replyNotes.open(markdown),
  });

  tab.controllers.streamController ??= createTabStreamController(
    tab,
    plugin,
    (work) => enqueueTabBackgroundWork(tab, work),
  );
  tab.controllers.streamController.setTabActive(
    !dom.contentEl.hasClass('claudian-hidden')
  );

  const renderWindow = dom.messagesEl.ownerDocument.defaultView;
  const IntersectionObserverConstructor = renderWindow?.IntersectionObserver;
  if (IntersectionObserverConstructor) {
    const renderVisibilityObserver = new IntersectionObserverConstructor((entries) => {
      const entry = entries.find(candidate => candidate.target === dom.messagesEl) ?? entries[0];
      tab.controllers.streamController?.setViewportVisible(entry?.isIntersecting ?? true);
    });
    renderVisibilityObserver.observe(dom.messagesEl);
    dom.eventCleanups.push(() => renderVisibilityObserver.disconnect());
  }

  // Wire subagent callback now that StreamController exists
  // DOM updates for async subagents are handled by SubagentManager directly;
  // this callback handles message persistence.
  services.subagentManager.setCallback(
    (subagent) => {
      tab.controllers.streamController?.onAsyncSubagentStateChange(subagent);
    }
  );
  services.subagentManager.setFileOpenCallback((fileReference) => {
    void openVaultFile(plugin.app, fileReference);
  });

  tab.controllers.conversationController ??= createTabConversationController(tab, plugin, {
    ensureExecutionInitialized,
    getProviderId: () => getTabProviderId(tab, plugin),
    getSelectedModel: () => getTabSelectedModel(tab, plugin),
    onConversationBindingChanged: async (conversation) => {
      tab.ui.promptSuggestion?.clear();
      const nextProviderId = getTabProviderId(tab, plugin, conversation);
      const providerChanged = tab.providerId !== nextProviderId;
      tab.providerId = nextProviderId;

      if (providerChanged) {
        syncTabProviderServices(tab, plugin);
      }

      tab.conversationId = conversation?.id ?? null;
      tab.draftModel = null;
      if (tab.lifecycleState !== 'provisional') {
        tab.lifecycleState = 'cold';
      }
      syncSlashCommandDropdownForProvider(tab, plugin, currentCatalog, conversation);

      await tab.executionCoordinator?.bindConversation(conversation
        ? createConversationExecutionBinding(conversation)
        : null);

      refreshTabProviderUI(tab);
      applyProviderUIGating(tab, plugin);
    },
    onNewConversation: () => {
      tab.ui.promptSuggestion?.clear();
      const previousProviderId = tab.providerId;
      const nextModel = resolveNewConversationModel(plugin.settings);
      void tab.executionCoordinator?.bindConversation(null);
      tab.lifecycleState = 'cold';
      tab.draftModel = nextModel?.model ?? null;
      tab.conversationId = null;
      tab.providerId = nextModel?.providerId ?? DEFAULT_CHAT_PROVIDER_ID;
      if (tab.providerId !== previousProviderId) {
        syncTabProviderServices(tab, plugin);
      }
      refreshTabProviderUI(tab);
      applyProviderUIGating(tab, plugin);
      syncSlashCommandDropdownForProvider(tab, plugin, currentCatalog);
    },
    onConversationActivated: () => {
      tab.ui.promptSuggestion?.clear();
      invalidateTabProviderCommands(tab, currentCatalog);
      tab.controllers.inputController?.onConversationActivated();
    },
    getWelcomeHomeOptions: () => currentViewHost()?.getWelcomeHomeOptions?.(),
  });

  dom.eventCleanups.push(tab.controllers.conversationController.attachPresentation());

  tab.ui.statusPanel?.setSubagentTranscriptHandler((detail) => {
    void tab.controllers.conversationController?.openSubagentTranscript(detail);
  });

  tab.controllers.inputController ??= createTabInputController(tab, plugin, {
    onFollowUpStateChanged: () => updateSendButton(tab),
    ensureExecutionInitialized,
    getProviderSettings: () => getTabSettingsSnapshot(tab, plugin),
    generateId: generateMessageId,
    getAuxiliaryModel: () => getTabSelectedModel(tab, plugin),
    openConversation: id => tab.session.presentation?.hooks?.openConversation?.(id) ?? Promise.resolve(),
    handleNewConversationCommand: () => currentViewHost()?.handleNewConversationCommand?.() ?? Promise.resolve(false),
    offerSessionHandoff: text => {
      const view = currentViewHost();
      if (!view?.offerSessionHandoff) return false;
      view.offerSessionHandoff(text, getTabSelectedModel(tab, plugin));
      return true;
    },
    handleNewSessionPlan: content => {
      if (!currentViewHost()) {
        tab.state.pendingNewSessionPlan = content;
        tab.state.markReviewRequired();
        return Promise.resolve(true);
      }
      return currentViewHost()?.handleNewSessionPlan?.(content) ?? Promise.resolve(false);
    },
    onForkAll: async () => {
      const fork = tab.session.presentation?.hooks?.forkRequest;
      if (fork) await handleForkAll(tab, plugin, fork);
    },
    openSideChat: question => openSideChat(tab, plugin, question),
    toggleFastMode: () => toggleTabServiceTier(tab, plugin),
    restorePrePlanPermissionModeIfNeeded: async () => {
      if (getTabPermissionMode(tab, plugin) === 'plan') {
        const restoreMode = tab.state.prePlanPermissionMode ?? 'normal';
        try {
          await updatePlanModeUI(tab, plugin, restoreMode);
        } finally {
          if (getTabPermissionMode(tab, plugin) !== 'plan') {
            tab.state.prePlanPermissionMode = null;
          }
        }
      }
    },
    onDiagnosticError: error => showPreHandoffDiagnostic(plugin, tab, error),
  });

  tab.controllers.inputController.attachInteractionPresentation();
  if (tab.session.retainedQuotes?.length) {
    tab.ui.quotedMessages = tab.session.retainedQuotes.map(quote => ({ ...quote }));
  }
  const updateQuotedMessageContext = (): void => {
    const quotes = tab.ui.quotedMessages;
    if (quotes.length === 0) {
      tab.ui.contextTray?.clearItems('message-quotes');
      return;
    }
    tab.ui.contextTray?.setItems('message-quotes', quotes.map(quote => {
      const preview = quote.text.trim().replace(/\s+/g, ' ');
      const source = quote.source;
      return {
        id: quote.id,
        kind: 'selection' as const,
        label: preview.length > 48 ? `${preview.slice(0, 47)}…` : preview,
        icon: 'quote',
        title: quote.text,
        ariaLabel: t('chat.quote.buttonLabel'),
        removeLabel: t('common.remove'),
        preview: {
          heading: `${t('chat.quote.buttonLabel')}:`,
          content: quote.text,
          sourceAction: source && tab.ui.navigationSidebar ? {
            label: t('chat.quote.jumpToSource'),
            onOpen: () => {
              const message = source.conversationId === tab.state.currentConversationId
                ? tab.renderer?.revealMessage(source.messageId) : null;
              if (message) tab.ui.navigationSidebar?.jumpToMessage(message);
              else new Notice(t('chat.quote.sourceUnavailable'));
            },
          } : undefined,
          deleteLabel: t('common.delete'),
          onDelete: () => {
            tab.ui.quotedMessages = tab.ui.quotedMessages.filter(item => item.id !== quote.id);
            updateQuotedMessageContext();
            updateSendButton(tab);
          },
        },
        onRemove: () => {
          tab.ui.quotedMessages = tab.ui.quotedMessages.filter(item => item.id !== quote.id);
          updateQuotedMessageContext();
          updateSendButton(tab);
        },
      };
    }));
  };

  tab.ui.quoteNoteSelection = text => {
    commitProvisionalTab(tab);
    tab.controllers.selectionController?.clear();
    tab.ui.quotedMessages.push({ id: `note-quote-${generateMessageId()}`, text });
    updateQuotedMessageContext();
    updateSendButton(tab);
  };

  const messageQuoteController = new MessageQuoteController({
    messagesEl: dom.messagesEl,
    label: t('chat.quote.buttonLabel'),
    saveSelection: { label: t('chat.saveNote.selectionLabel'), onSave: text => replyNotes.open(text) },
    onQuote: (text, sourceMessageId) => {
      commitProvisionalTab(tab);
      const quoteId = `message-quote-${generateMessageId()}`;
      const source = sourceMessageId ? { conversationId: tab.state.currentConversationId, messageId: sourceMessageId } : undefined;
      tab.ui.quotedMessages.push({ id: quoteId, text, source });
      updateQuotedMessageContext();
      updateSendButton(tab);
    },
  });
  dom.eventCleanups.push(() => messageQuoteController.dispose());
  if (tab.ui.quotedMessages.length) {
    updateQuotedMessageContext();
    updateSendButton(tab);
  }

  initializeTabNavigationController(tab, plugin);
}

/** @deprecated Use initializeTabRuntimeControllers. */
export const initializeTabControllers: TabControllerInitializer = initializeTabRuntimeControllersImpl;

/**
 * Wires up input event handlers for a tab.
 * Call this after controllers are initialized.
 * Stores cleanup functions in dom.eventCleanups for proper memory management.
 */
export function wireTabInputEvents(tab: TabData, plugin: FeatureHost): void {
  const { dom, ui, state, controllers } = tab;
  const inputHistoryController = new InputHistoryController({
    getMessages: () => state.messages,
    getConversationId: () => state.currentConversationId,
  });

  let wasBangBashActive = ui.bangBashModeManager?.isActive() ?? false;
  const syncBangBashSuppression = (): void => {
    const isActive = ui.bangBashModeManager?.isActive() ?? false;
    if (isActive === wasBangBashActive) return;
    wasBangBashActive = isActive;

    ui.slashCommandDropdown?.setEnabled(!isActive);
    if (isActive) {
      ui.fileContextManager?.hideMentionDropdown();
    }
  };

  const keydownHandler = (e: KeyboardEvent) => {
    if (ui.bangBashModeManager?.isActive()) {
      ui.bangBashModeManager.handleKeydown(e);
      syncBangBashSuppression();
      return;
    }

    if (ui.promptSuggestion?.handleKeydown(e)) {
      return;
    }

    if (getTabCapabilities(tab, plugin).supportsInstructionMode && ui.instructionModeManager?.handleTriggerKey(e)) {
      return;
    }

    if (ui.bangBashModeManager?.handleTriggerKey(e)) {
      syncBangBashSuppression();
      return;
    }

    if (getTabCapabilities(tab, plugin).supportsInstructionMode && ui.instructionModeManager?.handleKeydown(e)) {
      return;
    }

    if (sendTabInputMessageFromExplicitEnterShortcut(tab, plugin.settings, e)) {
      return;
    }

    if (e.key === 'Escape' && !e.isComposing && tab.controllers.conversationController?.hasBranchPreview) {
      e.preventDefault();
      tab.controllers.conversationController.cancelBranchPreview();
      return;
    }

    if (controllers.inputController?.handleResumeKeydown(e)) {
      return;
    }

    if (ui.slashCommandDropdown?.handleKeydown(e)) {
      return;
    }

    if (ui.fileContextManager?.handleMentionKeydown(e)) {
      return;
    }

    if (inputHistoryController.handleKeydown(e, dom.inputEl)) {
      return;
    }

    // Check !e.isComposing for IME support (Chinese, Japanese, Korean, etc.)
    if (e.key === 'Escape' && !e.isComposing && state.isStreaming) {
      e.preventDefault();
      controllers.inputController?.cancelStreaming({ withdrawUnansweredPrompt: true });
      return;
    }

    if (sendTabInputMessageFromEnterKey(tab, plugin.settings, e)) {
      return;
    }
  };
  const sendButtonHandler = (): void => {
    if (dom.sendButtonEl.disabled) return;
    void controllers.inputController?.sendMessage(state.isStreaming ? { deliveryMode: state.followUpMode } : undefined);
  };
  const stopButtonHandler = (): void => {
    controllers.inputController?.cancelStreaming({ withdrawUnansweredPrompt: true });
    updateSendButton(tab);
  };
  const modeHandler = (event: Event): void => {
    if (!state.isStreaming) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu();
    const supportsSteer = getLiveTabCapabilities(tab).supportsTurnSteer === true;
    for (const mode of ['queue', 'steer'] as const) {
      menu.addItem(item => item.setTitle(t(mode === 'queue' ? 'chat.followUp.queueMode' : 'chat.followUp.steerMode'))
        .setIcon(mode === 'queue' ? 'list-end' : 'corner-down-right')
        .setChecked(state.followUpMode === mode).setDisabled(mode === 'steer' && !supportsSteer)
        .onClick(() => { state.followUpMode = mode; updateSendButton(tab); }));
    }
    const rect = dom.sendButtonEl.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, dom.sendButtonEl.ownerDocument);
  };
  const modeKeyHandler = (event: KeyboardEvent): void => {
    if (!event.isComposing && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
      modeHandler(event);
    }
  };
  dom.stopButtonEl.addEventListener('click', stopButtonHandler);
  dom.sendButtonEl.addEventListener('contextmenu', modeHandler);
  dom.sendButtonEl.addEventListener('keydown', modeKeyHandler);
  dom.eventCleanups.push(() => {
    dom.stopButtonEl.removeEventListener('click', stopButtonHandler);
    dom.sendButtonEl.removeEventListener('contextmenu', modeHandler);
    dom.sendButtonEl.removeEventListener('keydown', modeKeyHandler);
  });
  dom.sendButtonEl.addEventListener('click', sendButtonHandler);
  dom.eventCleanups.push(() => dom.sendButtonEl.removeEventListener('click', sendButtonHandler));
  dom.inputEl.addEventListener('keydown', keydownHandler);
  dom.eventCleanups.push(() => dom.inputEl.removeEventListener('keydown', keydownHandler));

  const inputHandler = () => {
    inputHistoryController.handleInput();
    ui.promptSuggestion?.clear();
    commitProvisionalTab(tab);
    if (!ui.bangBashModeManager?.isActive()) {
      ui.fileContextManager?.handleInputChange();
    }
    ui.instructionModeManager?.handleInputChange();
    ui.bangBashModeManager?.handleInputChange();
    syncBangBashSuppression();
    updateSendButton(tab);
  };
  dom.inputEl.addEventListener('input', inputHandler);
  dom.eventCleanups.push(() => dom.inputEl.removeEventListener('input', inputHandler));
  updateSendButton(tab);

  // Scroll listener for auto-scroll control (tracks position always, not just during streaming)
  const SCROLL_THRESHOLD = 20; // pixels from bottom to consider "at bottom"
  let isPointerHeld = false;
  let lastScrollTop = dom.messagesEl.scrollTop;

  const isAutoScrollAllowed = (): boolean => plugin.settings.enableAutoScroll ?? true;

  const isScrollbarPress = (event: PointerEvent): boolean => {
    if (event.target !== dom.messagesEl) return false;
    const scrollbarWidth = dom.messagesEl.offsetWidth - dom.messagesEl.clientWidth;
    if (!Number.isFinite(scrollbarWidth)
      || scrollbarWidth <= 0
      || dom.messagesEl.scrollHeight <= dom.messagesEl.clientHeight) return false;
    const bounds = dom.messagesEl.getBoundingClientRect();
    const pointerX = event.clientX - bounds.left;
    const direction = dom.messagesEl.ownerDocument.defaultView
      ?.getComputedStyle?.(dom.messagesEl).direction;
    return direction === 'rtl'
      ? pointerX <= scrollbarWidth
      : pointerX >= bounds.width - scrollbarWidth;
  };

  const scrollHandler = () => {
    if (!isAutoScrollAllowed()) {
      state.autoScrollEnabled = false;
      state.navigationScrollIntent = null;
      return;
    }

    if (state.navigationScrollIntent !== null) return;

    const { scrollTop, scrollHeight, clientHeight } = dom.messagesEl;
    const isAtBottom = scrollHeight - scrollTop - clientHeight <= SCROLL_THRESHOLD;
    const movedDown = scrollTop > lastScrollTop;
    lastScrollTop = scrollTop;

    if (!isAtBottom) {
      // Layout changes also emit scroll events; only active pointer selection scrolls pause following.
      if (isPointerHeld) {
        state.autoScrollEnabled = false;
      }
    } else if (!state.autoScrollEnabled && movedDown && !isPointerHeld) {
      clearPromptScroll(dom.messagesEl);
      // Resume before the next stream update can move the bottom again.
      state.autoScrollEnabled = true;
    }
  };
  const userScrollIntentHandler = (event: Event): void => {
    // Keep independently scrolling regions separate, but honor input that
    // reaches the transcript when a nested region is already at its boundary.
    if (isNestedScrollEvent(event, dom.messagesEl)) return;
    if (event.type === 'pointerdown') {
      const pointerEvent = event as PointerEvent;
      // Scrollbar presses and middle-button autoscroll scroll without further input events.
      if (pointerEvent.button !== 1 && !isScrollbarPress(pointerEvent)) {
        // A held press can drag-select past the edge, which also scrolls the transcript.
        isPointerHeld = true;
        return;
      }
    }
    if (event.type === 'keydown') {
      const keyboardEvent = event as KeyboardEvent;
      const settings = plugin.settings.keyboardNavigation;
      const key = keyboardEvent.key.toLowerCase();
      const hasControlModifier = keyboardEvent.ctrlKey || keyboardEvent.metaKey;
      const isConfiguredScrollKey = !hasControlModifier
        && !keyboardEvent.altKey
        && !keyboardEvent.shiftKey && (
        key === settings.scrollUpKey.toLowerCase()
        || key === settings.scrollDownKey.toLowerCase()
      );
      const target = keyboardEvent.target as HTMLElement | null;
      const targetTag = target?.tagName;
      const isTextEntryTarget = targetTag === 'INPUT'
        || targetTag === 'SELECT'
        || targetTag === 'TEXTAREA'
        || target?.isContentEditable === true;
      const isActivatableTarget = targetTag === 'A'
        || targetTag === 'BUTTON'
        || targetTag === 'SUMMARY'
        || target?.getAttribute?.('role') === 'button';
      const isNativeBoundaryScrollKey = !keyboardEvent.altKey
        && !keyboardEvent.shiftKey
        && (key === 'end' || key === 'home')
        && !isTextEntryTarget;
      const isNativePageScrollKey = !hasControlModifier
        && !keyboardEvent.altKey
        && !keyboardEvent.shiftKey
        && (key === 'pagedown' || key === 'pageup')
        && !isTextEntryTarget;
      const isNativeArrowScrollKey = !keyboardEvent.altKey
        && !keyboardEvent.shiftKey
        && (key === 'arrowdown' || key === 'arrowup')
        && !isTextEntryTarget
        && !isActivatableTarget;
      const isNativeSpaceScrollKey = key === ' '
        && !hasControlModifier
        && !keyboardEvent.altKey
        && !isTextEntryTarget
        && !isActivatableTarget;
      if (
        !isConfiguredScrollKey
        && !isNativeBoundaryScrollKey
        && !isNativePageScrollKey
        && !isNativeArrowScrollKey
        && !isNativeSpaceScrollKey
      ) {
        return;
      }
    }
    state.navigationScrollIntent = null;
    lastScrollTop = dom.messagesEl.scrollTop;
    state.autoScrollEnabled = false;
  };
  const userScrollIntentEvents = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
  for (const eventName of userScrollIntentEvents) {
    dom.messagesEl.addEventListener(eventName, userScrollIntentHandler, { passive: true });
  }
  const pointerDocument = dom.messagesEl.ownerDocument;
  const pointerReleaseEvents = ['pointerup', 'pointercancel'] as const;
  const pointerReleaseHandler = (): void => {
    isPointerHeld = false;
  };
  for (const eventName of pointerReleaseEvents) {
    pointerDocument.addEventListener(eventName, pointerReleaseHandler, { capture: true, passive: true });
  }
  dom.messagesEl.addEventListener('scroll', scrollHandler, { passive: true });
  dom.eventCleanups.push(() => {
    dom.messagesEl.removeEventListener('scroll', scrollHandler);
    for (const eventName of userScrollIntentEvents) {
      dom.messagesEl.removeEventListener(eventName, userScrollIntentHandler);
    }
    for (const eventName of pointerReleaseEvents) {
      pointerDocument.removeEventListener(eventName, pointerReleaseHandler, { capture: true });
    }
  });
}

/**
 * Activates a tab (shows it and starts services).
 */
export function activateTab(tab: TabData): void {
  tab.dom.contentEl.removeClass('claudian-hidden');
  tab.controllers.streamController?.setTabActive(true);
  tab.controllers.selectionController?.start();
  tab.controllers.browserSelectionController?.start();
  tab.controllers.canvasSelectionController?.start();
  // Refresh navigation sidebar visibility (dimensions now available after display)
  tab.ui.navigationSidebar?.updateVisibility();
}

/**
 * Deactivates a tab (hides it and stops services).
 */
export function deactivateTab(tab: TabData): void {
  tab.ui.mcpServerSelector?.closeModal();
  tab.controllers.streamController?.setTabActive(false);
  tab.dom.contentEl.addClass('claudian-hidden');
  tab.controllers.selectionController?.stop();
  tab.controllers.browserSelectionController?.stop();
  tab.controllers.canvasSelectionController?.stop();
}

async function cancelAndAwaitActiveTurn(tab: TabData): Promise<boolean> {
  const activeTurn = tab.session.activeTurn;
  if (!activeTurn) return false;

  tab.state.cancelRequested = true;
  tab.state.bumpStreamGeneration();
  tab.executionCoordinator?.cancel();
  await activeTurn.catch(() => undefined);
  return true;
}

/**
 * Cleans up a tab and releases all resources.
 * Made async to ensure proper cleanup ordering.
 */
export async function destroyTab(tab: TabData): Promise<void> {
  tab.lifecycleState = 'closing';
  tab.session.pauseBackgroundWork();

  tab.state.dismissInteractions('session-disposed');
  tab.controllers.inputController?.dismissPendingApproval();
  tab.controllers.inputController?.detachInteractionPresentation?.();
  const cancelledActiveTurn = await cancelAndAwaitActiveTurn(tab);
  await tab.session.awaitBackgroundWork();

  tab.services.subagentManager.orphanAllActive();
  if (tab.state.currentConversationId) {
    try {
      await tab.controllers.conversationController?.save(cancelledActiveTurn);
    } catch {
      new Notice(t('chat.errors.saveBackground'));
    }
  }
  tab.services.subagentManager.clear();
  await cleanupTabExecution(tab);

  await detachTabPresentation(tab);
  tab.controllers.streamController?.dispose();
  tab.services.titleGenerationService?.cancel();
  tab.services.titleGenerationService = null;
  tab.services.instructionRefineService?.cancel();
  tab.services.instructionRefineService?.resetConversation();
  tab.services.instructionRefineService = null;
  tab.state.response.reset();
  tab.session.releaseRegistration?.();
}

/** Detaches UI only; execution, cursor, pending requests and persistence remain owned by the runtime. */
export async function detachTabPresentation(tab: TabData): Promise<void> {
  const runtime = tab.session;
  const presentation = runtime.presentation;
  if (!presentation) return;
  if (tab.presentationEpoch && presentation.epoch !== tab.presentationEpoch) return;
  const { dom, ui, controllers, renderer } = presentation;
  runtime.captureMetadataContext();
  runtime.retainedImages = [...(ui.imageContextManager?.getAttachedImages() ?? [])];
  runtime.retainedQuotes = ui.quotedMessages.map(quote => ({ ...quote }));
  if (ui.fileContextManager) runtime.retainedFileContext = {
    files: [...ui.fileContextManager.getAttachedFiles()],
    manualFiles: ui.fileContextManager.getManualFiles(),
    currentNoteSent: !ui.fileContextManager.shouldSendCurrentNote(),
    sessionStarted: ui.fileContextManager.isSessionStarted(),
  };
  runtime.controllers.inputController?.detachInteractionPresentation();
  runtime.controllers.inputController?.destroyResumeDropdown();
  runtime.controllers.conversationController?.detachPresentation();
  runtime.controllers.streamController?.detachPresentation();
  for (const turns of backgroundTurnBuffers.get(runtime)?.values() ?? []) {
    for (const turn of turns.values()) {
      turn.contentEl = null;
      turn.textEl = null;
      turn.thinkingState = null;
      turn.toolCallElements.clear();
    }
  }
  // Exact port/callback release happens synchronously before another pane can attach.
  for (const eventCleanup of dom.eventCleanups.splice(0)) eventCleanup();
  runtime.presentation = null;
  runtime.state.queueIndicatorEl = null;
  const cleanup = new TabRuntimeCleanup();
  cleanup.register('tab welcome view', () => unmountWelcomeElement(dom.welcomeEl));
  cleanup.register('tab conversation header', () => dom.conversationHeaderRoot.unmount());
  cleanup.register('tab DOM root', () => dom.contentEl.remove());


  cleanup.register('tab message renderer', () => renderer?.dispose());
  cleanup.register('tab navigation sidebar', () => {
    dom.setHeaderDirectoryHandler?.(null);
    ui.navigationSidebar?.destroy();
    ui.navigationSidebar = null;
  });
  cleanup.register('tab status panel', () => {
    ui.statusPanel?.destroy();
    ui.statusPanel = null;
  });
  cleanup.register('tab changed files panel', () => {
    ui.changedFilesPanel?.destroy();
    ui.changedFilesPanel = null;
  });
  cleanup.register('tab prompt suggestion', () => {
    ui.promptSuggestion?.destroy();
    ui.promptSuggestion = null;
  });


  cleanup.register('tab bang-bash mode', () => {
    ui.bangBashModeManager?.destroy();
    ui.bangBashModeManager = null;
  });
  cleanup.register('tab instruction mode', () => {
    ui.instructionModeManager?.destroy();
    ui.instructionModeManager = null;
  });
  cleanup.register('tab slash command dropdown', () => {
    ui.slashCommandDropdown?.destroy();
    ui.slashCommandDropdown = null;
  });
  cleanup.register('tab composer context tray', () => {
    ui.contextTray?.destroy();
    ui.contextTray = null;
  });
  cleanup.register('tab scope preview', () => {
    ui.scopePreview?.destroy();
    ui.scopePreview = null;
  });
  cleanup.register('tab image context manager', () => ui.imageContextManager?.destroy());
  cleanup.register('tab file context manager', () => ui.fileContextManager?.destroy());


  cleanup.register('tab navigation controller', () => controllers.navigationController?.dispose());
  cleanup.register('tab canvas selection controller', () => {
    controllers.canvasSelectionController?.stop();
    controllers.canvasSelectionController?.clear();
  });
  cleanup.register('tab browser selection controller', () => {
    controllers.browserSelectionController?.stop();
    controllers.browserSelectionController?.clear();
  });
  cleanup.register('tab selection controller', () => {
    controllers.selectionController?.stop();
    controllers.selectionController?.clear();
  });

  const failures = await cleanup.dispose();
  for (const failure of failures) {
    new Notice(t('chat.errors.tabCleanup', { resource: failure.resource }));
  }
}

/** Projects sealed blocks separately from the runtime-owned open cursors. */
export function getRuntimeMessageProjection(tab: TabData): ChatMessage[] {
  const openIds = new Set<string>();
  if (tab.state.response.messageId) openIds.add(tab.state.response.messageId);
  for (const turns of backgroundTurnBuffers.get(tab.session)?.values() ?? []) {
    for (const turn of turns.values()) openIds.add(turn.assistantMsg.id);
  }
  return tab.state.messages.map(message => openIds.has(message.id)
    ? { ...message, content: (message.contentBlocks ?? []).flatMap(block => block.type === 'text' ? [block.content] : []).join('') }
    : message);
}

export async function attachBackgroundTurnPresentations(tab: TabData): Promise<void> {
  const presentation = tab.session.presentation;
  if (!presentation) return;
  for (const turns of backgroundTurnBuffers.get(tab.session)?.values() ?? []) {
    for (const turn of turns.values()) {
      if (tab.session.presentation !== presentation) return;
      if (!turn.hasVisibleContent) continue;
      let contentEl = tab.renderer?.revealMessage(turn.assistantMsg.id)
        ?.querySelector<HTMLElement>('.claudian-message-content') ?? null;
      if (!contentEl) contentEl = tab.renderer?.addMessage({ ...turn.assistantMsg, content: '' }) ?? null;
      turn.contentEl = contentEl;
      await withBackgroundTurnRenderContext(tab, turn, async () => {
        await tab.controllers.streamController?.attachPresentation(contentEl);
      });
    }
  }
}

/**
 * Gets the display title for a tab.
 * Uses synchronous access since we only need the title, not messages.
 */
export function getTabTitle(tab: TabData, plugin: FeatureHost): string {
  if (tab.conversationId) {
    const conversation = plugin.getConversationSync(tab.conversationId);
    if (conversation?.title) {
      return conversation.title;
    }
  }
  return 'New Chat';
}

function canAcceptTabBackgroundWork(tab: TabData): boolean {
  return tab.lifecycleState !== 'closing'
    && !tab.state.isCreatingConversation
    && !tab.state.isSwitchingConversation;
}

function enqueueTabBackgroundWork(
  tab: TabData,
  work: () => Promise<void>,
): Promise<void> | null {
  if (!canAcceptTabBackgroundWork(tab)) return null;
  return tab.session.enqueueBackgroundWork(work);
}

function generateMessageId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Renders an auto-triggered turn (e.g., agent response to task-notification)
 * that arrives after the main handler has completed.
 */
function isVisibleAutoTurnChunk(chunk: StreamChunk, hiddenToolIds: Set<string>): boolean {
  switch (chunk.type) {
    case 'text':
      return chunk.content.trim().length > 0;
    case 'thinking':
    case 'citations':
    case 'notice':
    case 'error':
    case 'tool_output':
    case 'task_notification':
    case 'context_compacted':
    case 'subagent_tool_use':
    case 'subagent_tool_result':
      return true;
    case 'tool_use':
      return chunk.name !== TOOL_AGENT_OUTPUT;
    case 'tool_result':
      return !hiddenToolIds.has(chunk.id);
    default:
      return false;
  }
}

function hasVisibleAutoTurnMessageContent(msg: ChatMessage): boolean {
  if (msg.content.trim().length > 0) return true;
  if (msg.toolCalls && msg.toolCalls.length > 0) return true;
  return msg.contentBlocks?.some(block =>
    block.type !== 'text' || block.content.trim().length > 0
  ) ?? false;
}

function createBackgroundTurnRenderState(modelName?: string): BackgroundTurnRenderState {
  return {
    assistantMsg: {
      id: generateMessageId(),
      role: 'assistant',
      isAutomaticResponse: true,
      content: '',
      timestamp: Date.now(),
      modelName,
      toolCalls: [],
      contentBlocks: [],
    },
    responseStartTime: performance.now(),
    hasVisibleContent: false,
    hiddenToolIds: new Set(),
    contentEl: null,
    textEl: null,
    response: new ResponseModel(),
    thinkingState: null,
    toolCallElements: new Map(),
  };
}

async function withBackgroundTurnRenderContext<T>(
  tab: TabData,
  turn: BackgroundTurnRenderState,
  render: () => Promise<T>,
): Promise<T> {
  const presentation = tab.session.presentation;
  const foreground = {
    contentEl: tab.state.currentContentEl,
    textEl: tab.state.currentTextEl,
    response: tab.state.response,
    thinkingState: tab.state.currentThinkingState,
    toolCallElements: new Map(tab.state.toolCallElements),
    responseStartTime: tab.state.responseStartTime,
  };

  tab.state.currentContentEl = turn.contentEl;
  tab.state.currentTextEl = turn.textEl;
  tab.state.response = turn.response;
  tab.state.currentThinkingState = turn.thinkingState;
  tab.state.responseStartTime = turn.responseStartTime;
  tab.state.toolCallElements.clear();
  for (const [toolId, toolEl] of turn.toolCallElements) {
    tab.state.toolCallElements.set(toolId, toolEl);
  }

  try {
    return await render();
  } finally {
    const samePresentation = tab.session.presentation === presentation;
    turn.contentEl = samePresentation ? tab.state.currentContentEl : null;
    turn.textEl = samePresentation ? tab.state.currentTextEl : null;
    turn.response = tab.state.response;
    turn.thinkingState = samePresentation ? tab.state.currentThinkingState : null;
    turn.toolCallElements = samePresentation ? new Map(tab.state.toolCallElements) : new Map<string, HTMLElement>();
    turn.responseStartTime = tab.state.responseStartTime ?? turn.responseStartTime;

    tab.state.currentContentEl = samePresentation ? foreground.contentEl : null;
    tab.state.currentTextEl = samePresentation ? foreground.textEl : null;
    tab.state.response = foreground.response;
    tab.state.currentThinkingState = samePresentation ? foreground.thinkingState : null;
    tab.state.responseStartTime = foreground.responseStartTime;
    tab.state.toolCallElements.clear();
    for (const [toolId, toolEl] of samePresentation ? foreground.toolCallElements : []) {
      tab.state.toolCallElements.set(toolId, toolEl);
    }
  }
}

async function renderBackgroundTurnEvent(
  tab: TabData,
  turn: BackgroundTurnRenderState,
  event: ProviderBackgroundOutputEvent,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  const chunk = providerOutputEventToStreamChunk(event);
  if (!chunk) return;

  if (chunk.type === 'tool_use' && chunk.name === TOOL_AGENT_OUTPUT) {
    turn.hiddenToolIds.add(chunk.id);
  }
  const isVisible = isVisibleAutoTurnChunk(chunk, turn.hiddenToolIds);
  if (isVisible && !turn.hasVisibleContent) {
    turn.hasVisibleContent = true;
    tab.state.addMessage(turn.assistantMsg);
    const msgEl = tab.session.presentation?.dom.contentEl.isConnected ? tab.renderer?.addMessage?.(turn.assistantMsg) : null;
    const contentEl = msgEl?.querySelector<HTMLElement>('.claudian-message-content');
    if (contentEl) {
      turn.contentEl = contentEl;
    }
  }

  if (turn.hasVisibleContent && chunk.type === 'text') {
    turn.assistantMsg.content += chunk.content;
    const streamController = tab.controllers.streamController;
    await withBackgroundTurnRenderContext(tab, turn, async () => {
      if (streamController?.appendBackgroundText) {
        streamController.appendBackgroundText(chunk.content, turn.assistantMsg);
      } else {
        await streamController?.handleStreamChunk(chunk, turn.assistantMsg);
      }
    });
    return;
  }

  if (turn.hasVisibleContent || chunk.type === 'usage') {
    await withBackgroundTurnRenderContext(tab, turn, async () => {
      await tab.controllers.streamController?.handleStreamChunk(chunk, turn.assistantMsg);
    });
  }
}

async function finalizeBackgroundTurn(
  tab: TabData,
  turn: BackgroundTurnRenderState,
  isCurrent: () => boolean,
  plugin: FeatureHost,
): Promise<boolean> {
  if (!isCurrent() || !turn.hasVisibleContent) return false;
  const { assistantMsg } = turn;
  try {
    await withBackgroundTurnRenderContext(tab, turn, async () => {
      if (!hasVisibleAutoTurnMessageContent(assistantMsg)) {
        const placeholder = '(background task completed)';
        assistantMsg.content = placeholder;
        await tab.controllers.streamController?.appendText(placeholder);
      }
      if (!isCurrent()) return;
      await tab.controllers.streamController?.finalizeCurrentThinkingBlock(assistantMsg);
      if (!isCurrent()) return;
      await tab.controllers.streamController?.finalizeCurrentTextBlock(assistantMsg);
      tab.state.response.reset();
    });
    if (!isCurrent()) return false;
    assistantMsg.durationSeconds = Math.max(
      0,
      Math.floor((performance.now() - turn.responseStartTime) / 1_000),
    );
    tab.renderer?.finalizeCompletedWork?.(assistantMsg);
    return true;
  } finally {
    tab.controllers.streamController?.hideThinkingIndicator();
    tab.services.subagentManager.resetStreamingState?.(new Set(assistantMsg.toolCalls?.map(tool => tool.id)));
    const messagesEl = tab.session.presentation?.dom.messagesEl;
    if (isCurrent() && messagesEl && tab.state.autoScrollEnabled && (plugin.settings.enableAutoScroll ?? true)) {
      followTranscript(messagesEl);
    }
  }
}

export async function updatePlanModeUI(
  tab: TabData,
  plugin: FeatureHost,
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
        throw error;
      }
    }
  } finally {
    tab.ui.permissionToggle?.updateDisplay();
  }
}
