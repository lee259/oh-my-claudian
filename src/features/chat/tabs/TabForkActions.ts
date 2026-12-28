import { Notice } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { resolveConversationModel } from '../../../core/providers/conversationModel';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import type { ProviderCapabilities, ProviderId } from '../../../core/providers/types';
import { type ChatMessage, isCanonicalUserMessage } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { canEditAtCheckpoint, editPoint } from '../PromptVersions';
import type { ChatTurnRequest } from '../state/types';
import { getTabProviderId } from './providerResolution';
import { hasBufferedBackgroundTurns } from './TabBackgroundTurns';
import { getTabCapabilities, getTabSelectedModel } from './TabProviderSettings';
import type { TabData } from './types';

interface ForkBase {
  messages: ChatMessage[];
  /** A fork captured during execution must never replace its running source. */
  requireNewTab?: boolean;
  sourceTabId?: string;
  sourceConversationId?: string | null;
  providerId?: ProviderId;
  sourceProviderState?: Record<string, unknown>;
  sourceSelectedModel?: string;
  sourceTitle?: string;
  /** 1-based index used for fork title suffix (counts only canonical user messages). */
  forkAtUserMessage?: number;
  currentNote?: string;
  /** Present for side chats, including when the child has no initial question. */
  sideQuestion?: string;
  edit?: { turn: number; messageId: string; displayContent?: string; request: ChatTurnRequest };
}

export type ForkContext = ForkBase & (
  | { fresh: true; edit: NonNullable<ForkBase['edit']> & { turn: 1 }; sourceSessionId?: never; resumeAt?: never }
  | { fresh?: false; sourceSessionId: string; resumeAt: string }
);

function deepCloneMessages(messages: ChatMessage[]): ChatMessage[] {
  if (typeof structuredClone === 'function') {
    return structuredClone(messages);
  }
  return JSON.parse(JSON.stringify(messages)) as ChatMessage[];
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
  plugin: ChatFeatureHost,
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

export function getSideChatCheckpoint(tab: TabData, plugin: ChatFeatureHost): { index: number; id: string } | null {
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

export async function openSideChat(tab: TabData, plugin: ChatFeatureHost, question: string): Promise<boolean> {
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
  if (capabilities.supportsForkDuringTurn && (tab.session.hasBackgroundWork || hasBufferedBackgroundTurns(tab.session))) {
    return null;
  }
  if (!tab.state.isStreaming) return tab.state.messages;
  if (tab.executionCoordinator?.blocksStreamingFork) return null;
  if (!capabilities.supportsForkDuringTurn || capabilities.forkMode === 'full-session'
    || !tab.conversationId || tab.state.isSwitchingConversation || tab.state.isCreatingConversation) return null;
  return tab.state.messagesBeforeStream;
}

export async function sendEditedPrompt(
  tab: TabData, plugin: ChatFeatureHost, messageId: string, request: ChatTurnRequest,
): Promise<boolean> {
  const presentation = tab.session.presentation;
  const fork = presentation?.hooks?.forkRequest;
  const sourceConversationId = tab.conversationId;
  const current = () => tab.session.presentation === presentation && presentation?.isActive?.()
    && tab.conversationId === sourceConversationId && !tab.session.hasWork && !tab.state.isSwitchingConversation
    && !tab.controllers.conversationController?.hasBranchPreview;
  if (!sourceConversationId || !fork || !current()) {
    new Notice(t('chat.branching.busy'));
    return false;
  }
  const capabilities = getTabCapabilities(tab, plugin);
  const messages = tab.state.messages;
  const point = editPoint(messages, messageId, canEditAtCheckpoint(capabilities));
  if (!point) {
    new Notice(t('chat.fork.unavailableNoUuid'));
    return false;
  }
  const submission = tab.controllers.inputController?.buildEditedPrompt(request);
  if (!submission) return false;
  const edit = { messageId, request: submission.turnRequest, displayContent: submission.displayContent };
  const sourceTabId = tab.id;
  if (!point.checkpoint) {
    return await fork({
      fresh: true, sourceTabId, sourceConversationId, providerId: tab.providerId,
      sourceSelectedModel: getTabSelectedModel(tab, plugin) ?? undefined,
      sourceTitle: plugin.getConversationSync(sourceConversationId)?.title,
      messages: [], edit: { ...edit, turn: 1 },
    }) === true;
  }
  const source = await resolveForkSource(tab, plugin, point.checkpoint);
  if (!source || !current()) return false;
  return await fork({
    ...source, sourceTabId, sourceConversationId, resumeAt: point.checkpoint,
    messages: deepCloneMessages(messages.slice(0, messages.findIndex(item => item.id === messageId))),
    edit: { ...edit, turn: point.turn },
  }) === true;
}

export async function handleForkRequest(
  tab: TabData,
  plugin: ChatFeatureHost,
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

export async function handleForkAll(
  tab: TabData,
  plugin: ChatFeatureHost,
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
