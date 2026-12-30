import type { Component } from 'obsidian';
import { Notice } from 'obsidian';

import { encodeProviderModelSelectionId } from '@/core/providers/modelSelection';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { confirm } from '@/shared/modals/ConfirmModal';

import {
  getProviderSettingsSnapshotWithModel,
  normalizeProviderModelSelection,
  resolveNewConversationModel,
} from '../../../core/providers/conversationModel';
import { getEnabledProviderForModel, getProviderForModel } from '../../../core/providers/modelRouting';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import type { ProviderChatUIConfig, ProviderId } from '../../../core/providers/types';
import {
  DEFAULT_CHAT_PROVIDER_ID,
} from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { SlashCommandDropdown } from '../../../shared/components/SlashCommandDropdown';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '../../../utils/animationFrame';
import { getEnhancedPath } from '../../../utils/env';
import { openVaultFile } from '../../../utils/obsidianCompat';
import { getVaultPath, normalizePathForVault } from '../../../utils/path';
import {
  MessageQuoteController,
} from '../controllers/MessageQuoteController';
import { ReplyNoteController } from '../controllers/ReplyNoteController';
import { SIDE_CHAT_COMMANDS } from '../controllers/sideChatCommand';
import { clearPromptScroll } from '../rendering/promptScroll';
import { BangBashService } from '../services/BangBashService';
import { notifyUnfocusedTurnEvent } from '../services/TurnNotificationService';
import { BangBashModeManager as BangBashModeManagerClass } from '../ui/BangBashModeManager';
import { ChangedFilesPanel } from '../ui/ChangedFilesPanel';
import { type ChangedFileUndo,collectChangedFiles } from '../ui/changedFilesSummary';
import { ComposerContextTray } from '../ui/ComposerContextTray';
import { ComposerQuotesPanel } from '../ui/ComposerQuotesPanel';
import { FileContextManager } from '../ui/FileContext';
import { ImageContextManager } from '../ui/ImageContext';
import { createInputToolbar } from '../ui/InputToolbar';
import { InstructionModeManager as InstructionModeManagerClass } from '../ui/InstructionModeManager';
import { NavigationSidebar } from '../ui/NavigationSidebar';
import { PromptSuggestionController } from '../ui/PromptSuggestionController';
import { QuoteSourceMarkers } from '../ui/QuoteSourceMarkers';
import { StatusPanel } from '../ui/StatusPanel';
import { installTextareaSizing } from '../ui/textareaSizing';
import { collectWorkingContextFiles } from '../ui/workingContextSummary';
import { getTabProviderId } from './providerResolution';
import { enqueueTabBackgroundWork, generateMessageId } from './TabBackgroundTurns';
import { initializeTabPresentationControllers } from './TabControllerFactory';
import { createTabConversationController } from './TabConversationControllerFactory';
import {
  createConversationExecutionBinding,
  createTabExecutionCoordinator,
  initializeTabExecution,
  showPreHandoffDiagnostic,
} from './TabExecution';
import {
  type ForkContext,
  getSideChatCheckpoint,
  handleForkAll,
  handleForkRequest,
  openSideChat,
} from './TabForkActions';
import { createTabInputController } from './TabInputControllerFactory';
import { TabModelSelectionCoordinator } from './TabModelSelectionCoordinator';
import { initializeTabNavigationController } from './TabNavigationControllerFactory';
import { detachTabPresentation } from './TabPresentation';
import {
  applyProviderUIGating,
  cleanupTabExecution,
  commitProvisionalTab,
  ensureTitleGenerationService,
  getProviderMcpManager,
  invalidateTabProviderCommands,
  isClosingLifecycleState,
  refreshTabProviderUI,
  restorePrePlanMode,
  syncSlashCommandDropdownForProvider,
  syncTabProviderServices,
  toggleTabServiceTier,
  updatePlanModeUI,
  updateSendButton,
  updateTabProviderSettings,
  updateTabServiceTier,
} from './TabProviderControls';
import {
  getBlankTabModelOptions,
  getTabCapabilities,
  getTabChatUIConfig,
  getTabHiddenCommands,
  getTabPermissionMode,
  getTabSelectedModel,
  getTabSettingsSnapshot,
  type TabProviderSettings,
} from './TabProviderSettings';
import { createTabRuntime } from './TabRuntimeFactory';
import { createTabStreamController } from './TabStreamControllerFactory';
import type { ProviderCatalogInfo, ProviderCatalogResolver, TabCreateOptions, TabData, TabManagerViewHost } from './types';
export { getTabProviderId } from './providerResolution';
export { attachBackgroundTurnPresentations,getRuntimeMessageProjection } from './TabBackgroundTurns';
export { initializeTabExecution } from './TabExecution';
export { type ForkContext } from './TabForkActions';
export { sendTabInputMessageFromExplicitEnterShortcut, wireTabInputEvents } from './TabInputEvents';
export { activateTab, deactivateTab, detachTabPresentation } from './TabPresentation';
export {
  commitProvisionalTab,
  onProviderAvailabilityChanged,
  refreshTabProviderUI,
  refreshTabWorkspaceServices,
  updatePlanModeUI,
  updateSendButton,
} from './TabProviderControls';
export { getBlankTabModelOptions } from './TabProviderSettings';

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

function syncDiffNoteLineMarkers(tab: TabData): void {
  const messagesEl = tab.dom?.messagesEl as Element | undefined;
  if (!messagesEl || typeof (messagesEl as { querySelectorAll?: unknown }).querySelectorAll !== 'function') return;
  const notes = tab.state.diffNotes;
  const containers = messagesEl.querySelectorAll<HTMLElement>('[data-diff-file]');
  for (const container of containers) {
    const filePath = container.dataset.diffFile;
    const matching = filePath ? notes.filter(note => note.filePath === filePath) : [];
    for (const lineEl of (container as Element).querySelectorAll<HTMLElement>('[data-diff-line]')) {
      const lineNum = Number.parseInt(lineEl.dataset.diffLine ?? '', 10);
      const hasNote = Number.isFinite(lineNum) && matching.some(note => (
        lineNum >= (note.startLine ?? note.line) && lineNum <= note.line
      ));
      lineEl.classList.toggle('claudian-diff-line--has-note', hasNote);
    }
  }
}

function updateDiffNoteContext(tab: TabData): void {
  const notes = tab.state.diffNotes;
  tab.ui.contextTray?.clearItems('diff-notes');
  tab.ui.quotesPanel?.setDiffNotes(notes);
  syncDiffNoteLineMarkers(tab);
  updateSendButton(tab);
}

function parseNoteSelectionQuote(raw: string): { text: string; noteSource?: { path: string; line?: number } } {
  const firstNewline = raw.indexOf('\n');
  if (firstNewline <= 0) return { text: raw };
  const header = raw.slice(0, firstNewline).trim();
  const body = raw.slice(firstNewline + 1);
  if (!body.trim()) return { text: raw };
  const lineMatch = header.match(/^(.*?)\s*·\s*L(\d+)(?:[–-]\d+)?$/);
  if (lineMatch && lineMatch[1].trim()) {
    return {
      text: body,
      noteSource: { path: lineMatch[1].trim(), line: Number.parseInt(lineMatch[2], 10) },
    };
  }
  if (/\.md$/i.test(header)) {
    return { text: body, noteSource: { path: header } };
  }
  return { text: raw };
}

function initializeContextManagers(
  tab: TabData,
  plugin: ChatFeatureHost,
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
      onUserChipsChanged: () => {
        onUserModified?.();
        tab.session.composer.setAttachedFiles(tab.ui.fileContextManager?.getManualFiles() ?? []);
      },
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
  plugin: ChatFeatureHost,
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
function initializeInstructionAndTodo(tab: TabData, plugin: ChatFeatureHost): void {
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

  tab.ui.statusPanel = new StatusPanel({
    onExpandedChange: (expanded) => {
      if (expanded) tab.ui.changedFilesPanel?.collapse();
    },
  });
  tab.ui.statusPanel.mount(dom.statusPanelContainerEl);

  const vault = plugin.fileEditVault;
  const undo: ChangedFileUndo = {
    resolve: path => vault.resolve(path),
    lookup: (path, tool) => tab.session.fileEditUndo.lookup(path, tool),
    reverted: (tool, path) => tab.session.fileEditUndo.reverted(tool, path),
    restore: async receipt => {
      const session = tab.session;
      const presentation = session.presentation;
      const valid = () => tab.session === session && session.presentation === presentation
        && presentation?.isActive?.() === true && session.lifecycleState !== 'closing'
        && !session.hasWork
        && collectChangedFiles(session.state.messages, undo).files.some(file => file.undo === receipt);
      try {
        if (!valid()) throw new Error('Inactive file edit');
        if (!await confirm(plugin.app, t('chat.fileUndo.confirm', { path: receipt.path, count: receipt.count }),
          t('chat.fileUndo.action'), 'destructive')) return false;
        await session.fileEditUndo.restore(vault, receipt, valid);
        new Notice(t('chat.fileUndo.success', { path: receipt.path }));
        return true;
      } catch {
        new Notice(t('chat.fileUndo.conflict'));
        return false;
      }
    },
    restoreAll: async receipts => {
      const session = tab.session;
      const presentation = session.presentation;
      const isSessionActive = () => tab.session === session && session.presentation === presentation
        && presentation?.isActive?.() === true && session.lifecycleState !== 'closing'
        && !session.hasWork;
      if (!isSessionActive() || receipts.length === 0) {
        new Notice(t('chat.fileUndo.conflict'));
        return [];
      }
      const activeReceipts = new Set(
        collectChangedFiles(session.state.messages, undo).files
          .flatMap(file => (file.undo ? [file.undo] : [])),
      );
      const batch = receipts.filter(receipt => activeReceipts.has(receipt));
      if (batch.length === 0) {
        new Notice(t('chat.fileUndo.conflict'));
        return [];
      }
      if (!await confirm(
        plugin.app,
        t('chat.fileUndo.confirmAll', { count: batch.length }),
        t('chat.fileUndo.actionAll'),
        'destructive',
      )) {
        return [];
      }
      const restored = [];
      for (const receipt of batch) {
        const valid = () => isSessionActive()
          && collectChangedFiles(session.state.messages, undo).files.some(file => file.undo === receipt);
        try {
          if (!valid()) continue;
          await session.fileEditUndo.restore(vault, receipt, valid);
          restored.push(receipt);
        } catch {
          // Continue attempting remaining files and summarize partial results.
        }
      }
      if (restored.length === batch.length) {
        new Notice(t('chat.fileUndo.successAll', { count: restored.length }));
      } else if (restored.length > 0) {
        new Notice(t('chat.fileUndo.partialAll', { restored: restored.length, total: batch.length }));
      } else {
        new Notice(t('chat.fileUndo.conflict'));
      }
      return restored;
    },
  };
  tab.ui.changedFilesPanel = new ChangedFilesPanel({
    undo: vault ? undo : undefined,
    onOpenFile: (path) => {
      void openVaultFile(plugin.app, { path });
    },
    onJumpToMessage: (messageId) => {
      const message = tab.renderer?.revealMessage(messageId);
      if (message) tab.ui.navigationSidebar?.jumpToMessage(message);
    },
    onAddDiffNote: (note) => {
      tab.state.addDiffNote(note);
    },
    onExpandedChange: (expanded) => {
      if (expanded) tab.ui.statusPanel?.collapse();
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
  plugin: ChatFeatureHost,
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
      explicit: tab.session.explicitDraftModel,
    }),
    applyModel: (model) => {
      tab.session.explicitDraftModel = true;
      tab.draftModel = model;
    },
    applyProviderTarget: ({ providerId, model }) => {
      tab.session.explicitDraftModel = true;
      tab.draftModel = model;
      tab.providerId = providerId;
      syncTabProviderServices(tab, plugin);
      tab.ui.slashCommandDropdown?.clearProviderCatalog?.();
      tab.controllers.conversationController?.initializeWelcome();
    },
    restoreDraft: ({ providerId, model, explicit }) => {
      tab.session.explicitDraftModel = !!explicit;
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
    isProviderBound: () => tab.conversationId !== null,
    getQuotaSources: () => ProviderRegistry.getEnabledProviderIds(plugin.settings)
      .filter(id => ProviderRegistry.getCapabilities(id).supportsAccountQuota)
      .map(id => ({
        label: ProviderRegistry.getProviderDisplayName(id),
        read: async refresh => {
          if (!ProviderRegistry.isEnabled(id, plugin.settings)) throw Error();
          const services = await ProviderWorkspaceRegistry.ensureInitialized(plugin.providerHost, id, 'account-quota');
          if (!services.accountQuota) throw Error();
          return services.accountQuota.read(refresh);
        },
      })),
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
        const resolved = getEnabledProviderForModel(model, plugin.settings);
        const newProvider = selectedProviderId ?? resolved;
        if (selectedProviderId && !resolved) {
          model = encodeProviderModelSelectionId(selectedProviderId, model);
        }
        if (!newProvider) {
          new Notice(t('chat.modelPicker.chooseModelTitle'));
          tab.ui.modelSelector?.updateDisplay();
          return;
        }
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
      const modelProvider = selectedProviderId ?? getProviderForModel(model, plugin.settings);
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
        const hasReasoning = uiConfig.getReasoningOptions(normalizedModel, providerSettings).length > 0;
        const nextReasoning = hasReasoning
          ? (tab.session.reasoningSelections.get(`${boundProvider}:${normalizedModel}`)
            ?? (uiConfig.isAdaptiveReasoningModel(normalizedModel, providerSettings)
              ? providerSettings.effortLevel
              : providerSettings.thinkingBudget))
          : undefined;
        await plugin.updateConversation(tab.conversationId, {
          selectedModel: normalizedModel,
          selectedReasoning: nextReasoning,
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
      if (tab.conversationId) {
        await plugin.updateConversation(tab.conversationId, { selectedReasoning: budget });
      }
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
      if (tab.conversationId) {
        await plugin.updateConversation(tab.conversationId, { selectedReasoning: effort });
      }
      onUserModified?.();
    },
    onServiceTierChange: async (serviceTier: string) => {
      await updateTabServiceTier(tab, plugin, serviceTier);
      onUserModified?.();
    },
    onPermissionModeChange: async (mode: string) => {
      const providerId = getTabProviderId(tab, plugin);
      await updateTabProviderSettings(tab, plugin, (settings) => {
        const uiConfig = getTabChatUIConfig(tab, plugin);
        if (uiConfig.applyPermissionMode) {
          uiConfig.applyPermissionMode(mode, settings);
        } else {
          settings.permissionMode = mode;
        }
      });
      const resolvedMode = tab.session.permissionSelections.get(providerId) ?? mode;
      if (tab.conversationId) {
        await plugin.updateConversation(tab.conversationId, { selectedPermissionMode: resolvedMode });
      }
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
  plugin: ChatFeatureHost,
  options: InitializeTabUIOptions = {}
): void {
  const { dom, state } = tab;
  const onUserModified = (): void => commitProvisionalTab(tab);
  tab.providerCatalogResolver = options.getProviderCatalogConfig ?? null;

  tab.ui.contextTray = new ComposerContextTray(dom.contextRowEl, {
    noteHost: dom.linkedNoteEl,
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
  const compactContext = () => {
    void tab.controllers.inputController?.sendMessage({ content: '/compact' });
  };
  const syncContextCompactAction = () => {
    const canCompact = Boolean(getTabCapabilities(tab, plugin).supportsCompactCommand);
    tab.ui.contextUsageMeter?.setCompactAction(
      canCompact ? compactContext : undefined,
      state.isStreaming,
    );
  };
  let pendingArtifactsFrame: ScheduledAnimationFrame | null = null;
  const runSyncConversationArtifacts = () => {
    const messages = state.messages;
    tab.ui.changedFilesPanel?.update(messages, state.currentConversationId);
    tab.ui.contextUsageMeter?.setWorkingContext(
      collectWorkingContextFiles(messages),
      { onOpenFile: openVaultPath },
    );
    syncContextCompactAction();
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

  let wasStreaming = state.isStreaming;
  let wasRequiringAction = state.requiresAction;
  let activeTurnStartedAt: number | null = state.isStreaming ? (state.responseStartTime ?? performance.now()) : null;
  const syncNavLiveStatus = () => {
    tab.ui.navigationSidebar?.setLiveStatus({
      working: state.isStreaming,
      requiresAction: state.requiresAction,
      startedAt: state.isStreaming ? activeTurnStartedAt : null,
    });
  };
  dom.eventCleanups.push(tab.session.bindPresentationCallbacks('widgets', {
    onMessagesChanged: scheduleSyncConversationArtifacts,
    onStreamingStateChanged: () => {
      scheduleSyncConversationArtifacts();
      if (state.isStreaming && !wasStreaming) {
        activeTurnStartedAt = performance.now();
      } else if (!state.isStreaming && wasStreaming) {
        const durationMs = activeTurnStartedAt !== null ? Math.max(0, performance.now() - activeTurnStartedAt) : undefined;
        activeTurnStartedAt = null;
        notifyUnfocusedTurnEvent({
          enabled: plugin.settings.enableUnfocusedNotifications === true,
          kind: 'completed',
          conversationTitle: getTabTitle(tab, plugin),
          durationMs,
          ownerDocument: dom.messagesEl.ownerDocument,
        });
      }
      wasStreaming = state.isStreaming;
      syncNavLiveStatus();
    },
    onAttentionChanged: () => {
      syncNavLiveStatus();
      if (state.requiresAction && !wasRequiringAction) {
        notifyUnfocusedTurnEvent({
          enabled: plugin.settings.enableUnfocusedNotifications === true,
          kind: 'attention',
          conversationTitle: getTabTitle(tab, plugin),
          ownerDocument: dom.messagesEl.ownerDocument,
        });
      }
      wasRequiringAction = state.requiresAction;
    },
    onUsageChanged: (usage) => {
      tab.ui.contextUsageMeter?.update(usage);
    },
    onTodosChanged: (todos) => tab.ui.statusPanel?.updateTodos(todos),
    onAutoScrollChanged: () => tab.ui.navigationSidebar?.updateVisibility(),
  }));
  syncNavLiveStatus();
  tab.ui.contextUsageMeter?.update(state.usage);
  runSyncConversationArtifacts();

  // ResizeObserver to detect overflow changes (e.g., content growth)
  const resizeObserver = new ResizeObserver(() => {
    tab.ui.navigationSidebar?.updateVisibility();
  });
  resizeObserver.observe(dom.messagesEl);
  dom.eventCleanups.push(() => resizeObserver.disconnect());
}

interface TabControllerInitializer {
  (
    tab: TabData,
    plugin: ChatFeatureHost,
    component: Component,
    forkRequestCallback?: (forkContext: ForkContext) => Promise<void | boolean>,
    openConversation?: (conversationId: string) => Promise<void>,
    getProviderCatalogConfig?: () => ProviderCatalogInfo,
  ): void;
  /** @deprecated Legacy 7-arg overload — 4th arg was previously an MCP manager. */
  (
    tab: TabData,
    plugin: ChatFeatureHost,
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
  plugin: ChatFeatureHost,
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
      if (tab.conversationId === null && tab.draftModel && tab.session.explicitDraftModel) {
        const provider = getEnabledProviderForModel(tab.draftModel, plugin.settings);
        if (!provider || (tab.session.explicitDraftModel && provider !== tab.providerId)) {
          new Notice(t('chat.modelPicker.chooseModelTitle'));
          return false;
        }
        tab.providerId = provider;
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
  const viewHost = component as Partial<TabManagerViewHost>;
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
    handoffActions: viewHost.openAgentHandoff
      ? {
        onHandoff: () => viewHost.openAgentHandoff?.(),
        canHandoff: () => ProviderRegistry.getEnabledProviderIds(plugin.settings)
          .some(id => id !== getTabProviderId(tab, plugin)),
      }
      : undefined,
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
      tab.session.explicitDraftModel = false;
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
      tab.session.explicitDraftModel = false;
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
  } else if (tab.session.composer.snapshot.quotedMessages?.length) {
    tab.ui.quotedMessages = tab.session.composer.snapshot.quotedMessages.map(quote => ({
      ...quote,
      ...(quote.source ? { source: { ...quote.source } } : {}),
    }));
  }
  const quoteRanges = new Map<string, Range>();
  let messageQuoteController: MessageQuoteController | null = null;
  const quoteMarkers = new QuoteSourceMarkers(dom.messagesEl, (quoteId, pinEl) => {
    const current = tab.ui.quotedMessages.find(item => item.id === quoteId);
    messageQuoteController?.openCommentCard(quoteId, pinEl, current?.comment ?? '');
  });
  const syncQuoteHighlights = (): void => {
    const activeIds = new Set(tab.ui.quotedMessages.map(item => item.id));
    for (const id of quoteRanges.keys()) {
      if (!activeIds.has(id)) quoteRanges.delete(id);
    }
    const entries = tab.ui.quotedMessages.flatMap((quote, idx) => {
      const range = quoteRanges.get(quote.id);
      return range ? [{ id: quote.id, index: idx + 1, range }] : [];
    });
    quoteMarkers.update(entries);
  };
  dom.eventCleanups.push(() => {
    quoteMarkers.dispose();
    quoteRanges.clear();
  });

  const updateQuotedMessageContext = (syncDraft = true): void => {
    const quotes = tab.ui.quotedMessages;
    if (syncDraft) {
      tab.session.composer.setQuotedMessages(quotes);
    }
    tab.ui.quotesPanel?.setQuotes(quotes);
    syncQuoteHighlights();
  };

  const updateQuoteComment = (id: string, comment: string | undefined): void => {
    tab.ui.quotedMessages = tab.ui.quotedMessages.map(item => (
      item.id === id
        ? (comment ? { ...item, comment } : { id: item.id, text: item.text, ...(item.source ? { source: item.source } : {}) })
        : item
    ));
    updateQuotedMessageContext();
    updateSendButton(tab);
  };

  const removeQuote = (id: string): void => {
    tab.ui.quotedMessages = tab.ui.quotedMessages.filter(item => item.id !== id);
    updateQuotedMessageContext();
    updateSendButton(tab);
  };

  tab.ui.quotesPanel = new ComposerQuotesPanel(
    dom.inputWrapper,
    dom.inputWrapper.querySelector<HTMLElement>('.claudian-input-editor'),
    dom.inputEl,
    {
      onUpdateComment: updateQuoteComment,
      onRemove: removeQuote,
      onJumpToSource: (quote) => {
        if (quote.noteSource) {
          void openVaultFile(plugin.app, {
            path: quote.noteSource.path,
            ...(quote.noteSource.line ? { lineStart: quote.noteSource.line } : {}),
          });
          return;
        }
        const source = quote.source;
        if (!source || !tab.ui.navigationSidebar) return;
        const message = source.conversationId === tab.state.currentConversationId
          ? tab.renderer?.revealMessage(source.messageId) : null;
        if (message) tab.ui.navigationSidebar.jumpToMessage(message);
        else new Notice(t('chat.quote.sourceUnavailable'));
      },
      onUpdateDiffNote: (note, body) => {
        tab.state.addDiffNote({ ...note, body });
      },
      onRemoveDiffNote: (id) => {
        tab.state.removeDiffNote(id);
      },
      onJumpToDiffNote: (note) => {
        const vaultPath = getVaultPath(plugin.app);
        const targetPath = vaultPath ? normalizePathForVault(note.filePath, vaultPath) : note.filePath;
        void openVaultFile(plugin.app, {
          path: targetPath || note.filePath,
          lineStart: note.startLine ?? note.line,
        });
      },
    },
  );
  if (tab.state.diffNotes.length > 0) {
    tab.ui.quotesPanel.setDiffNotes(tab.state.diffNotes);
    syncDiffNoteLineMarkers(tab);
  }

  tab.ui.quoteNoteSelection = rawText => {
    commitProvisionalTab(tab);
    tab.controllers.selectionController?.clear();
    const { text, noteSource } = parseNoteSelectionQuote(rawText);
    tab.ui.quotedMessages.push({
      id: `note-quote-${generateMessageId()}`,
      text,
      ...(noteSource ? { noteSource } : {}),
    });
    updateQuotedMessageContext();
    updateSendButton(tab);
  };

  messageQuoteController = new MessageQuoteController({
    messagesEl: dom.messagesEl,
    label: t('chat.quote.buttonLabel'),
    comment: {
      placeholder: t('chat.quote.commentPlaceholder'),
      saveLabel: t('common.save'),
      cancelLabel: t('common.cancel'),
      deleteLabel: t('common.delete'),
      onUpdate: (quoteId, comment) => {
        updateQuoteComment(quoteId, comment);
        dom.inputEl.focus();
      },
      onDelete: (quoteId) => {
        removeQuote(quoteId);
        dom.inputEl.focus();
      },
    },
    saveSelection: { label: t('chat.saveNote.selectionLabel'), onSave: text => replyNotes.open(text) },
    onQuote: (text, sourceMessageId, comment, range) => {
      commitProvisionalTab(tab);
      const quoteId = `message-quote-${generateMessageId()}`;
      const source = sourceMessageId ? { conversationId: tab.state.currentConversationId, messageId: sourceMessageId } : undefined;
      if (range) quoteRanges.set(quoteId, range);
      tab.ui.quotedMessages.push({
        id: quoteId,
        text,
        ...(comment ? { comment } : {}),
        ...(source ? { source } : {}),
      });
      updateQuotedMessageContext();
      updateSendButton(tab);
      return quoteId;
    },
  });
  dom.eventCleanups.push(() => messageQuoteController?.dispose());
  const restoreDraftContext = (): void => {
    const snapshot = tab.session.composer.snapshot;
    if (tab.ui.quotedMessages.length === 0 && snapshot.quotedMessages?.length) {
      tab.ui.quotedMessages = snapshot.quotedMessages.map(quote => ({
        ...quote,
        ...(quote.source ? { source: { ...quote.source } } : {}),
      }));
      updateQuotedMessageContext(false);
      updateSendButton(tab);
    }
    if (snapshot.attachedFiles?.length && tab.ui.fileContextManager) {
      const existing = new Set(tab.ui.fileContextManager.getManualFiles());
      const missing = snapshot.attachedFiles.filter(path => !existing.has(path));
      if (missing.length > 0) {
        tab.ui.fileContextManager.restoreAttachedVaultFiles(missing);
      }
    }
  };
  restoreDraftContext();
  let lastSyncedQuotes = tab.session.composer.snapshot.quotedMessages;
  let lastSyncedFiles = tab.session.composer.snapshot.attachedFiles;
  let syncingDraftContext = false;
  dom.eventCleanups.push(tab.session.composer.subscribe(() => {
    if (syncingDraftContext) return;
    const snapshot = tab.session.composer.snapshot;
    if (snapshot.quotedMessages === lastSyncedQuotes && snapshot.attachedFiles === lastSyncedFiles) {
      return;
    }
    lastSyncedQuotes = snapshot.quotedMessages;
    lastSyncedFiles = snapshot.attachedFiles;
    syncingDraftContext = true;
    try {
      restoreDraftContext();
      syncQuoteHighlights();
    } finally {
      syncingDraftContext = false;
    }
  }));
  if (tab.ui.quotedMessages.length) {
    updateQuotedMessageContext(false);
    updateSendButton(tab);
  }

  initializeTabNavigationController(tab, plugin);
}

/** @deprecated Use initializeTabRuntimeControllers. */
export const initializeTabControllers: TabControllerInitializer = initializeTabRuntimeControllersImpl;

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

/**
 * Gets the display title for a tab.
 * Uses synchronous access since we only need the title, not messages.
 */
export function getTabTitle(tab: TabData, plugin: ChatFeatureHost): string {
  if (tab.conversationId) {
    const conversation = plugin.getConversationSync(tab.conversationId);
    if (conversation?.title) {
      return conversation.title;
    }
  }
  return 'New Chat';
}
