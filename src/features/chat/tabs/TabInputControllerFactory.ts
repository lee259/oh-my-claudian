import { Notice } from 'obsidian';

import { getEnabledProviderForModel } from '@/core/providers/modelRouting';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';

import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { formatDiffNote } from '../../../utils/diffNotes';
import { InputController } from '../controllers/InputController';
import { getTabProviderId } from './providerResolution';
import { getTabConversationSelections } from './TabProviderSettings';
import type { TabData } from './types';

class DraftModelError extends Error {}

export interface TabInputControllerOptions {
  ensureExecutionInitialized: () => Promise<boolean>;
  generateId: () => string;
  getProviderSettings: () => Record<string, unknown>;
  getAuxiliaryModel: () => string | null;
  openConversation?: (conversationId: string) => Promise<void>;
  handleNewConversationCommand?: () => Promise<boolean>;
  handleNewSessionPlan?: (planContent: string) => Promise<boolean>;
  offerSessionHandoff?: (text: string) => boolean;
  onForkAll?: () => Promise<void>;
  openSideChat?: (question: string) => Promise<boolean>;
  toggleFastMode: () => Promise<boolean>;
  restorePrePlanPermissionModeIfNeeded: () => void | Promise<void>;
  onDiagnosticError: (error: unknown) => void;
  onFollowUpStateChanged?: () => void;
}

/**
 * Assembles InputController from the tab runtime and a small set of layout
 * and provider-transition hooks. Input behavior itself remains owned by the
 * controller; this module only owns dependency wiring and preflight policy.
 */
export function createTabInputController(
  tab: TabData,
  plugin: ChatFeatureHost,
  options: TabInputControllerOptions,
): InputController {
  const { state, services, controllers } = tab;
  const draftError = () => {
    if (tab.conversationId !== null || !tab.draftModel || !tab.session.explicitDraftModel) return null;
    const owner = getEnabledProviderForModel(tab.draftModel, plugin.settings);
    return owner && owner === tab.providerId ? null : new DraftModelError(
      t('chat.modelPicker.modelUnavailable') + '. ' + t('chat.modelPicker.chooseModelTitle'),
    );
  };
  return new InputController({
    plugin,
    state,
    renderer: tab.session.messagePresentation,
    streamController: controllers.streamController!,
    selectionController: { getContext: () => controllers.selectionController?.getContext() ?? null },
    browserSelectionController: { getContext: () => controllers.browserSelectionController?.getContext() ?? null },
    canvasSelectionController: { getContext: () => controllers.canvasSelectionController?.getContext() ?? null },
    conversationController: controllers.conversationController!,
    composer: tab.session.composer,
    getPromptEdit: () => tab.session.presentation?.ui.promptEdit,
    getInputEl: () => tab.session.presentation?.dom.inputEl ?? null,
    getQuotedMessages: () => tab.ui.quotedMessages,
    getQuotedMessageTexts: () => tab.ui.quotedMessages.map(quote => quote.text),
    getDiffNoteTexts: () => tab.state.diffNotes.map(formatDiffNote),
    clearDiffNotes: () => tab.state.clearDiffNotes(),
    clearQuotedMessages: () => {
      tab.ui.quotedMessages = [];
      tab.session.composer.setQuotedMessages([]);
      tab.ui.quotesPanel?.setQuotes([]);
      tab.ui.contextTray?.clearItems('message-quotes');
      const input = tab.session.presentation?.dom.inputEl;
      if (input) {
        const EventConstructor = input.ownerDocument.defaultView?.Event ?? Event;
        input.dispatchEvent(new EventConstructor('input', { bubbles: true }));
      }
    },
    getInputContainerEl: () => tab.session.presentation?.dom.inputContainerEl ?? null,
    getWelcomeEl: () => tab.session.presentation?.dom.welcomeEl ?? null,
    getMessagesEl: () => tab.session.messagePresentation.messagesElement,
    getFileContextManager: () => tab.ui.fileContextManager,
    getImageContextManager: () => tab.ui.imageContextManager,
    getMcpServerSelector: () => tab.ui.mcpServerSelector,
    getExternalContextSelector: () => tab.ui.externalContextSelector,
    getInstructionModeManager: () => tab.ui.instructionModeManager,
    getInstructionRefineService: () => services.instructionRefineService,
    getTitleGenerationService: () => services.titleGenerationService,
    getStatusPanel: () => tab.ui.statusPanel,
    generateId: options.generateId,
    getProviderSettings: options.getProviderSettings,
    getAuxiliaryModel: options.getAuxiliaryModel,
    getExecutionCoordinator: () => tab.executionCoordinator,
    getSubagentManager: () => services.subagentManager,
    getTabProviderId: () => getTabProviderId(tab, plugin),
    getConversationSelections: () => getTabConversationSelections(tab, plugin),
    turnOwner: tab.session,
    ensureExecutionInitialized: options.ensureExecutionInitialized,
    openConversation: options.openConversation,
    handleNewConversationCommand: options.handleNewConversationCommand,
    handleNewSessionPlan: options.handleNewSessionPlan,
    offerSessionHandoff: options.offerSessionHandoff,
    onForkAll: options.onForkAll,
    openSideChat: options.openSideChat,
    toggleFastMode: options.toggleFastMode,
    restorePrePlanPermissionModeIfNeeded: options.restorePrePlanPermissionModeIfNeeded,
    captureReviewableSettlement: (outcome, target) => tab.session.captureReviewableSettlement(outcome, target),
    onDiagnosticError: error => {
      if (error instanceof DraftModelError) new Notice(error.message);
      else options.onDiagnosticError(error);
    },
    onFollowUpStateChanged: options.onFollowUpStateChanged,
    flushFollowUps: () => tab.session.flushFollowUps(),
    preflightExecution: async () => {
      const unavailable = draftError();
      if (unavailable) return unavailable;
      if (tab.session.ensureNativeHistoryCurrent && !await tab.session.ensureNativeHistoryCurrent(plugin, { preflight: true })) {
        return new Error('Conversation history changed or could not be reloaded. Try again after current work finishes.');
      }
      // Providers without a CLI lifecycle adapter have no installation snapshot. Their execution
      // session reports CLI failures instead, so readiness must not require one here.
      const installationPromise = ProviderRegistry.getCliLifecycleAdapter(tab.providerId)
        ? plugin.providerHost.cliLifecycle?.check(tab.providerId, { includeLatestVersion: false })
        : Promise.resolve(null);
      const diagnosticsPromise = ProviderRegistry.collectDiagnostics(tab.providerId, {
        settings: plugin.settings,
        resolveCliPath: () => plugin.providerHost.getResolvedProviderCliPath(tab.providerId),
      }).catch(() => 'error' as const);
      const [installation, diagnostics] = await Promise.all([installationPromise, diagnosticsPromise]);
      if (installation?.operation?.status === 'running') return new Error('Wait for this provider’s CLI operation to finish.');
      if (installation?.status === 'missing' || installation?.status === 'broken') {
        return new Error(installation.error ?? 'Provider CLI not found.');
      }
      if (diagnostics === 'error') {
        return new Error('Provider CLI not found.');
      }
      if (diagnostics?.readiness?.status === 'disabled') {
        return new Error('Provider is not enabled.');
      }
      const blockedCheck = diagnostics?.readiness?.checks.find(check => check.status === 'blocked');
      if (!blockedCheck) return draftError();
      if (blockedCheck.id === 'cli') return new Error('Provider CLI not found.');
      if (blockedCheck.id === 'selection') return new Error('No chat model is selected.');
      if (blockedCheck.id === 'enabled') return new Error('Provider is not enabled.');
      return new Error('Provider model catalog is unavailable.');
    },
  });
}
