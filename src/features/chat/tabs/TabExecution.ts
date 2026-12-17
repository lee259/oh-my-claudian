import { Notice, Platform } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import type { ProviderInteractionPort } from '../../../core/execution';
import { reportBackgroundTurnCompletionDrop } from '../../../core/execution';
import {
  createProviderDiagnosticError,
  createProviderDiagnosticReport,
  formatProviderDiagnosticNotice,
  stringifyDiagnosticError,
} from '../../../core/providers/ProviderDiagnostics';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import { type Conversation } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { getVaultPath } from '../../../utils/path';
import { ChatExecutionCoordinator } from '../execution/ChatExecutionCoordinator';
import { renderProviderDiagnosticCard } from '../ui/ProviderDiagnosticCard';
import { getTabProviderId } from './providerResolution';
import { enqueueTabSessionEvent, generateMessageId } from './TabBackgroundTurns';
import {
  applyProviderModeChange,
  isClosingLifecycleState,
  normalizeProviderMode,
  refreshTabWorkspaceServices,
  restorePrePlanMode,
  syncTabProviderServices,
} from './TabProviderControls';
import type { TabData } from './types';

export function createConversationExecutionBinding(conversation: Conversation) {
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

export function createTabExecutionCoordinator(
  tab: TabData,
  plugin: ChatFeatureHost,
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

export function showPreHandoffDiagnostic(plugin: ChatFeatureHost, tab: TabData, error: unknown): void {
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

/**
 * Binds and prepares the tab's provider execution session.
 */
export async function initializeTabExecution(
  tab: TabData,
  plugin: ChatFeatureHost,
  conversationOverride?: Conversation | null,
): Promise<void>;
export async function initializeTabExecution(
  tab: TabData,
  plugin: ChatFeatureHost,
  _legacyArg: unknown,
  conversationOverride?: Conversation | null,
): Promise<void>;
export async function initializeTabExecution(
  tab: TabData,
  plugin: ChatFeatureHost,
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
