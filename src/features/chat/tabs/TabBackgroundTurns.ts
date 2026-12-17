import { Notice } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import type {
  BackgroundTurnCompletionDropCause,
  ProviderBackgroundOutputEvent,
  ProviderSessionEvent,
} from '../../../core/execution';
import { reportBackgroundTurnCompletionDrop } from '../../../core/execution';
import { getConversationModelLabel } from '../../../core/providers/conversationModel';
import { TOOL_AGENT_OUTPUT } from '../../../core/tools/toolNames';
import { type ChatMessage, type StreamChunk, type SubagentInfo } from '../../../core/types';
import {
  providerOutputEventToStreamChunk,
} from '../controllers/StreamController';
import { type ChatExecutionEventContext } from '../execution/ChatExecutionCoordinator';
import { followTranscript } from '../rendering/promptScroll';
import { ResponseModel } from '../state/ResponseModel';
import { applyProviderModeChange, normalizeProviderMode, updateSendButton } from './TabProviderControls';
import type { TabData } from './types';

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

export function hasBufferedBackgroundTurns(runtime: TabData['session']): boolean {
  return backgroundTurnBuffers.has(runtime);
}

export function detachBackgroundTurnPresentations(runtime: TabData['session']): void {
  for (const turns of backgroundTurnBuffers.get(runtime)?.values() ?? []) {
    for (const turn of turns.values()) {
      turn.contentEl = null;
      turn.textEl = null;
      turn.thinkingState = null;
      turn.toolCallElements.clear();
    }
  }
}

function reportBackgroundCompletionDrop(
  tab: TabData,
  plugin: ChatFeatureHost,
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
async function handleTabSessionEvent(
  tab: TabData,
  plugin: ChatFeatureHost,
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

export function enqueueTabSessionEvent(
  tab: TabData,
  plugin: ChatFeatureHost,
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

function canAcceptTabBackgroundWork(tab: TabData): boolean {
  return tab.lifecycleState !== 'closing'
    && !tab.state.isCreatingConversation
    && !tab.state.isSwitchingConversation;
}

export function enqueueTabBackgroundWork(
  tab: TabData,
  work: () => Promise<void>,
): Promise<void> | null {
  if (!canAcceptTabBackgroundWork(tab)) return null;
  return tab.session.enqueueBackgroundWork(work);
}

export function generateMessageId(): string {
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
  plugin: ChatFeatureHost,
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
