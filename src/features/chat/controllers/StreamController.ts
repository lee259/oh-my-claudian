import { TFile } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import type {
  ProviderBackgroundOutputEvent,
  ProviderExecutionEvent,
} from '../../../core/execution';
import { resolveConversationModel } from '../../../core/providers/conversationModel';
import { resolveProviderCustomContextLimit } from '../../../core/providers/modelSelection';
import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import {
  DEFAULT_CHAT_PROVIDER_ID,
  type ProviderId,
  type ProviderSubagentAdapter,
  type ProviderSubagentLifecycleAdapter,
} from '../../../core/providers/types';
import { parseTodoInput } from '../../../core/tools/todo';
import { extractResolvedAnswers, extractResolvedAnswersFromResultText } from '../../../core/tools/toolInput';
import {
  isEditTool,
  isWriteEditTool,
  TOOL_APPLY_PATCH,
  TOOL_ASK_USER_QUESTION,
  TOOL_EDIT,
  TOOL_SUBAGENT,
  TOOL_TODO_WRITE,
  TOOL_WRITE,
} from '../../../core/tools/toolNames';
import {
  extractToolProviderPayload,
  normalizeToolProviderPayload,
} from '../../../core/tools/toolProviderPayload';
import { extractToolResultContent } from '../../../core/tools/toolResultContent';
import { getTranscriptBlockId } from '../../../core/transcript/TranscriptProjection';
import type {
  ChatMessage,
  ContentBlock,
  StreamChunk,
  SubagentInfo,
  SubagentProgress,
  ToolActivityInfo,
  ToolCallInfo,
  UsageInfo,
} from '../../../core/types';
import type { SDKToolUseResult } from '../../../core/types/diff';
import { t } from '../../../i18n/i18n';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
  scheduleDelayedFrame,
} from '../../../utils/animationFrame';
import { extractDiffData } from '../../../utils/diff';
import { escapeRawHtmlTags } from '../../../utils/markdownHtml';
import { hasStreamingMathDelimiters } from '../../../utils/markdownMath';
import { openVaultFile } from '../../../utils/obsidianCompat';
import { getVaultPath, normalizePathForVault } from '../../../utils/path';
import { renderCompactBoundary } from '../rendering/CompactBoundaryRenderer';
import { hasDiagramFence } from '../rendering/DisplayOnlyCodeFences';
import type { RenderContentOptions } from '../rendering/MessageRenderer';
import { followTranscript } from '../rendering/promptScroll';
import { ScrollFollowController } from '../rendering/ScrollFollowController';
import { resolveSubagentAdapter } from '../rendering/subagentAdapterResolution';
import {
  addSubagentToolCall,
  type AsyncSubagentState,
  createAsyncSubagentBlock,
  createSubagentBlock,
  finalizeAsyncSubagent,
  finalizeSubagentBlock,
  type SubagentState,
  updateAsyncSubagentRunning,
  updateSubagentToolResult,
} from '../rendering/SubagentRenderer';
import {
  cleanupThinkingBlock,
  createThinkingBlock,
  finalizeThinkingBlock,
  refreshThinkingLabel,
  type ThinkingBlockState,
} from '../rendering/ThinkingBlockRenderer';
import {
  getToolName,
  getToolSummary,
  refreshToolCallHeader,
  renderToolCall,
  updateToolCallResult,
} from '../rendering/ToolCallRenderer';
import {
  createWriteEditBlock,
  finalizeWriteEditBlock,
  updateWriteEditWithDiff,
} from '../rendering/WriteEditRenderer';
import type { SubagentManager } from '../services/SubagentManager';
import type { AsyncSubagentCompletion } from '../services/SubagentManager';
import type { FileEditUndo } from '../sessions/FileEditUndo';
import type { MessagePresentation } from '../sessions/RuntimeMessagePresentation';
import type { ChatState } from '../state/ChatState';
import type { FileContextManager } from '../ui/FileContext';
import { classifyFileActivity } from '../utils/activityFilePath';
import { recalculateUsageForModel } from '../utils/usageInfo';
import { StreamingRenderCoordinator } from './StreamingRenderCoordinator';

export interface StreamControllerDeps {
  fileEditUndo?: FileEditUndo;
  plugin: ChatFeatureHost;
  state: ChatState;
  renderer: MessagePresentation;
  subagentManager: SubagentManager;
  getMessagesEl: () => HTMLElement | null;
  getFileContextManager: () => FileContextManager | null;
  getProviderId?: () => ProviderId;
  getProviderSessionId?: () => string | null;
  loadSubagentToolCalls?: (
    request: SubagentHistoryRecoveryRequest,
  ) => Promise<ToolCallInfo[] | undefined>;
  loadSubagentFinalResult?: (
    request: SubagentHistoryRecoveryRequest,
  ) => Promise<string | null | undefined>;
  enqueueBackgroundWork?: (work: () => Promise<void>) => Promise<void> | null;
  persistConversation?: () => Promise<void>;
  updateToolActivity?: (activity: ToolActivityInfo) => void;
  removeToolActivity?: (id: string) => void;
  clearToolActivities?: () => void;
  onQuestionToolUpdate?: (tool: ToolCallInfo) => void;
}

export interface SubagentHistoryRecoveryRequest {
  readonly providerId: ProviderId;
  readonly providerSessionId: string;
  readonly subagentId: string;
}

interface StreamingContentSnapshot {
  el: HTMLElement;
  content: string;
  shouldFollowScroll: boolean;
  preferPlainText?: boolean;
  getOptions?: (markdown: string) => RenderContentOptions | undefined;
  options?: RenderContentOptions;
}

/**
 * Only split off complete, standalone prose paragraphs and simple ATX headings. Constructs that can
 * change the meaning of later blocks (references, comments, lists, fences and
 * Obsidian extensions) keep the remainder on the whole Markdown path.
 */
function findSettledParagraphEnd(markdown: string): number {
  let end = 0;
  const paragraph = /(?:#{1,6}[ \t]+[\p{L}\p{N}]|\p{L})[^\r\n[\]$%<`\\|@~^!{}]*\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*/uy;
  while (paragraph.test(markdown)) {
    end = paragraph.lastIndex;
  }
  return end;
}

/**
 * Narrowing guard for the mixed subagent-state map. Kept as an explicit
 * predicate instead of a structural subtype check because live async cards
 * carry header-row fields that stored sync cards do not.
 */
function isAsyncSubagentState(
  state: SubagentState | AsyncSubagentState | undefined,
): state is AsyncSubagentState {
  return state?.info.mode === 'async';
}

const STREAMING_RENDER_MIN_INTERVAL_MS = 150;
/** Long accumulated Markdown becomes more expensive than a plain preview at high token rates. */
export const STREAMING_RENDER_PLAIN_TEXT_THRESHOLD = 2_000;
const STATUS_THINKING_LABEL_REFRESH_MS = 100;
const PENDING_TOOL_REVEAL_DELAY_MS = 400;

export class StreamController {
  private static readonly ASYNC_SUBAGENT_RESULT_RETRY_DELAYS_MS = [
    200,
    600,
    1500,
  ] as const;

  private deps: StreamControllerDeps;
  private readonly textRenderCoordinator: StreamingRenderCoordinator<StreamingContentSnapshot>;
  private readonly thinkingRenderCoordinator: StreamingRenderCoordinator<StreamingContentSnapshot>;
  private tabActive = true;
  private viewportVisible = true;
  private pendingToolOutputFrames = new Map<string, ScheduledAnimationFrame>();
  private pendingToolRevealTimers = new Map<string, number>();
  private pendingScrollFrame: ScheduledAnimationFrame | null = null;
  private pendingThinkingLabelFrame: ScheduledAnimationFrame | null = null;
  private lastThinkingLabelRefreshAt = Number.NEGATIVE_INFINITY;
  private readonly plainTextStreamingElements = new WeakSet<HTMLElement>();
  private readonly plainTextLengths = new WeakMap<HTMLElement, number>();
  private thinkingViewport: ScrollFollowController | null = null;
  private highestContextUsage: {
    model?: string;
    contextWindow: number;
    contextTokens: number;
  } | null = null;

  // Provider lifecycle agent tracking (spawn → wait/close lifecycle)
  private lifecycleSubagentStates = new Map<string, SubagentState | AsyncSubagentState>(); // spawn callId → rendered state
  private lifecycleAgentIdToSpawnId = new Map<string, string>();      // agentId → spawn callId
  private lifecycleSessionSubagentUpdates = new Map<string, SubagentInfo>();

  constructor(deps: StreamControllerDeps) {
    this.deps = deps;
    this.textRenderCoordinator = this.createRenderCoordinator(
      () => this.getStreamingRenderWindow(), true,
    );
    this.thinkingRenderCoordinator = this.createRenderCoordinator(
      () => this.getThinkingRenderWindow()
    );
  }

  setTranscriptExecutionScope(messageId: string, scope: { executionId?: string; turnId: string }): void {
    this.deps.renderer.setTranscriptExecutionScope(messageId, scope);
  }

  private appendTranscriptBlock(message: ChatMessage, block: ContentBlock): ContentBlock {
    return this.deps.state.response.appendBlock(message, block);
  }

  private createRenderCoordinator(
    getOwnerWindow: () => Window | null,
    reuseSettledParagraphs = false,
  ): StreamingRenderCoordinator<StreamingContentSnapshot> {
    return new StreamingRenderCoordinator({
      getOwnerWindow,
      minIntervalMs: STREAMING_RENDER_MIN_INTERVAL_MS,
      maxIntervalMs: 500,
      render: async (snapshot) => {
        const { el, content, getOptions, options: explicitOptions } = snapshot;
        const thinkingState = this.deps.state.currentThinkingState;
        const thinkingScrollTop = thinkingState?.contentEl === el ? el.scrollTop : 0;
        const viewport = this.thinkingViewport?.element === el ? this.thinkingViewport : null;
        viewport?.capture();
        const followVersion = viewport?.version;
        // Thinking has a bounded viewport independent of the transcript. Read
        // its position before rendering, while the old bottom is still valid.
        const followThinking = thinkingState?.contentEl === el
          && thinkingState.isExpanded
          && (this.deps.plugin.settings.enableAutoScroll ?? true)
          && viewport?.following;
        const paragraphEnd = reuseSettledParagraphs && getOptions
          ? findSettledParagraphEnd(content) : 0;
        const settledParagraphEnd = content.length - paragraphEnd < STREAMING_RENDER_PLAIN_TEXT_THRESHOLD
          ? paragraphEnd : 0;
        if (snapshot.preferPlainText && !settledParagraphEnd) {
          this.renderPlainTextStreaming(el, content);
        } else {
          this.plainTextStreamingElements.delete(el);
          this.plainTextLengths.delete(el);
          el.removeClass('claudian-streaming-plain-text');
          const renderOptions = getOptions ? getOptions(content.slice(settledParagraphEnd)) : explicitOptions;
          const options = settledParagraphEnd ? { ...renderOptions, settledParagraphEnd } : renderOptions;
          if (options) {
            await this.deps.renderer.renderContent(el, content, options);
          } else {
            await this.deps.renderer.renderContent(el, content);
          }
        }
        if (followThinking
          && this.deps.state.currentThinkingState === thinkingState
          && thinkingState.isExpanded
          && viewport === this.thinkingViewport
          && viewport?.version === followVersion
          && (this.deps.plugin.settings.enableAutoScroll ?? true)
          && el.scrollTop >= thinkingScrollTop) {
          viewport.restore(true);
        }
        if (snapshot.shouldFollowScroll) this.scrollToBottom();
      },
    });
  }

  private createStreamingSnapshot(
    el: HTMLElement,
    content: string
  ): StreamingContentSnapshot {
    return {
      el,
      content,
      shouldFollowScroll: this.shouldFollowScroll(),
      preferPlainText: content.length >= STREAMING_RENDER_PLAIN_TEXT_THRESHOLD,
      getOptions: (markdown) => this.getStreamingRenderOptions(markdown),
    };
  }

  private renderPlainTextStreaming(el: HTMLElement, content: string): void {
    const renderedLength = this.plainTextLengths.get(el) ?? 0;
    if (renderedLength === 0 || content.length < renderedLength) {
      el.empty();
      if (content) el.appendText(content);
    } else if (content.length > renderedLength) {
      el.appendText(content.slice(renderedLength));
    }
    this.plainTextLengths.set(el, content.length);
    this.plainTextStreamingElements.add(el);
    el.addClass('claudian-streaming-plain-text');
  }

  private shouldFollowScroll(): boolean {
    const { state, plugin } = this.deps;
    // Tab input events own follow intent. Layout growth can move the bottom
    // before this chunk arrives without the user choosing to pause following.
    return (plugin.settings.enableAutoScroll ?? true) && state.autoScrollEnabled;
  }

  private getActiveProviderId(): ProviderId {
    return this.deps.getProviderId?.() ?? DEFAULT_CHAT_PROVIDER_ID;
  }

  private getSubagentAdapter(toolName?: string): ProviderSubagentAdapter | null {
    return resolveSubagentAdapter(this.getActiveProviderId(), toolName);
  }

  private reportToolActivity(
    toolCall: Pick<ToolCallInfo, 'id' | 'name' | 'input'>,
    kind: ToolActivityInfo['kind'] = 'tool',
    summaryOverride?: string,
  ): void {
    this.deps.updateToolActivity?.({
      id: toolCall.id,
      name: getToolName(toolCall.name, toolCall.input),
      summary: summaryOverride ?? getToolSummary(toolCall.name, toolCall.input),
      ...(kind ? { kind } : {}),
    });
  }

  private reportSubagentActivity(subagent: SubagentInfo): void {
    const status = subagent.asyncStatus ?? 'running';
    if (status === 'completed' || status === 'error' || status === 'orphaned') {
      this.removeToolActivity(`agent:${subagent.id}`);
      return;
    }

    this.deps.updateToolActivity?.({
      id: `agent:${subagent.id}`,
      name: 'Agent',
      summary: subagent.description,
      kind: 'agent',
      subagent: {
        taskToolId: subagent.id,
        agentId: subagent.agentId,
        description: subagent.description,
        status,
      },
    });
  }

  private removeToolActivity(id: string): void {
    this.deps.removeToolActivity?.(id);
  }

  private normalizeToolResultContent(content: unknown): string {
    return extractToolResultContent(content, { fallbackIndent: 2 });
  }

  // ============================================
  // Stream Chunk Handling
  // ============================================

  async handleStreamChunk(chunk: StreamChunk, msg: ChatMessage): Promise<void> {
    const { state } = this.deps;
    const shouldFollowScroll = this.shouldFollowScroll();
    const hadText = Boolean(state.response.text);
    const hadThinking = Boolean(state.response.thinking);
    const hadTextEl = Boolean(state.currentTextEl);
    const hadThinkingState = Boolean(state.currentThinkingState);
    // Token growth keeps the same activity structure; sync only at block and work transitions.
    let syncStreamingActivity = chunk.type !== 'thinking'
      && chunk.type !== 'text'
      && chunk.type !== 'tool_output'
      && chunk.type !== 'usage';
    state.response.messageId = msg.id;

    switch (chunk.type) {
      case 'thinking':
        // Flush pending tools before rendering new content type
        this.flushPendingTools();
        if (state.response.text) {
          await this.finalizeCurrentTextBlock(msg);
        }
        await this.appendThinking(chunk.content, msg);
        syncStreamingActivity ||= (!hadThinkingState && !!state.currentThinkingState)
          || (hadText && !state.response.text);
        break;

      case 'text':
        // Flush pending tools before rendering new content type
        this.flushPendingTools();
        if (state.response.thinking) {
          await this.finalizeCurrentThinkingBlock(msg);
        }
        msg.content += chunk.content;
        await this.appendText(chunk.content, msg);
        syncStreamingActivity ||= (hadThinking && !state.response.thinking)
          || (!hadTextEl && !!state.currentTextEl);
        break;

      case 'citations': {
        this.flushPendingTools();
        if (state.response.thinking) {
          await this.finalizeCurrentThinkingBlock(msg);
        }
        await this.finalizeCurrentTextBlock(msg);
        msg.contentBlocks = msg.contentBlocks || [];
        const block = this.appendTranscriptBlock(msg, { type: 'citations', citations: chunk.citations });
        if (state.currentContentEl) {
          const element = this.deps.renderer.renderCitationGroup(state.currentContentEl, chunk.citations);
          if (element) {
            element.dataset.transcriptItemId = getTranscriptBlockId(
              msg.id,
              block,
              msg.contentBlocks.length - 1,
            );
          }
        }
        break;
      }

      case 'tool_use': {
        if (state.response.thinking) {
          await this.finalizeCurrentThinkingBlock(msg);
        }
        await this.finalizeCurrentTextBlock(msg);

        const subagentAdapter = this.getSubagentAdapter(chunk.name);
        if (subagentAdapter?.protocol === 'managed-agent') {
          if (subagentAdapter.isSpawnTool(chunk.name)) {
            this.flushPendingTools();
            this.handleTaskToolUseViaManager(chunk, msg);
          } else if (subagentAdapter.isOutputTool(chunk.name)) {
            this.handleAgentOutputToolUse(chunk, msg);
          }
          break;
        }
        if (subagentAdapter?.protocol === 'lifecycle') {
          if (subagentAdapter.isSpawnTool(chunk.name) || this.lifecycleSessionSubagentUpdates.has(chunk.id)) {
            this.handleProviderSubagentSpawn(chunk, msg, subagentAdapter);
            break;
          }
          if (
            subagentAdapter.isHiddenTool(chunk.name)
            && this.isFullyOwnedProviderSubagentTool(chunk, subagentAdapter)
          ) {
            this.handleProviderHiddenSubagentTool(chunk, msg);
            break;
          }
        }

        this.handleRegularToolUse(chunk, msg);
        if (this.deps.fileEditUndo && this.deps.plugin.fileEditVault) {
          const tool = msg.toolCalls?.find(call => call.id === chunk.id);
          if (tool) this.deps.fileEditUndo.begin(this.deps.plugin.fileEditVault, tool);
        }
        break;
      }

      case 'tool_result': {
        await this.handleToolResult(chunk, msg);
        break;
      }

      case 'subagent_tool_use':
      case 'subagent_tool_result':
        await this.handleSubagentChunk(chunk, msg);
        break;

      case 'tool_output':
        syncStreamingActivity ||= this.handleToolOutput(chunk, msg);
        break;

      case 'notice':
        this.flushPendingTools();
        await this.appendText(`\n\n⚠️ **${chunk.level === 'warning' ? t('common.warning') : 'Notice'}:** ${chunk.content}`);
        break;

      case 'stop_hook': {
        this.flushPendingTools();
        if (state.response.thinking) {
          await this.finalizeCurrentThinkingBlock(msg);
        }
        await this.finalizeCurrentTextBlock(msg);
        msg.contentBlocks = msg.contentBlocks || [];
        const block = this.appendTranscriptBlock(msg, { type: 'stop_hook', content: chunk.content });
        if (state.currentContentEl) {
          const element = this.deps.renderer.renderStopHook(state.currentContentEl, chunk.content);
          if (element) {
            element.dataset.transcriptItemId = getTranscriptBlockId(
              msg.id,
              block,
              msg.contentBlocks.length - 1,
            );
          }
        }
        break;
      }

      case 'task_notification': {
        this.flushPendingTools();
        if (state.response.thinking) {
          await this.finalizeCurrentThinkingBlock(msg);
        }
        await this.finalizeCurrentTextBlock(msg);
        msg.contentBlocks = msg.contentBlocks || [];
        const block = this.appendTranscriptBlock(msg, { type: 'task_notification', content: chunk.content });
        if (state.currentContentEl) {
          const element = this.deps.renderer.renderTaskNotification(state.currentContentEl, chunk.content);
          if (element) {
            element.dataset.transcriptItemId = getTranscriptBlockId(
              msg.id,
              block,
              msg.contentBlocks.length - 1,
            );
          }
        }
        break;
      }

      case 'error':
        // Flush pending tools before rendering error message
        this.flushPendingTools();
        await this.appendText(`\n\n❌ **Error:** ${chunk.content}`);
        break;

      case 'done':
        // Flush any remaining pending tools
        this.flushPendingTools();
        break;

      case 'context_compacted': {
        this.highestContextUsage = null;
        this.flushPendingTools();
        if (state.response.thinking) {
          await this.finalizeCurrentThinkingBlock(msg);
        }
        await this.finalizeCurrentTextBlock(msg);
        msg.contentBlocks = msg.contentBlocks || [];
        const block = this.appendTranscriptBlock(msg, { type: 'context_compacted' });
        const boundaryEl = this.renderCompactBoundary();
        if (boundaryEl) {
          boundaryEl.dataset.transcriptItemId = getTranscriptBlockId(
            msg.id,
            block,
            msg.contentBlocks.length - 1,
          );
        }
        break;
      }

      case 'usage': {
        this.updateUsage(chunk.usage, chunk.sessionId ?? undefined);
        break;
      }

      default:
        break;
    }

    const liveBlock = state.response.text
      ? { type: 'text' as const, content: state.currentTextContent }
      : state.response.thinking
        ? { type: 'thinking' as const, content: state.response.thinking.content }
        : undefined;
    if (syncStreamingActivity) {
      this.deps.renderer.syncStreamingActivity?.(msg, state.currentContentEl, liveBlock, state.messages);
    }
    if ((state.thinkingEl || state.thinkingIndicatorTimeout) && state.currentContentEl
      && Array.from(state.currentContentEl.children).some(element => element !== state.thinkingEl)) {
      this.hideThinkingIndicator();
    }
    // Continuing text is buffered. The render coordinator follows once the DOM grows.
    const bufferedText = chunk.type === 'text' && hadTextEl && !syncStreamingActivity;
    if (shouldFollowScroll && !bufferedText) this.scrollToBottom();
  }

  updateUsage(usage: UsageInfo, sessionId?: string): void {
    const state = this.deps.state;
    const currentSessionId = this.deps.getProviderSessionId?.() ?? null;
    const chunkSessionId = sessionId ?? null;
    if (
      (chunkSessionId && currentSessionId && chunkSessionId !== currentSessionId) ||
      (chunkSessionId && !currentSessionId)
    ) {
      return;
    }
    if (this.deps.subagentManager.subagentsSpawnedThisStream > 0) return;
    if (state.ignoreUsageUpdates) return;

    // Session/model defaults must not erase the last measured context while
    // the provider is resuming and has not reported its next native snapshot.
    if (usage.contextUsageIsProvisional && state.usage && !state.usage.contextUsageIsProvisional) {
      usage = { ...state.usage, ...(usage.model ? { model: usage.model } : {}) };
    }

    const activeModel = this.getActiveProviderModel();
    const reportedUsage = activeModel && !usage.model
      ? { ...usage, model: activeModel }
      : usage;
    const customContextLimit = activeModel
      ? resolveProviderCustomContextLimit(
          this.getActiveProviderId(),
          activeModel,
          this.deps.plugin.settings.customContextLimits,
        )
      : undefined;
    const nextUsage = activeModel && customContextLimit
      ? recalculateUsageForModel(
          reportedUsage,
          activeModel,
          customContextLimit,
          customContextLimit,
        )
      : reportedUsage;
    const previousHighest = this.highestContextUsage;
    const isSameContext = previousHighest
      && previousHighest.model === nextUsage.model
      && previousHighest.contextWindow === nextUsage.contextWindow;
    if (
      !nextUsage.contextUsageSnapshot
      && isSameContext
      && nextUsage.contextTokens < previousHighest.contextTokens
    ) return;

    this.highestContextUsage = {
      model: nextUsage.model,
      contextWindow: nextUsage.contextWindow,
      contextTokens: nextUsage.contextTokens,
    };
    state.usage = nextUsage;
  }

  // ============================================
  // Tool Use Handling
  // ============================================

  /**
   * Handles regular tool_use chunks by buffering them.
   * Tools are rendered when flushPendingTools is called (on next content type or tool_result).
   */
  private handleRegularToolUse(
    chunk: Extract<StreamChunk, { type: 'tool_use' }>,
    msg: ChatMessage
  ): void {
    const { state } = this.deps;

    // Check if this is an update to an existing tool call
    const existingToolCall = msg.toolCalls?.find(tc => tc.id === chunk.id);
    if (existingToolCall) {
      const refinedName = chunk.name.trim();
      const nameChanged = refinedName.length > 0 && refinedName !== existingToolCall.name;
      if (nameChanged) {
        existingToolCall.name = refinedName;
      }
      mergeToolProviderPayload(existingToolCall, chunk.providerPayload);
      const presentationChanged = chunk.presentation !== undefined
        && JSON.stringify(existingToolCall.presentation) !== JSON.stringify(chunk.presentation);
      if (chunk.presentation) existingToolCall.presentation = chunk.presentation;
      const newInput = chunk.input || {};
      const inputChanged = Object.keys(newInput).length > 0;
      if (inputChanged) {
        existingToolCall.input = { ...existingToolCall.input, ...newInput };
      }

      if (nameChanged || inputChanged || presentationChanged) {
        // Re-parse TodoWrite on input updates (streaming may complete the input)
        if (existingToolCall.name === TOOL_TODO_WRITE) {
          const todos = parseTodoInput(existingToolCall.input);
          if (todos) {
            this.deps.state.currentTodos = todos;
          }
        }

        // Capture plan file path on input updates (file_path may arrive in a later chunk)
        if (existingToolCall.name === TOOL_WRITE) {
          this.capturePlanFilePath(existingToolCall.input);
        }

        const rendererRebuilt = (nameChanged || presentationChanged)
          && this.rebuildRenderedToolRenderer(existingToolCall);

        // If already rendered, update the header name + summary
        const toolEl = rendererRebuilt ? null : state.toolCallElements.get(chunk.id);
        if (toolEl) {
          const writeEditState = state.writeEditStates.get(chunk.id);
          if (writeEditState) writeEditState.refreshHeader();
          else refreshToolCallHeader(toolEl, existingToolCall);
        }
        // If still pending, the updated input is already in the toolCall object
      }
      this.reportToolActivity(existingToolCall);
      this.ensureRegularToolCallVisibility(existingToolCall, msg);
      this.deps.onQuestionToolUpdate?.(existingToolCall);
      return;
    }

    // Create new tool call
    const providerPayload = normalizeToolProviderPayload(chunk.providerPayload);
    const toolCall: ToolCallInfo = {
      id: chunk.id,
      name: chunk.name,
      input: chunk.input,
      ...(providerPayload ? { providerPayload } : {}),
      ...(chunk.presentation ? { presentation: chunk.presentation } : {}),
      status: 'running',
      startedAt: Date.now(),
      isExpanded: false,
    };
    msg.toolCalls = msg.toolCalls || [];
    msg.toolCalls.push(toolCall);
    this.reportToolActivity(toolCall);

    // Add to contentBlocks for ordering
    msg.contentBlocks = msg.contentBlocks || [];
    this.appendTranscriptBlock(msg, { type: 'tool_use', toolId: chunk.id });

    // TodoWrite: update panel state immediately (side effect), but still buffer render
    if (chunk.name === TOOL_TODO_WRITE) {
      const todos = parseTodoInput(chunk.input);
      if (todos) {
        this.deps.state.currentTodos = todos;
      }
    }

    // Track Write to provider plan directory for plan mode (used by approve-new-session)
    if (chunk.name === TOOL_WRITE) {
      this.capturePlanFilePath(chunk.input);
    }

    this.deps.onQuestionToolUpdate?.(toolCall);

    // Buffer the tool call briefly so fast tools or subagent promotions avoid flashing,
    // then reveal slow foreground tools directly in the conversation timeline.
    if (state.currentContentEl) {
      state.pendingTools.set(chunk.id, {
        toolCall,
        parentEl: state.currentContentEl,
      });
      this.schedulePendingToolReveal(chunk.id, msg);
    }
  }

  private ensureRegularToolCallVisibility(toolCall: ToolCallInfo, msg: ChatMessage): void {
    msg.contentBlocks = msg.contentBlocks || [];
    if (!msg.contentBlocks.some(block => block.type === 'tool_use' && block.toolId === toolCall.id)) {
      this.appendTranscriptBlock(msg, { type: 'tool_use', toolId: toolCall.id });
    }

    const { state } = this.deps;
    if (state.pendingTools.has(toolCall.id) || state.toolCallElements.has(toolCall.id)) return;
    if (!state.currentContentEl) return;
    state.pendingTools.set(toolCall.id, {
      toolCall,
      parentEl: state.currentContentEl,
    });
    this.schedulePendingToolReveal(toolCall.id, msg);
  }

  private rebuildRenderedToolRenderer(toolCall: ToolCallInfo): boolean {
    const { state } = this.deps;
    const currentEl = state.toolCallElements.get(toolCall.id);
    if (!currentEl) return false;

    const needsWriteEditRenderer = isWriteEditTool(toolCall.name) && toolCall.status !== 'unknown';

    const parentEl = currentEl.parentElement;
    if (!parentEl) return false;

    this.cancelPendingToolOutputRender(toolCall.id);
    const initiallyExpanded = toolCall.isExpanded === true;
    let replacementEl: HTMLElement;

    if (needsWriteEditRenderer) {
      const writeEditState = createWriteEditBlock(parentEl, toolCall, {
        initiallyExpanded,
        onAddDiffNote: note => state.addDiffNote(note),
        onOpenFile: (filePath) => { void openVaultFile(this.deps.plugin.app, filePath); },
      });
      replacementEl = writeEditState.wrapperEl;
      state.writeEditStates.set(toolCall.id, writeEditState);
      state.toolCallElements.set(toolCall.id, replacementEl);

      if (toolCall.diffData) {
        updateWriteEditWithDiff(writeEditState, toolCall.diffData);
      }
      if (toolCall.status !== 'running') {
        finalizeWriteEditBlock(
          writeEditState,
          toolCall.status === 'error' || toolCall.status === 'blocked' || toolCall.status === 'cancelled',
        );
      }
    } else {
      state.writeEditStates.delete(toolCall.id);
      replacementEl = renderToolCall(parentEl, toolCall, state.toolCallElements, {
        initiallyExpanded,
        onPreviewImage: (image) => this.deps.renderer.showRenderedImage(image),
        onOpenFile: (filePath) => { void openVaultFile(this.deps.plugin.app, filePath); },
      });
      state.toolCallElements.set(toolCall.id, replacementEl);
      if (toolCall.result !== undefined || toolCall.status !== 'running') {
        updateToolCallResult(toolCall.id, toolCall, state.toolCallElements);
      }
    }

    parentEl.insertBefore(replacementEl, currentEl);
    currentEl.remove();
    return true;
  }

  private getActiveProviderModel(): string | undefined {
    const conversation = this.deps.state.currentConversationId
      ? this.deps.plugin.getConversationSync(this.deps.state.currentConversationId)
      : null;
    if (conversation) {
      return resolveConversationModel(
        this.deps.plugin.settings,
        conversation.providerId,
        conversation,
      ).model;
    }

    const providerId = this.getActiveProviderId();
    const settings = ProviderSettingsCoordinator.getProviderSettingsSnapshot(
      this.deps.plugin.settings,
      providerId,
    );
    return typeof settings.model === 'string' ? settings.model : undefined;
  }

  private shouldDeferMathRendering(): boolean {
    return this.deps.plugin.settings.deferMathRenderingDuringStreaming !== false;
  }

  private shouldExpandFileEditsByDefault(): boolean {
    return this.deps.plugin.settings.expandFileEditsByDefault === true;
  }

  private shouldDeferDiagramRendering(content: string): boolean {
    return hasDiagramFence(content);
  }

  private getStreamingRenderOptions(content: string): RenderContentOptions | undefined {
    const options: RenderContentOptions = {};
    if (this.shouldDeferMathRendering() && hasStreamingMathDelimiters(escapeRawHtmlTags(content))) {
      options.deferMath = true;
    }
    if (this.shouldDeferDiagramRendering(content)) {
      options.deferDiagrams = true;
    }
    return options.deferMath || options.deferDiagrams ? options : undefined;
  }

  private capturePlanFilePath(input: Record<string, unknown>): void {
    const filePath = input.file_path as string | undefined;
    if (!filePath) return;

    const planPathPrefix = ProviderRegistry.getCapabilities(
      this.getActiveProviderId(),
    ).planPathPrefix;
    if (planPathPrefix && filePath.replace(/\\/g, '/').includes(planPathPrefix)) {
      this.deps.state.planFilePath = filePath;
    }
  }

  /**
   * Flushes all pending tool calls by rendering them.
   * Called when a different content type arrives or stream ends.
   */
  flushPendingTools(): void {
    const { state } = this.deps;

    if (state.pendingTools.size === 0) {
      return;
    }

    // Render pending tools in order (Map preserves insertion order)
    this.cancelPendingToolReveals();
    for (const toolId of state.pendingTools.keys()) {
      this.renderPendingTool(toolId);
    }

    state.pendingTools.clear();
  }

  private flushPendingToolsBefore(toolId: string): void {
    const { state } = this.deps;
    for (const pendingToolId of [...state.pendingTools.keys()]) {
      if (pendingToolId === toolId) return;
      this.renderPendingTool(pendingToolId);
    }
  }

  /**
   * Renders a single pending tool call and moves it from pending to rendered state.
   */
  private schedulePendingToolReveal(toolId: string, msg: ChatMessage): void {
    this.cancelPendingToolReveal(toolId);
    const view = this.getMessagesWindow() ?? window;
    const timer = view.setTimeout(() => {
      this.pendingToolRevealTimers.delete(toolId);
      const { state } = this.deps;
      const pending = state.pendingTools.get(toolId);
      if (!pending?.parentEl) return;
      if (pending.parentEl.isConnected === false) return;
      this.renderPendingTool(toolId);
      this.deps.renderer.syncStreamingActivity?.(msg, state.currentContentEl, undefined, state.messages);
      this.scrollToBottom();
    }, PENDING_TOOL_REVEAL_DELAY_MS);
    this.pendingToolRevealTimers.set(toolId, timer);
  }

  private cancelPendingToolReveal(toolId: string): void {
    const timer = this.pendingToolRevealTimers.get(toolId);
    if (timer === undefined) return;
    const view = this.getMessagesWindow() ?? window;
    view.clearTimeout(timer);
    this.pendingToolRevealTimers.delete(toolId);
  }

  private cancelPendingToolReveals(): void {
    if (this.pendingToolRevealTimers.size === 0) return;
    const view = this.getMessagesWindow() ?? window;
    for (const timer of this.pendingToolRevealTimers.values()) {
      view.clearTimeout(timer);
    }
    this.pendingToolRevealTimers.clear();
  }

  private renderPendingTool(toolId: string): void {
    this.cancelPendingToolReveal(toolId);
    const { state } = this.deps;
    const pending = state.pendingTools.get(toolId);
    if (!pending) return;

    const { toolCall, parentEl } = pending;
    if (!parentEl) return;
    if (isWriteEditTool(toolCall.name)) {
      const writeEditState = createWriteEditBlock(parentEl, toolCall, {
        initiallyExpanded: this.shouldExpandFileEditsByDefault(),
        onAddDiffNote: note => state.addDiffNote(note),
        onOpenFile: (filePath) => { void openVaultFile(this.deps.plugin.app, filePath); },
      });
      state.writeEditStates.set(toolId, writeEditState);
      state.toolCallElements.set(toolId, writeEditState.wrapperEl);
    } else {
      renderToolCall(parentEl, toolCall, state.toolCallElements, {
        initiallyExpanded: toolCall.name === TOOL_APPLY_PATCH && this.shouldExpandFileEditsByDefault(),
        onPreviewImage: (image) => this.deps.renderer.showRenderedImage(image),
        onOpenFile: (filePath) => { void openVaultFile(this.deps.plugin.app, filePath); },
      });
    }
    if (parentEl === state.currentContentEl) this.hideThinkingIndicator();
    this.deps.renderer.startCompletedWork?.(parentEl, state.responseStartTime);
    state.pendingTools.delete(toolId);
  }

  private handleToolOutput(
    chunk: Extract<StreamChunk, { type: 'tool_output' }>,
    msg: ChatMessage,
  ): boolean {
    const { state } = this.deps;

    const revealedPendingTool = state.pendingTools.has(chunk.id);
    if (revealedPendingTool) {
      this.renderPendingTool(chunk.id);
    }

    const existingToolCall = msg.toolCalls?.find(tc => tc.id === chunk.id);
    if (!existingToolCall) {
      return revealedPendingTool;
    }

    if (chunk.continuesInBackground) existingToolCall.continuesInBackground = true;
    existingToolCall.result = chunk.replace
      ? chunk.content
      : (existingToolCall.result ?? '') + chunk.content;
    this.scheduleToolOutputRender(chunk.id, existingToolCall);
    return revealedPendingTool;
  }

  // ============================================
  // Provider lifecycle subagents (spawn → wait/close)
  // ============================================

  private handleProviderSubagentSpawn(
    chunk: Extract<StreamChunk, { type: 'tool_use' }>,
    msg: ChatMessage,
    adapter: ProviderSubagentLifecycleAdapter,
  ): void {
    const existingToolCall = msg.toolCalls?.find(toolCall => toolCall.id === chunk.id);
    if (existingToolCall) {
      existingToolCall.name = chunk.name.trim() || existingToolCall.name;
      existingToolCall.input = { ...existingToolCall.input, ...chunk.input };
      mergeToolProviderPayload(existingToolCall, chunk.providerPayload);
      const subagentInfo = this.mergeSessionSubagentInfo(
        existingToolCall,
        adapter.buildSubagentInfo(existingToolCall, msg.toolCalls ?? []),
      );
      existingToolCall.subagent = subagentInfo;
      this.ensureProviderSubagentState(chunk.id, subagentInfo);
      this.bindProviderSubagentId(chunk.id, subagentInfo.agentId, msg, adapter);
      if (existingToolCall.status === 'running' && subagentInfo.status === 'running') {
        this.reportToolActivity(existingToolCall);
      } else {
        this.removeToolActivity(chunk.id);
      }
      if (subagentInfo.mode === 'async') {
        this.reportSubagentActivity(subagentInfo);
      } else {
        this.removeToolActivity(`agent:${chunk.id}`);
      }
      return;
    }

    const providerPayload = normalizeToolProviderPayload(chunk.providerPayload);
    const toolCall: ToolCallInfo = {
      id: chunk.id,
      name: chunk.name,
      input: chunk.input,
      ...(providerPayload ? { providerPayload } : {}),
      status: 'running',
      isExpanded: false,
    };
    msg.toolCalls = msg.toolCalls || [];
    msg.toolCalls.push(toolCall);
    msg.contentBlocks = msg.contentBlocks || [];
    this.appendTranscriptBlock(msg, { type: 'tool_use', toolId: chunk.id });

    const subagentInfo = this.mergeSessionSubagentInfo(
      toolCall,
      adapter.buildSubagentInfo(toolCall, msg.toolCalls),
    );
    toolCall.subagent = subagentInfo;
    this.ensureProviderSubagentState(chunk.id, subagentInfo);
    this.bindProviderSubagentId(chunk.id, subagentInfo.agentId, msg, adapter);
    this.reportToolActivity(toolCall);
    if (subagentInfo.mode === 'async') {
      this.reportSubagentActivity(subagentInfo);
    } else {
      this.removeToolActivity(`agent:${chunk.id}`);
    }
  }

  public handleSessionSubagentUpdate(info: SubagentInfo): boolean {
    this.lifecycleSessionSubagentUpdates.set(info.id, info);
    for (const message of this.deps.state.messages) {
      const toolCall = message.toolCalls?.find(candidate => candidate.id === info.id);
      if (!toolCall) continue;
      const adapter = this.getSubagentAdapter(toolCall.name);
      if (adapter?.protocol !== 'lifecycle') return false;
      this.handleProviderSubagentSpawn({
        type: 'tool_use',
        id: toolCall.id,
        name: toolCall.name,
        input: toolCall.input,
        ...(toolCall.providerPayload ? { providerPayload: toolCall.providerPayload } : {}),
      }, message, adapter);
      return true;
    }
    return false;
  }

  private mergeSessionSubagentInfo(toolCall: ToolCallInfo, info: SubagentInfo): SubagentInfo {
    const sessionInfo = this.lifecycleSessionSubagentUpdates.get(toolCall.id);
    const merged = sessionInfo ? { ...info, ...sessionInfo } : info;
    toolCall.subagent = merged;
    return merged;
  }

  private ensureProviderSubagentState(
    spawnId: string,
    subagentInfo: SubagentInfo,
  ): void {
    const existingSubagentState = this.lifecycleSubagentStates.get(spawnId);
    const existingMode = existingSubagentState?.info.mode ?? 'sync';
    const nextMode = subagentInfo.mode ?? 'sync';
    if (existingSubagentState && existingMode === nextMode) {
      const wasRunning = existingSubagentState.info.status === 'running';
      this.updateProviderSubagentState(spawnId, subagentInfo);
      if (wasRunning && (subagentInfo.status === 'completed' || subagentInfo.status === 'error')) {
        this.finalizeProviderSubagentState(
          spawnId,
          subagentInfo.result || (subagentInfo.status === 'error' ? 'Error' : 'DONE'),
          subagentInfo.status === 'error',
        );
      }
      return;
    }

    const { state } = this.deps;
    const regularToolEl = state.toolCallElements.get(spawnId);
    const previousEl = existingSubagentState?.wrapperEl ?? regularToolEl;
    const pendingSpawn = state.pendingTools.get(spawnId);
    const parentEl = previousEl?.parentElement
      ?? pendingSpawn?.parentEl
      ?? state.currentContentEl;
    if (!parentEl) return;

    this.cancelPendingToolOutputRender(spawnId);
    if (pendingSpawn) {
      this.flushPendingToolsBefore(spawnId);
      this.cancelPendingToolReveal(spawnId);
      state.pendingTools.delete(spawnId);
    } else if (!previousEl) {
      this.flushPendingTools();
    }
    state.writeEditStates.delete(spawnId);
    state.toolCallElements.delete(spawnId);

    const subagentState = subagentInfo.mode === 'async'
      ? createAsyncSubagentBlock(parentEl, spawnId, {
        description: subagentInfo.description,
        prompt: subagentInfo.prompt,
      }, {
        onOpenFile: (fileReference) => { void openVaultFile(this.deps.plugin.app, fileReference); },
      })
      : createSubagentBlock(parentEl, spawnId, {
        description: subagentInfo.description,
        prompt: subagentInfo.prompt,
      }, {
        onOpenFile: (fileReference) => { void openVaultFile(this.deps.plugin.app, fileReference); },
      });
    if (previousEl?.parentElement === parentEl) {
      parentEl.insertBefore(subagentState.wrapperEl, previousEl);
    }
    previousEl?.remove();

    this.lifecycleSubagentStates.set(spawnId, subagentState);
    this.updateProviderSubagentState(spawnId, subagentInfo);
    if (subagentInfo.status === 'completed' || subagentInfo.status === 'error') {
      this.finalizeProviderSubagentState(
        spawnId,
        subagentInfo.result || (subagentInfo.status === 'error' ? 'Error' : 'DONE'),
        subagentInfo.status === 'error',
      );
    }
  }

  private handleProviderHiddenSubagentTool(
    chunk: Extract<StreamChunk, { type: 'tool_use' }>,
    msg: ChatMessage
  ): void {
    const existingToolCall = msg.toolCalls?.find(toolCall => toolCall.id === chunk.id);
    if (existingToolCall) {
      existingToolCall.name = chunk.name.trim() || existingToolCall.name;
      existingToolCall.input = { ...existingToolCall.input, ...chunk.input };
      mergeToolProviderPayload(existingToolCall, chunk.providerPayload);
      this.removeProviderSubagentToolCard(chunk.id);
      if (existingToolCall.status !== 'running' && existingToolCall.result !== undefined) {
        this.handleProviderSubagentResult({
          type: 'tool_result',
          id: existingToolCall.id,
          content: existingToolCall.result,
          isError: existingToolCall.status === 'error' || existingToolCall.status === 'blocked' || existingToolCall.status === 'cancelled',
        }, msg);
      }
      return;
    }

    // Track in toolCalls for data completeness, but don't create DOM or content block
    const providerPayload = normalizeToolProviderPayload(chunk.providerPayload);
    const toolCall: ToolCallInfo = {
      id: chunk.id,
      name: chunk.name,
      input: chunk.input,
      ...(providerPayload ? { providerPayload } : {}),
      status: 'running',
      isExpanded: false,
    };
    msg.toolCalls = msg.toolCalls || [];
    msg.toolCalls.push(toolCall);
    msg.contentBlocks = msg.contentBlocks || [];
    this.appendTranscriptBlock(msg, { type: 'tool_use', toolId: chunk.id });
  }

  private isFullyOwnedProviderSubagentTool(
    chunk: Extract<StreamChunk, { type: 'tool_use' }>,
    adapter: ProviderSubagentLifecycleAdapter,
  ): boolean {
    const providerPayload = normalizeToolProviderPayload(chunk.providerPayload);
    const candidate: ToolCallInfo = {
      id: chunk.id,
      name: chunk.name,
      input: chunk.input,
      ...(providerPayload ? { providerPayload } : {}),
      status: 'running',
      isExpanded: false,
    };
    return adapter.isToolCallFullyOwned(candidate, this.lifecycleAgentIdToSpawnId);
  }

  /**
   * Handles tool_result for provider lifecycle subagent tools.
   * Returns true if the result was consumed (caller should return early).
   */
  private handleProviderSubagentResult(
    chunk: Extract<StreamChunk, { type: 'tool_result' }>,
    msg: ChatMessage
  ): boolean {
    const existingToolCall = msg.toolCalls?.find(tc => tc.id === chunk.id);
    if (!existingToolCall) return false;
    const normalizedContent = this.normalizeToolResultContent(chunk.content);

    const adapter = this.getSubagentAdapter(existingToolCall.name);
    if (!adapter || adapter.protocol !== 'lifecycle') return false;
    const resolvedToolCall: ToolCallInfo = {
      ...existingToolCall,
      result: normalizedContent,
      status: chunk.isError ? 'error' : 'completed',
    };
    const linkedSpawnIds = adapter.resolveSpawnToolIds(
      resolvedToolCall,
      this.lifecycleAgentIdToSpawnId,
    );
    const isFullyOwned = adapter.isToolCallFullyOwned(
      resolvedToolCall,
      this.lifecycleAgentIdToSpawnId,
    );
    if (adapter.isHiddenTool(existingToolCall.name) && isFullyOwned) {
      this.removeProviderSubagentToolCard(chunk.id);
    }
    if (
      adapter.isHiddenTool(existingToolCall.name)
      && linkedSpawnIds.length === 0
    ) {
      return false;
    }

    if (adapter.isSpawnTool(existingToolCall.name)) {
      existingToolCall.status = chunk.isError ? 'error' : 'completed';
      existingToolCall.result = normalizedContent;

      const spawnResult = adapter.extractSpawnResult(normalizedContent, existingToolCall);

      const subagentInfo = adapter.buildSubagentInfo(existingToolCall, msg.toolCalls ?? []);
      existingToolCall.subagent = subagentInfo;
      this.updateProviderSubagentState(chunk.id, subagentInfo);
      this.bindProviderSubagentId(
        chunk.id,
        spawnResult.agentId ?? subagentInfo.agentId,
        msg,
        adapter,
      );

      if (subagentInfo.status === 'completed' || subagentInfo.status === 'error') {
        this.finalizeProviderSubagentState(
          chunk.id,
          subagentInfo.result || (subagentInfo.status === 'error' ? 'Error' : 'DONE'),
          subagentInfo.status === 'error',
        );
      }
      return true;
    }

    if (adapter.isWaitTool(existingToolCall.name)) {
      existingToolCall.status = chunk.isError ? 'error' : 'completed';
      existingToolCall.result = normalizedContent;

      for (const spawnId of linkedSpawnIds) {
        const spawnToolCall = msg.toolCalls?.find(tc => tc.id === spawnId);
        if (!spawnToolCall) continue;

        const subagentInfo = adapter.buildSubagentInfo(spawnToolCall, msg.toolCalls ?? []);
        spawnToolCall.subagent = subagentInfo;
        this.updateProviderSubagentState(spawnId, subagentInfo);

        if (subagentInfo.status === 'completed' || subagentInfo.status === 'error') {
          this.finalizeProviderSubagentState(
            spawnId,
            subagentInfo.result || (subagentInfo.status === 'error' ? 'Error' : 'DONE'),
            subagentInfo.status === 'error',
          );
        }
      }
      return adapter.isHiddenTool(existingToolCall.name) && isFullyOwned;
    }

    if (adapter.isCloseTool(existingToolCall.name)) {
      existingToolCall.status = chunk.isError ? 'error' : 'completed';
      existingToolCall.result = normalizedContent;
      for (const spawnId of linkedSpawnIds) {
        const spawnToolCall = msg.toolCalls?.find(toolCall => toolCall.id === spawnId);
        if (!spawnToolCall) continue;
        const subagentInfo = adapter.buildSubagentInfo(spawnToolCall, msg.toolCalls ?? []);
        spawnToolCall.subagent = subagentInfo;
        this.updateProviderSubagentState(spawnId, subagentInfo);
        this.finalizeProviderSubagentState(
          spawnId,
          subagentInfo.result || 'Task cancelled',
          true,
        );
      }
      return isFullyOwned;
    }

    return false;
  }

  private bindProviderSubagentId(
    spawnId: string,
    agentId: string | undefined,
    msg?: ChatMessage,
    adapter?: ProviderSubagentLifecycleAdapter,
  ): void {
    if (!agentId) return;
    const isNewBinding = this.lifecycleAgentIdToSpawnId.get(agentId) !== spawnId;
    this.lifecycleAgentIdToSpawnId.set(agentId, spawnId);
    const state = this.lifecycleSubagentStates.get(spawnId);
    if (isAsyncSubagentState(state) && isNewBinding) {
      updateAsyncSubagentRunning(state, agentId);
    }
    if (isNewBinding && msg && adapter) {
      this.hideNewlyLinkedProviderSubagentTools(spawnId, msg, adapter);
    }
  }

  private hideNewlyLinkedProviderSubagentTools(
    spawnId: string,
    msg: ChatMessage,
    adapter: ProviderSubagentLifecycleAdapter,
  ): void {
    const hiddenToolIds = new Set(
      (msg.toolCalls ?? [])
        .filter(toolCall => (
          adapter.isHiddenTool(toolCall.name)
          && adapter.isToolCallFullyOwned(toolCall, this.lifecycleAgentIdToSpawnId)
          && adapter.resolveSpawnToolIds(toolCall, this.lifecycleAgentIdToSpawnId).includes(spawnId)
        ))
        .map(toolCall => toolCall.id),
    );
    if (hiddenToolIds.size === 0) return;

    for (const toolId of hiddenToolIds) {
      this.removeProviderSubagentToolCard(toolId);
    }
  }

  private removeProviderSubagentToolCard(toolId: string): void {
    this.removeToolCardRenderer(toolId);
  }

  private updateProviderSubagentState(spawnId: string, info: SubagentInfo): void {
    const state = this.lifecycleSubagentStates.get(spawnId);
    if (!state) return;
    const renderedToolCalls = state.info.toolCalls;
    Object.assign(state.info, info);
    if (state.info.mode !== 'async') {
      const syncState = state as SubagentState;
      syncState.info.toolCalls = renderedToolCalls;
      for (const toolCall of info.toolCalls) {
        addSubagentToolCall(syncState, { ...toolCall, input: { ...toolCall.input } });
        if (toolCall.status !== 'running' || toolCall.result !== undefined) {
          updateSubagentToolResult(syncState, toolCall.id, toolCall);
        }
      }
    }
    state.labelEl.setText(
      info.description.length > 40
        ? info.description.substring(0, 40) + '...'
        : info.description,
    );
  }

  private finalizeProviderSubagentState(
    spawnId: string,
    result: string,
    isError: boolean,
  ): void {
    const state = this.lifecycleSubagentStates.get(spawnId);
    if (!state) return;
    this.removeToolActivity(`agent:${spawnId}`);
    if (isAsyncSubagentState(state)) {
      finalizeAsyncSubagent(state, result, isError);
      return;
    }
    finalizeSubagentBlock(state, result, isError);
  }

  private async handleToolResult(
    chunk: {
      type: 'tool_result';
      id: string;
      content: string;
      isError?: boolean;
      isBlocked?: boolean;
      exitCode?: number;
      outcomeUnknown?: boolean;
      toolUseResult?: SDKToolUseResult;
    },
    msg: ChatMessage
  ): Promise<void> {
    const { state, subagentManager } = this.deps;
    this.removeToolActivity(chunk.id);
    const normalizedContent = this.normalizeToolResultContent(chunk.content);

    const lifecycleToolCall = msg.toolCalls?.find(toolCall => toolCall.id === chunk.id);
    const lifecycleAdapter = lifecycleToolCall
      ? this.getSubagentAdapter(lifecycleToolCall.name)
      : null;
    if (lifecycleToolCall && lifecycleAdapter?.protocol === 'lifecycle') {
      mergeToolProviderPayload(lifecycleToolCall, chunk.toolUseResult?.providerPayload);
    }

    // Resolve pending Task before processing result.
    if (subagentManager.hasPendingTask(chunk.id)) {
      this.renderPendingTaskFromTaskResultViaManager(chunk, msg);
    }

    // Check if it's a sync subagent result
    const subagentState = subagentManager.getSyncSubagentInfo(chunk.id);
    if (subagentState) {
      this.finalizeSubagent(chunk, msg);
      return;
    }

    // Check if it's an async task result
    if (await this.handleAsyncTaskToolResult(chunk)) {
      return;
    }

    // Check if it's an agent output result
    if (await this.handleAgentOutputToolResult(chunk)) {
      return;
    }

    if (this.handleProviderSubagentResult(chunk, msg)) {
      return;
    }

    // Check if tool is still pending (buffered) - render it now before applying result
    if (state.pendingTools.has(chunk.id)) {
      this.renderPendingTool(chunk.id);
    }

    const existingToolCall = msg.toolCalls?.find(tc => tc.id === chunk.id);

    // Completion outcomes come from the provider boundary. Result content is
    // arbitrary user/tool data and must never be interpreted as status metadata.
    const isBlocked = chunk.isBlocked === true;

    if (existingToolCall) {
      const previousStatus = existingToolCall.status;
      existingToolCall.continuesInBackground = false;
      if (existingToolCall.status === 'running' && existingToolCall.startedAt !== undefined) {
        existingToolCall.completedAt = Date.now();
      }
      const providerPayload = extractToolProviderPayload(chunk.toolUseResult);
      if (providerPayload) {
        existingToolCall.providerPayload = {
          ...existingToolCall.providerPayload,
          ...providerPayload,
        };
      }
      if (isBlocked) {
        existingToolCall.status = 'blocked';
      } else if (chunk.isError) {
        existingToolCall.status = 'error';
      } else if (chunk.outcomeUnknown) {
        existingToolCall.status = 'unknown';
      } else {
        existingToolCall.status = 'completed';
      }
      if (chunk.exitCode !== undefined) existingToolCall.exitCode = chunk.exitCode;
      existingToolCall.result = normalizedContent;
      if (chunk.toolUseResult?.resultFormat === 'plain') {
        existingToolCall.resultFormat = 'plain';
      }
      if (Array.isArray(chunk.toolUseResult?.resultImages)) {
        existingToolCall.resultImages = chunk.toolUseResult.resultImages;
      }

      if (existingToolCall.name === TOOL_ASK_USER_QUESTION) {
        const answers =
          extractResolvedAnswers(chunk.toolUseResult) ??
          extractResolvedAnswersFromResultText(normalizedContent);
        if (answers) existingToolCall.resolvedAnswers = answers;
      }
      this.deps.onQuestionToolUpdate?.(existingToolCall);

      const diffData = isWriteEditTool(existingToolCall.name) && !chunk.isError && !isBlocked && !chunk.outcomeUnknown
        ? extractDiffData(chunk.toolUseResult, existingToolCall) : undefined;
      if (diffData) existingToolCall.diffData = diffData;
      const { fileEditUndo, plugin } = this.deps;
      if (
        fileEditUndo
        && plugin.fileEditVault
        && (existingToolCall.name === TOOL_EDIT
          || existingToolCall.name === TOOL_WRITE
          || existingToolCall.name === TOOL_APPLY_PATCH)
      ) {
        const evidence = existingToolCall.name === TOOL_EDIT && chunk.toolUseResult
          ? ProviderRegistry.getFileEditEvidenceReader(this.getActiveProviderId())?.(existingToolCall.input, chunk.toolUseResult)
          : undefined;
        await fileEditUndo.finish(plugin.fileEditVault, existingToolCall, evidence);
      }
      if (classifyFileActivity(existingToolCall)) state.callbacks.onMessagesChanged?.();
      const writeEditState = state.writeEditStates.get(chunk.id);
      if (writeEditState && existingToolCall.status === 'unknown') {
        this.rebuildRenderedToolRenderer(existingToolCall);
        updateToolCallResult(chunk.id, existingToolCall, state.toolCallElements);
      } else if (previousStatus === 'unknown' && isWriteEditTool(existingToolCall.name) && existingToolCall.status !== 'unknown') {
        this.rebuildRenderedToolRenderer(existingToolCall);
      } else if (writeEditState && isWriteEditTool(existingToolCall.name)) {
        if (diffData) updateWriteEditWithDiff(writeEditState, diffData);
        finalizeWriteEditBlock(writeEditState, chunk.isError || isBlocked);
      } else {
        this.cancelPendingToolOutputRender(chunk.id);
        updateToolCallResult(chunk.id, existingToolCall, state.toolCallElements);
      }

      // Notify Obsidian vault so the file tree refreshes after Write/Edit/NotebookEdit
      if (!chunk.isError && !isBlocked && !chunk.outcomeUnknown && isEditTool(existingToolCall.name)) {
        this.notifyVaultFileChange(existingToolCall.input);
      }

      // Runtime apply_patch: refresh each changed file path
      if (!isBlocked && !chunk.outcomeUnknown && existingToolCall.name === TOOL_APPLY_PATCH) {
        this.notifyApplyPatchFileChanges(existingToolCall.input);
      }
    }
  }

  // ============================================
  // Text Block Management
  // ============================================

  async appendText(text: string, msg?: ChatMessage): Promise<void> {
    const { state } = this.deps;
    if (msg) state.response.messageId = msg.id;
    state.currentTextContent += text;
    if (!state.currentContentEl) return;
    if (!state.currentTextEl && !state.currentTextContent.trim()) return;

    this.hideThinkingIndicator();

    if (!state.currentTextEl) {
      this.textRenderCoordinator.cancel();
      state.currentTextEl = state.currentContentEl.createDiv({ cls: 'claudian-text-block' });
    }
    if (msg && !state.currentTextEl.dataset.transcriptItemId) {
      const blockIndex = msg.contentBlocks?.length ?? 0;
      state.currentTextEl.dataset.transcriptItemId = getTranscriptBlockId(
        msg.id,
        { type: 'text', content: '' },
        blockIndex,
      );
    }

    this.textRenderCoordinator.request(
      this.createStreamingSnapshot(state.currentTextEl, state.currentTextContent)
    );
  }

  /**
   * Keeps high-volume background turns responsive by deferring expensive
   * Markdown parsing until their terminal event. Foreground turns retain the
   * existing formatted streaming behavior.
   */
  appendBackgroundText(text: string, msg?: ChatMessage): void {
    const { state } = this.deps;
    if (msg) state.response.messageId = msg.id;
    state.currentTextContent += text;
    if (!state.currentContentEl) return;
    if (!state.currentTextEl && !state.currentTextContent.trim()) return;

    this.hideThinkingIndicator();
    if (!state.currentTextEl) {
      state.currentTextEl = state.currentContentEl.createDiv({ cls: 'claudian-text-block' });
    }
    if (msg && !state.currentTextEl.dataset.transcriptItemId) {
      state.currentTextEl.dataset.transcriptItemId = getTranscriptBlockId(
        msg.id,
        { type: 'text', content: '' },
        msg.contentBlocks?.length ?? 0,
      );
    }

    state.currentTextEl.setText(state.currentTextContent);
    state.currentTextEl.addClass('claudian-text-block--plain-streaming');
    this.scrollToBottom();
  }

  async finalizeCurrentTextBlock(msg?: ChatMessage): Promise<void> {
    const { state } = this.deps;
    const textEl = state.currentTextEl;
    const content = state.currentTextContent;

    if (textEl?.hasClass('claudian-text-block--plain-streaming')) {
      textEl.removeClass('claudian-text-block--plain-streaming');
      await this.deps.renderer.renderContent(
        textEl,
        content,
        this.getStreamingRenderOptions(content),
      );
    } else {
      const finalOptions = textEl ? this.getStreamingRenderOptions(content) : undefined;
      if (textEl && (
        this.plainTextStreamingElements.has(textEl)
        || finalOptions
        || findSettledParagraphEnd(content)
      )) {
        this.textRenderCoordinator.request({
          el: textEl,
          content,
          shouldFollowScroll: this.shouldFollowScroll(),
          preferPlainText: false,
        });
      }
      await this.textRenderCoordinator.flush();
    }

    const completed = state.response.takeText();
    if (msg && completed) {
      msg.contentBlocks = msg.contentBlocks || [];
      const block = this.appendTranscriptBlock(msg, completed);
      if (textEl && block.id) textEl.dataset.transcriptItemId = block.id;
    }
    this.textRenderCoordinator.cancel();
    state.currentTextEl = null;
  }

  private scheduleToolOutputRender(toolId: string, toolCall: ToolCallInfo): void {
    if (this.pendingToolOutputFrames.has(toolId)) return;

    const frame = scheduleAnimationFrame(() => {
      this.pendingToolOutputFrames.delete(toolId);
      updateToolCallResult(toolId, toolCall, this.deps.state.toolCallElements);
      this.scrollToBottom();
    }, this.getMessagesWindow());
    this.pendingToolOutputFrames.set(toolId, frame);
  }

  private cancelPendingToolOutputRender(toolId: string): void {
    const frame = this.pendingToolOutputFrames.get(toolId);
    if (!frame) return;

    cancelScheduledAnimationFrame(frame);
    this.pendingToolOutputFrames.delete(toolId);
  }

  private cancelPendingToolOutputRenders(): void {
    for (const frame of this.pendingToolOutputFrames.values()) {
      cancelScheduledAnimationFrame(frame);
    }
    this.pendingToolOutputFrames.clear();
  }

  // ============================================
  // Thinking Block Management
  // ============================================

  async appendThinking(content: string, msg?: ChatMessage): Promise<void> {
    const { state } = this.deps;
    const thinking = state.response.appendThinking(content);
    if (!state.currentContentEl) return;
    if (!state.currentThinkingState && !thinking.content.trim()) return;

    this.hideThinkingIndicator();
    const createdThinkingState = !state.currentThinkingState;
    if (createdThinkingState) {
      this.thinkingRenderCoordinator.cancel();
      this.cancelPendingThinkingLabelRefresh();
      const thinkingState = createThinkingBlock(state.currentContentEl, {
        startTime: thinking.startTime,
        presentation: ProviderRegistry.getChatUIConfig(this.getActiveProviderId()).thinkingPresentation,
        onToggle: (isExpanded) => {
          this.handleThinkingToggle(thinkingState, isExpanded);
        },
      });
      if (msg && thinkingState.wrapperEl.dataset) {
        thinkingState.wrapperEl.dataset.transcriptItemId = getTranscriptBlockId(
          msg.id,
          { type: 'thinking', content: '' },
          msg.contentBlocks?.length ?? 0,
        );
      }
      Object.defineProperty(thinkingState, 'content', {
        get: () => thinking.content,
        set: (value: string) => { thinking.content = value; },
      });
      state.currentThinkingState = thinkingState;
      this.thinkingViewport?.dispose();
      this.thinkingViewport = thinkingState.presentation === 'status'
        ? null : new ScrollFollowController(thinkingState.contentEl, undefined, () => this.deps.plugin.settings.enableAutoScroll ?? true);
      this.deps.renderer.startCompletedWork?.(state.currentContentEl, state.responseStartTime);
      this.syncThinkingRenderAvailability();
    }

    const activeThinkingState = state.currentThinkingState;
    if (!activeThinkingState) return;
    if (activeThinkingState.presentation === 'status') {
      this.scheduleThinkingLabelRefresh(activeThinkingState, createdThinkingState);
      return;
    }
    this.thinkingRenderCoordinator.request(
      this.createStreamingSnapshot(
        activeThinkingState.contentEl,
        activeThinkingState.content
      )
    );
  }

  private scheduleThinkingLabelRefresh(
    thinkingState: ThinkingBlockState,
    immediate = false,
  ): void {
    const now = Date.now();
    const elapsed = now - this.lastThinkingLabelRefreshAt;
    if (immediate || elapsed >= STATUS_THINKING_LABEL_REFRESH_MS) {
      this.cancelPendingThinkingLabelRefresh();
      this.lastThinkingLabelRefreshAt = now;
      refreshThinkingLabel(thinkingState);
      return;
    }
    if (this.pendingThinkingLabelFrame) return;

    this.pendingThinkingLabelFrame = scheduleDelayedFrame(() => {
      this.pendingThinkingLabelFrame = null;
      if (this.deps.state.currentThinkingState !== thinkingState) return;
      this.lastThinkingLabelRefreshAt = Date.now();
      refreshThinkingLabel(thinkingState);
    }, STATUS_THINKING_LABEL_REFRESH_MS - elapsed, thinkingState.wrapperEl.ownerDocument?.defaultView ?? null);
  }

  private cancelPendingThinkingLabelRefresh(): void {
    if (!this.pendingThinkingLabelFrame) return;
    cancelScheduledAnimationFrame(this.pendingThinkingLabelFrame);
    this.pendingThinkingLabelFrame = null;
  }

  async finalizeCurrentThinkingBlock(msg?: ChatMessage): Promise<void> {
    const { state } = this.deps;
    if (!state.response.thinking) return;

    const thinkingState = state.currentThinkingState;
    this.cancelPendingThinkingLabelRefresh();
    if (thinkingState && thinkingState.presentation !== 'status') {
      this.thinkingRenderCoordinator.request({
        el: thinkingState.contentEl,
        content: thinkingState.content,
        shouldFollowScroll: this.shouldFollowScroll(),
        preferPlainText: false,
      });
    }
    await this.thinkingRenderCoordinator.flush();

    if (thinkingState) finalizeThinkingBlock(thinkingState);
    const completed = state.response.takeThinking();

    if (msg && completed) {
      const block = this.appendTranscriptBlock(msg, completed);
      if (block.id && thinkingState?.wrapperEl?.dataset) {
        thinkingState.wrapperEl.dataset.transcriptItemId = block.id;
      }
    }

    state.currentThinkingState = null;
    this.thinkingViewport?.dispose();
    this.thinkingViewport = null;
    this.thinkingRenderCoordinator.cancel();
  }

  private handleThinkingToggle(
    thinkingState: ThinkingBlockState,
    isExpanded: boolean
  ): void {
    if (this.deps.state.currentThinkingState !== thinkingState) return;

    thinkingState.isExpanded = isExpanded;
    if (isExpanded && (this.deps.plugin.settings.enableAutoScroll ?? true)) {
      this.thinkingViewport?.resume();
      this.thinkingViewport?.restore(true);
    }
    this.syncThinkingRenderAvailability();
  }

  // ============================================
  // Subagent Tool Handling (via SubagentManager)
  // ============================================

  /** Delegates Agent tool_use to SubagentManager and updates message based on result. */
  private handleTaskToolUseViaManager(
    chunk: Extract<StreamChunk, { type: 'tool_use' }>,
    msg: ChatMessage
  ): void {
    const { state, subagentManager } = this.deps;
    this.ensureTaskToolCall(msg, chunk.id, chunk.input, chunk.providerPayload);
    this.reportToolActivity({ id: chunk.id, name: chunk.name, input: chunk.input });

    const result = subagentManager.handleTaskToolUse(chunk.id, chunk.input, state.currentContentEl);

    switch (result.action) {
      case 'created_sync':
        this.recordSubagentInMessage(msg, result.subagentState.info, chunk.id);
        break;
      case 'created_async':
        this.recordSubagentInMessage(msg, result.info, chunk.id, 'async');
        this.reportSubagentActivity(result.info);
        break;
      case 'buffered': {
        const info = subagentManager.getSyncSubagentInfo(chunk.id) ?? subagentManager.getByTaskId(chunk.id);
        if (info) this.recordSubagentInMessage(msg, info, chunk.id, info.mode === 'async' ? 'async' : undefined);
        break;
      }
      case 'label_updated':
        break;
    }
  }

  /** Renders a pending Agent tool call via SubagentManager and updates message. */
  private renderPendingTaskViaManager(toolId: string, msg: ChatMessage): void {
    const result = this.deps.subagentManager.renderPendingTask(toolId, this.deps.state.currentContentEl);
    if (!result) {
      const manager = this.deps.subagentManager;
      const info = manager.getSyncSubagentInfo(toolId) ?? manager.getByTaskId(toolId);
      if (info) this.recordSubagentInMessage(msg, info, toolId, info.mode === 'async' ? 'async' : undefined);
      return;
    }

    if (result.mode === 'sync') {
      this.recordSubagentInMessage(msg, result.subagentState.info, toolId);
    } else {
      this.recordSubagentInMessage(msg, result.info, toolId, 'async');
    }
  }

  /** Resolves a pending Agent tool call when its own tool_result arrives. */
  private renderPendingTaskFromTaskResultViaManager(
    chunk: { id: string; content: string; isError?: boolean; toolUseResult?: unknown },
    msg: ChatMessage
  ): void {
    const result = this.deps.subagentManager.renderPendingTaskFromTaskResult(
      chunk.id,
      chunk.content,
      chunk.isError || false,
      this.deps.state.currentContentEl,
      chunk.toolUseResult
    );
    if (!result) {
      const manager = this.deps.subagentManager;
      const info = manager.getSyncSubagentInfo(chunk.id) ?? manager.getByTaskId(chunk.id);
      if (info) this.recordSubagentInMessage(msg, info, chunk.id, info.mode === 'async' ? 'async' : undefined);
      return;
    }

    if (result.mode === 'sync') {
      this.recordSubagentInMessage(msg, result.subagentState.info, chunk.id);
    } else {
      this.recordSubagentInMessage(msg, result.info, chunk.id, 'async');
    }
  }

  private recordSubagentInMessage(
    msg: ChatMessage,
    info: SubagentInfo,
    toolId: string,
    mode?: 'async'
  ): void {
    const taskToolCall = this.ensureTaskToolCall(msg, toolId);
    this.applySubagentToTaskToolCall(taskToolCall, info);

    msg.contentBlocks = msg.contentBlocks || [];
    const existingBlockIndex = msg.contentBlocks.findIndex(
      block => block.type === 'subagent' && block.subagentId === toolId,
    );
    const toolBlockIndex = msg.contentBlocks.findIndex(
      block => block.type === 'tool_use' && block.toolId === toolId,
    );
    let subagentBlock: ContentBlock = mode
      ? { type: 'subagent' as const, subagentId: toolId, mode }
      : { type: 'subagent' as const, subagentId: toolId };
    if (existingBlockIndex >= 0) {
      const existingBlock = msg.contentBlocks[existingBlockIndex];
      existingBlock.id ??= getTranscriptBlockId(msg.id, existingBlock, existingBlockIndex);
      if (mode && existingBlock.type === 'subagent') {
        existingBlock.mode = mode;
      }
      if (toolBlockIndex >= 0 && toolBlockIndex !== existingBlockIndex) {
        msg.contentBlocks.splice(toolBlockIndex, 1);
      }
    } else if (toolBlockIndex >= 0) {
      const existingToolBlock = msg.contentBlocks[toolBlockIndex];
      subagentBlock = {
        ...subagentBlock,
        id: existingToolBlock.id ?? getTranscriptBlockId(msg.id, existingToolBlock, toolBlockIndex),
      };
      msg.contentBlocks.splice(toolBlockIndex, 1, subagentBlock);
    } else {
      this.appendTranscriptBlock(msg, subagentBlock);
    }
  }

  private async handleSubagentChunk(
    chunk: Extract<StreamChunk, { type: 'subagent_tool_use' | 'subagent_tool_result' }>,
    msg: ChatMessage,
  ): Promise<void> {
    const parentToolUseId = chunk.subagentId;
    const { subagentManager } = this.deps;

    // If parent Agent call is still pending, child chunk confirms it's sync - render now
    if (subagentManager.hasPendingTask(parentToolUseId)) {
      this.renderPendingTaskViaManager(parentToolUseId, msg);
    }

    const subagentState = subagentManager.getSyncSubagentInfo(parentToolUseId);

    if (!subagentState) {
      return;
    }

    switch (chunk.type) {
      case 'subagent_tool_use': {
        const toolCall: ToolCallInfo = {
          id: chunk.id,
          name: chunk.name,
          input: chunk.input,
          status: 'running',
          isExpanded: false,
        };
        subagentManager.addSyncToolCall(parentToolUseId, toolCall);
        break;
      }

      case 'subagent_tool_result': {
        const toolCall = subagentState.toolCalls.find((tc: ToolCallInfo) => tc.id === chunk.id);
        if (toolCall) {
          const normalizedContent = this.normalizeToolResultContent(chunk.content);
          toolCall.status = chunk.isBlocked
            ? 'blocked'
            : (chunk.isError ? 'error' : 'completed');
          toolCall.result = normalizedContent;
          subagentManager.updateSyncToolResult(parentToolUseId, chunk.id, toolCall);
        }
        break;
      }

      default:
        break;
    }
  }

  /** Finalizes a sync subagent when its Agent tool_result is received. */
  private finalizeSubagent(
    chunk: { type: 'tool_result'; id: string; content: string; isError?: boolean; toolUseResult?: unknown },
    msg: ChatMessage
  ): void {
    const isError = chunk.isError || false;
    const normalizedContent = this.normalizeToolResultContent(chunk.content);
    const finalized = this.deps.subagentManager.finalizeSyncSubagent(
      chunk.id, chunk.content, isError, chunk.toolUseResult
    );

    const extractedResult = finalized?.result ?? normalizedContent;

    const taskToolCall = this.ensureTaskToolCall(msg, chunk.id);
    taskToolCall.status = isError ? 'error' : 'completed';
    taskToolCall.result = extractedResult;
    if (taskToolCall.subagent) {
      taskToolCall.subagent.status = isError ? 'error' : 'completed';
      taskToolCall.subagent.result = extractedResult;
    }

    if (finalized) {
      this.applySubagentToTaskToolCall(taskToolCall, finalized);
    }
  }

  // ============================================
  // Async Subagent Handling
  // ============================================

  /** Handles TaskOutput tool_use (invisible, links to async subagent). */
  private handleAgentOutputToolUse(
    chunk: { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> },
    _msg: ChatMessage
  ): void {
    const toolCall: ToolCallInfo = {
      id: chunk.id,
      name: chunk.name,
      input: chunk.input,
      status: 'running',
      isExpanded: false,
    };

    this.deps.subagentManager.handleAgentOutputToolUse(toolCall);
  }

  private async handleAsyncTaskToolResult(
    chunk: { type: 'tool_result'; id: string; content: string; isError?: boolean; toolUseResult?: unknown }
  ): Promise<boolean> {
    const { subagentManager } = this.deps;
    if (
      !subagentManager.isPendingAsyncTask(chunk.id)
      && !subagentManager.getByTaskId(chunk.id)
    ) {
      return false;
    }

    subagentManager.handleTaskToolResult(chunk.id, chunk.content, chunk.isError, chunk.toolUseResult);
    const subagent = subagentManager.getByTaskId(chunk.id);
    if (subagent && subagent.status !== 'running') {
      this.removeToolActivity(`agent:${subagent.id}`);
    }
    await this.hydrateAsyncSubagentHistory(subagent);
    return true;
  }

  /** Handles TaskOutput result to finalize async subagent. */
  private async handleAgentOutputToolResult(
    chunk: { type: 'tool_result'; id: string; content: string; isError?: boolean; toolUseResult?: unknown }
  ): Promise<boolean> {
    const { subagentManager } = this.deps;
    const isLinked = subagentManager.isLinkedAgentOutputTool(chunk.id);

    const handled = subagentManager.handleAgentOutputToolResult(
      chunk.id,
      chunk.content,
      chunk.isError || false,
      chunk.toolUseResult
    );

    if (handled && handled.status !== 'running') {
      this.removeToolActivity(`agent:${handled.id}`);
    }

    await this.hydrateAsyncSubagentHistory(handled);

    return isLinked || handled !== undefined;
  }

  public async handleAsyncSubagentCompletion(
    completion: AsyncSubagentCompletion,
  ): Promise<boolean> {
    const handled = this.applyAsyncSubagentCompletion(completion);
    await this.recoverAsyncSubagentCompletion(handled, completion.providerSessionId);
    return handled !== undefined;
  }

  /**
   * Applies the terminal subagent state before any transcript recovery. This
   * keeps the completed card responsive while the parent turn continues.
   */
  public applyAsyncSubagentCompletion(
    completion: AsyncSubagentCompletion,
  ): SubagentInfo | undefined {
    const subagent = this.deps.subagentManager.handleAsyncSubagentCompletion(completion);
    this.removeToolActivity(`agent:${completion.taskId}`);
    if (subagent) this.removeToolActivity(`agent:${subagent.id}`);
    return subagent;
  }

  /**
   * Hydrates optional transcript details after the terminal state is already
   * visible. Callers that serialize background work can enqueue this safely.
   */
  public async recoverAsyncSubagentCompletion(
    subagent: SubagentInfo | undefined,
    providerSessionId?: string,
  ): Promise<void> {
    await this.hydrateAsyncSubagentHistory(subagent, providerSessionId);
  }

  private async hydrateAsyncSubagentHistory(
    subagent: SubagentInfo | undefined,
    providerSessionId?: string,
  ): Promise<void> {
    if (!this.canRecoverAsyncSubagent(subagent)) return;
    if (
      !this.deps.loadSubagentToolCalls
      && !this.deps.loadSubagentFinalResult
    ) return;

    const providerId = this.getActiveProviderId();
    const ownerSessionId = providerSessionId
      ?? this.deps.getProviderSessionId?.()
      ?? null;
    if (
      !ownerSessionId
      || !this.ownsAsyncSubagent(
        subagent,
        providerId,
        ownerSessionId,
      )
    ) return;

    const result = await this.tryHydrateAsyncSubagent(
      subagent,
      providerId,
      ownerSessionId,
      true,
    );
    if (!result.isCurrent) return;
    if (result.hasHydrated) {
      this.deps.subagentManager.refreshAsyncSubagent(subagent);
    }
    if (!result.finalResultHydrated) {
      this.scheduleAsyncSubagentResultRetry(
        subagent,
        providerId,
        ownerSessionId,
        0,
      );
    }
  }

  private async tryHydrateAsyncSubagent(
    subagent: SubagentInfo,
    providerId: ProviderId,
    providerSessionId: string,
    hydrateToolCalls: boolean,
  ): Promise<{
    finalResultHydrated: boolean;
    hasHydrated: boolean;
    isCurrent: boolean;
  }> {
    const request: SubagentHistoryRecoveryRequest = {
      providerId,
      providerSessionId,
      subagentId: subagent.agentId ?? '',
    };
    let hasHydrated = false;

    if (
      hydrateToolCalls
      && !subagent.toolCalls?.length
      && this.deps.loadSubagentToolCalls
    ) {
      const recoveredToolCalls = await this.deps.loadSubagentToolCalls(request);
      if (!this.ownsAsyncSubagent(subagent, providerId, providerSessionId)) {
        return {
          finalResultHydrated: false,
          hasHydrated: false,
          isCurrent: false,
        };
      }
      if (recoveredToolCalls === undefined) {
        return {
          finalResultHydrated: true,
          hasHydrated: false,
          isCurrent: true,
        };
      }
      if (recoveredToolCalls.length > 0) {
        subagent.toolCalls = recoveredToolCalls.map((toolCall) => ({
          ...toolCall,
          input: { ...toolCall.input },
        }));
        hasHydrated = true;
      }
    }

    if (!this.deps.loadSubagentFinalResult) {
      return { finalResultHydrated: true, hasHydrated, isCurrent: true };
    }
    const recoveredFinalResult = await this.deps.loadSubagentFinalResult(request);
    if (!this.ownsAsyncSubagent(subagent, providerId, providerSessionId)) {
      return {
        finalResultHydrated: false,
        hasHydrated: false,
        isCurrent: false,
      };
    }
    if (recoveredFinalResult === undefined) {
      return { finalResultHydrated: true, hasHydrated, isCurrent: true };
    }
    const finalResultHydrated = Boolean(recoveredFinalResult?.trim());
    if (finalResultHydrated && recoveredFinalResult !== subagent.result) {
      subagent.result = recoveredFinalResult ?? undefined;
      hasHydrated = true;
    }
    return { finalResultHydrated, hasHydrated, isCurrent: true };
  }

  private canRecoverAsyncSubagent(
    subagent: SubagentInfo | undefined,
  ): subagent is SubagentInfo & { agentId: string } {
    if (!subagent || subagent.mode !== 'async' || !subagent.agentId) return false;
    const status = subagent.asyncStatus ?? subagent.status;
    return status === 'completed' || status === 'error';
  }

  private ownsAsyncSubagent(
    subagent: SubagentInfo,
    providerId: ProviderId,
    providerSessionId: string,
  ): boolean {
    return this.getActiveProviderId() === providerId
      && this.deps.getProviderSessionId?.() === providerSessionId
      && this.deps.subagentManager.getByTaskId(subagent.id) === subagent;
  }

  private scheduleAsyncSubagentResultRetry(
    subagent: SubagentInfo,
    providerId: ProviderId,
    providerSessionId: string,
    attempt: number,
  ): void {
    if (
      !subagent.agentId
      || attempt >= StreamController.ASYNC_SUBAGENT_RESULT_RETRY_DELAYS_MS.length
    ) return;

    const delay = StreamController.ASYNC_SUBAGENT_RESULT_RETRY_DELAYS_MS[attempt];
    const ownerWindow = this.deps.getMessagesEl()?.ownerDocument.defaultView
      ?? window;
    ownerWindow.setTimeout(() => {
      const work = () => this.retryAsyncSubagentResult(
        subagent,
        providerId,
        providerSessionId,
        attempt,
      );
      const pending = this.deps.enqueueBackgroundWork
        ? this.deps.enqueueBackgroundWork(work)
        : work();
      void pending?.catch(() => undefined);
    }, delay);
  }

  private async retryAsyncSubagentResult(
    subagent: SubagentInfo,
    providerId: ProviderId,
    providerSessionId: string,
    attempt: number,
  ): Promise<void> {
    if (
      !this.canRecoverAsyncSubagent(subagent)
      || !this.ownsAsyncSubagent(subagent, providerId, providerSessionId)
    ) return;

    const result = await this.tryHydrateAsyncSubagent(
      subagent,
      providerId,
      providerSessionId,
      false,
    );
    if (!result.isCurrent) return;
    if (result.hasHydrated) {
      this.deps.subagentManager.refreshAsyncSubagent(subagent);
      await this.deps.persistConversation?.();
    }
    if (!result.finalResultHydrated) {
      this.scheduleAsyncSubagentResultRetry(
        subagent,
        providerId,
        providerSessionId,
        attempt + 1,
      );
    }
  }

  /** Callback from SubagentManager when async state changes. Updates messages only (DOM handled by manager). */
  onAsyncSubagentStateChange(subagent: SubagentInfo): void {
    if (subagent.mode === 'async') {
      this.reportSubagentActivity(subagent);
    }
    const message = this.updateSubagentInMessages(subagent);
    if (message && subagent.mode === 'async'
      && (subagent.asyncStatus === 'completed' || subagent.asyncStatus === 'error')
      && (this.deps.state.currentContentEl || this.deps.state.response.messageId === message.id)) {
      this.deps.subagentManager.moveCompletedAsyncSubagentToTail(
        subagent.id,
        this.deps.state.currentContentEl,
        () => {
          this.sealCurrentTextBlockForAsyncSubagent(message);
          this.moveSubagentContentBlockToTail(message, subagent.id);
        },
      );
    }
    this.scrollToBottom();
  }

  updateSubagentProgress(progress: SubagentProgress): void {
    this.deps.subagentManager.updateProgress(progress);
  }

  private updateSubagentInMessages(subagent: SubagentInfo): ChatMessage | undefined {
    const { state } = this.deps;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const msg = state.messages[i];
      if (msg.role !== 'assistant') continue;
      if (this.linkTaskToolCallToSubagent(msg, subagent)) {
        return msg;
      }
    }
    return undefined;
  }

  /**
   * A background completion can arrive between parent text deltas. Seal that
   * text synchronously before moving the card, otherwise future deltas append
   * into the same DOM block and appear before the completion.
   */
  private sealCurrentTextBlockForAsyncSubagent(message: ChatMessage): void {
    const { state, renderer } = this.deps;
    const textEl = state.currentTextEl;
    const content = state.currentTextContent;
    if (!content) return;

    this.textRenderCoordinator.cancel();
    if (textEl) void renderer.renderContent(textEl, content, this.getStreamingRenderOptions(content));
    message.contentBlocks = message.contentBlocks || [];
    const block = this.appendTranscriptBlock(message, { type: 'text', content });
    if (block.id && textEl) textEl.dataset.transcriptItemId = block.id;
    state.currentTextEl = null;
    state.currentTextContent = '';
  }

  private moveSubagentContentBlockToTail(message: ChatMessage, subagentId: string): void {
    const blocks = message.contentBlocks;
    if (!blocks) return;
    const index = blocks.findIndex(
      block => block.type === 'subagent' && block.subagentId === subagentId,
    );
    if (index < 0) return;
    const [subagentBlock] = blocks.splice(index, 1);
    blocks.push(subagentBlock);
  }

  private ensureTaskToolCall(
    msg: ChatMessage,
    toolId: string,
    input?: Record<string, unknown>,
    providerPayload?: unknown,
  ): ToolCallInfo {
    msg.toolCalls = msg.toolCalls || [];
    const existing = msg.toolCalls.find(tc => tc.id === toolId);
    if (existing) {
      if (input && Object.keys(input).length > 0) {
        existing.input = { ...existing.input, ...input };
      }
      mergeToolProviderPayload(existing, providerPayload);
      if (existing.name !== TOOL_SUBAGENT) {
        existing.name = TOOL_SUBAGENT;
        this.removeToolCardRenderer(toolId);
      }
      return existing;
    }

    const normalizedProviderPayload = normalizeToolProviderPayload(providerPayload);
    const taskToolCall: ToolCallInfo = {
      id: toolId,
      name: TOOL_SUBAGENT,
      input: input ? { ...input } : {},
      ...(normalizedProviderPayload ? { providerPayload: normalizedProviderPayload } : {}),
      status: 'running',
      isExpanded: false,
    };
    msg.toolCalls.push(taskToolCall);
    return taskToolCall;
  }

  private removeToolCardRenderer(toolId: string): void {
    const { state } = this.deps;
    this.cancelPendingToolOutputRender(toolId);
    this.cancelPendingToolReveal(toolId);
    state.pendingTools.delete(toolId);
    state.writeEditStates.delete(toolId);
    const toolEl = state.toolCallElements.get(toolId);
    state.toolCallElements.delete(toolId);
    toolEl?.remove();
  }

  private applySubagentToTaskToolCall(taskToolCall: ToolCallInfo, subagent: SubagentInfo): void {
    taskToolCall.subagent = subagent;
    if (subagent.status === 'completed') taskToolCall.status = 'completed';
    else if (subagent.status === 'error') taskToolCall.status = 'error';
    else taskToolCall.status = 'running';
    if (subagent.result !== undefined) {
      taskToolCall.result = subagent.result;
    }
  }

  private linkTaskToolCallToSubagent(msg: ChatMessage, subagent: SubagentInfo): boolean {
    const taskToolCall = msg.toolCalls?.find(
      tc => tc.id === subagent.id && tc.name === TOOL_SUBAGENT
    );
    if (!taskToolCall) return false;
    this.applySubagentToTaskToolCall(taskToolCall, subagent);
    return true;
  }

  // ============================================
  // Thinking Indicator
  // ============================================

  /** Debounce delay before showing thinking indicator (ms). */
  private static readonly THINKING_INDICATOR_DELAY = 400;

  /** Shows the initial wait only if a turn has no visible output after the delay. */
  showThinkingIndicator(overrideText?: string, overrideCls?: string): void {
    const { state } = this.deps;
    const contentEl = state.currentContentEl;
    if (!contentEl || state.thinkingEl || state.currentThinkingState || contentEl.children.length) return;

    const timerWindow = contentEl.ownerDocument.defaultView ?? window;
    if (state.thinkingIndicatorTimeout) {
      if (!overrideText) return;
      state.clearThinkingIndicatorTimeout(timerWindow);
    }

    const startedAt = performance.now();
    state.setThinkingIndicatorTimeout(timerWindow.setTimeout(() => {
      state.setThinkingIndicatorTimeout(null, null);
      const activeContent = state.currentContentEl;
      if (!activeContent || state.thinkingEl || state.currentThinkingState || activeContent.children.length) return;
      const cls = overrideCls ? `claudian-thinking ${overrideCls}` : 'claudian-thinking';
      state.thinkingEl = activeContent.createDiv({ cls, attr: { role: 'status' } });
      const row = state.thinkingEl;
      const label = row.createSpan({ text: overrideText || t('chat.zen.working') });
      if (overrideText) return;

      // Reuse the initial wait timer so the first output or a reset cancels it.
      let elapsed: HTMLElement | undefined;
      const updateWait = () => {
        state.setThinkingIndicatorTimeout(null, null);
        if (state.thinkingEl !== row || state.currentContentEl !== activeContent) return;
        if (!elapsed) {
          label.setText(t('chat.completedWork.waitingForResponse'));
          elapsed = row.createSpan({ attr: { 'aria-hidden': 'true' } });
        }
        const seconds = Math.floor((performance.now() - startedAt) / 1000);
        elapsed.setText(` · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
        state.setThinkingIndicatorTimeout(timerWindow.setTimeout(updateWait, 1000), timerWindow);
      };
      state.setThinkingIndicatorTimeout(timerWindow.setTimeout(
        updateWait, 3000 - StreamController.THINKING_INDICATOR_DELAY,
      ), timerWindow);
    }, StreamController.THINKING_INDICATOR_DELAY), timerWindow);
  }

  /** Hides the thinking indicator and cancels any pending show timeout. */
  hideThinkingIndicator(): void {
    const { state } = this.deps;

    // Cancel any pending show timeout
    if (state.thinkingIndicatorTimeout) {
      const activeWindow = this.deps.getMessagesEl()?.ownerDocument.defaultView ?? window;
      state.clearThinkingIndicatorTimeout(activeWindow);
    }

    if (state.thinkingEl) {
      state.thinkingEl.remove();
      state.thinkingEl = null;
    }
  }

  // ============================================
  // Compact Boundary
  // ============================================

  private renderCompactBoundary(): HTMLElement | null {
    const { state } = this.deps;
    if (!state.currentContentEl) return null;
    this.hideThinkingIndicator();
    return renderCompactBoundary(state.currentContentEl);
  }

  // ============================================
  // Utilities
  // ============================================

  /**
   * Nudges Obsidian's vault after a Write/Edit/NotebookEdit so the file tree
   * refreshes. Direct `fs` writes bypass the Vault API, and macOS + iCloud
   * FSWatcher often misses the event.
   */
  private notifyVaultFileChange(input: Record<string, unknown>): void {
    const rawPathValue = input.file_path ?? input.notebook_path;
    const rawPath = typeof rawPathValue === 'string' ? rawPathValue : undefined;
    const vaultPath = getVaultPath(this.deps.plugin.app);
    const relativePath = normalizePathForVault(rawPath, vaultPath);
    if (!relativePath || relativePath.startsWith('/')) return;

    window.setTimeout(() => {
      const { vault } = this.deps.plugin.app;
      const file = vault.getAbstractFileByPath(relativePath);
      if (file instanceof TFile) {
        // Existing file — tell listeners the content changed
        vault.trigger('modify', file);
      } else {
        // New file — scan parent directory so Obsidian discovers it
        const parentDir = relativePath.includes('/')
          ? relativePath.substring(0, relativePath.lastIndexOf('/'))
          : '';
        vault.adapter.list(parentDir).catch(() => { /* ignore */ });
      }
    }, 200);
  }

  /** Refreshes vault for each file path in an apply_patch changes array or patch text. */
  private notifyApplyPatchFileChanges(input: Record<string, unknown>): void {
    const notified = new Set<string>();

    // Legacy changes array
    const changes = input.changes;
    if (Array.isArray(changes)) {
      for (const change of changes) {
        if (change && typeof change === 'object' && !Array.isArray(change)) {
          const changeRecord = change as Record<string, unknown>;
          if (typeof changeRecord.path === 'string') {
            notified.add(changeRecord.path);
            this.notifyVaultFileChange({ file_path: changeRecord.path });
          }
        }
      }
    }

    // Parse file paths from patch text markers (current custom_tool_call format)
    const patchText = typeof input.patch === 'string' ? input.patch : '';
    if (patchText) {
      for (const match of patchText.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) {
        const filePath = match[1]?.trim();
        if (filePath && !notified.has(filePath)) {
          this.notifyVaultFileChange({ file_path: filePath });
        }
      }
    }
  }

  /** Scrolls messages to bottom if auto-scroll is enabled. */
  private scrollToBottom(): void {
    if (!this.deps.getMessagesEl()) return;
    if (this.pendingScrollFrame !== null) return;

    this.pendingScrollFrame = scheduleAnimationFrame(() => {
      this.pendingScrollFrame = null;
      this.applyScrollToBottom();
    }, this.getMessagesWindow());
  }

  private applyScrollToBottom(): void {
    const { state, plugin } = this.deps;
    if (!(plugin.settings.enableAutoScroll ?? true)) return;
    if (!state.autoScrollEnabled) return;

    const messagesEl = this.deps.getMessagesEl();
    if (messagesEl) followTranscript(messagesEl);
  }

  private cancelPendingScroll(): void {
    if (this.pendingScrollFrame === null) return;

    cancelScheduledAnimationFrame(this.pendingScrollFrame);
    this.pendingScrollFrame = null;
  }

  setTabActive(active: boolean): void {
    this.tabActive = active;
    this.syncRenderAvailability();
  }

  setViewportVisible(visible: boolean): void {
    this.viewportVisible = visible;
    this.syncRenderAvailability();
  }

  private syncRenderAvailability(): void {
    const visible = this.tabActive && this.viewportVisible;
    this.textRenderCoordinator.setAvailable(visible);
    this.syncThinkingRenderAvailability();
  }

  private syncThinkingRenderAvailability(): void {
    const thinkingExpanded = this.deps.state.currentThinkingState?.isExpanded === true;
    this.thinkingRenderCoordinator.setAvailable(
      this.tabActive && this.viewportVisible && thinkingExpanded
    );
  }

  private getMessagesWindow(): Window | null {
    return this.deps.getMessagesEl()?.ownerDocument.defaultView ?? null;
  }

  private getStreamingRenderWindow(): Window | null {
    const { state } = this.deps;
    return state.currentTextEl?.ownerDocument?.defaultView
      ?? state.currentContentEl?.ownerDocument?.defaultView
      ?? this.getMessagesWindow();
  }

  private getThinkingRenderWindow(): Window | null {
    const { state } = this.deps;
    return state.currentThinkingState?.contentEl.ownerDocument?.defaultView
      ?? state.currentContentEl?.ownerDocument?.defaultView
      ?? this.getMessagesWindow();
  }

  /** Releases projection handles without sealing or resetting the open response. */
  detachPresentation(): void {
    const { state } = this.deps;
    this.textRenderCoordinator.cancel();
    this.thinkingRenderCoordinator.cancel();
    this.cancelPendingThinkingLabelRefresh();
    this.cancelPendingToolReveals();
    this.cancelPendingToolOutputRenders();
    this.cancelPendingScroll();
    this.thinkingViewport?.dispose();
    this.thinkingViewport = null;
    this.hideThinkingIndicator();
    cleanupThinkingBlock(state.currentThinkingState);
    state.currentContentEl = null;
    state.currentTextEl = null;
    state.currentThinkingState = null;
    state.toolCallElements.clear();
    state.writeEditStates.clear();
    for (const pending of state.pendingTools.values()) pending.parentEl = null;
    this.lifecycleSubagentStates.clear();
    this.deps.subagentManager.detachPresentation();
    this.setTabActive(false);
  }

  async attachPresentation(contentEl: HTMLElement | null): Promise<void> {
    const { state } = this.deps;
    state.currentContentEl = contentEl;
    if (!contentEl) return;
    const message = state.messages.find(candidate => candidate.id === state.response.messageId);
    for (const element of contentEl.querySelectorAll<HTMLElement>('[data-tool-id]')) {
      if (element.closest('.claudian-subagent-list')) continue;
      if (element.dataset.toolId) state.toolCallElements.set(element.dataset.toolId, element);
    }
    const toolIds = new Set(message?.toolCalls?.map(tool => tool.id));
    for (const [id, pending] of state.pendingTools) {
      if (toolIds.has(id)) pending.parentEl = contentEl;
    }
    if (state.response.thinking) {
      await this.appendThinking('', message);
      await this.thinkingRenderCoordinator.flush();
    }
    if (state.response.text && state.currentContentEl === contentEl) {
      await this.appendText('', message);
      await this.textRenderCoordinator.flush();
    }
  }

  bindSubagentPresentation(state: SubagentState | AsyncSubagentState): void {
    const tool = this.deps.state.messages.flatMap(message => message.toolCalls ?? [])
      .find(candidate => candidate.id === state.info.id);
    if (tool && this.getSubagentAdapter(tool.name)?.protocol !== 'managed-agent') {
      this.lifecycleSubagentStates.set(state.info.id, state);
    } else {
      this.deps.subagentManager.bindPresentationState(state);
    }
  }

  resetStreamingState(): void {
    const { state } = this.deps;
    const message = state.messages.find(candidate => candidate.id === state.response.messageId);
    this.textRenderCoordinator.cancel();
    this.thinkingRenderCoordinator.cancel();
    this.cancelPendingThinkingLabelRefresh();
    this.cancelPendingToolReveals();
    this.cancelPendingToolOutputRenders();
    this.cancelPendingScroll();
    this.thinkingViewport?.dispose();
    this.thinkingViewport = null;
    this.hideThinkingIndicator();
    this.deps.clearToolActivities?.();
    state.currentContentEl = null;
    state.currentTextEl = null;
    state.response.reset();
    state.currentThinkingState = null;
    this.deps.subagentManager.resetStreamingState(new Set(message?.toolCalls?.map(tool => tool.id)));
    this.highestContextUsage = null;
    this.lifecycleSubagentStates.clear();
    this.lifecycleAgentIdToSpawnId.clear();
    state.pendingTools.clear();
    // Reset response timer (duration already captured at this point)
    state.responseStartTime = null;
  }

  clearToolActivities(): void {
    this.deps.clearToolActivities?.();
  }

  dispose(): void {
    this.hideThinkingIndicator();
    this.thinkingViewport?.dispose();
    this.thinkingViewport = null;
    this.textRenderCoordinator.dispose();
    this.thinkingRenderCoordinator.dispose();
    this.cancelPendingThinkingLabelRefresh();
    this.cancelPendingToolReveals();
    this.cancelPendingToolOutputRenders();
    this.cancelPendingScroll();
    this.deps.clearToolActivities?.();
    this.lifecycleSessionSubagentUpdates.clear();
  }
}

export function providerOutputEventToStreamChunk(
  event: ProviderExecutionEvent | ProviderBackgroundOutputEvent,
): StreamChunk | null {
  switch (event.type) {
    case 'text_delta':
      return { content: event.text, type: 'text' };
    case 'thinking_delta':
      return { content: event.text, type: 'thinking' };
    case 'citations':
      return { citations: event.citations, type: 'citations' };
    case 'tool_started':
      return event.toolScope.kind === 'subagent'
        ? {
          id: event.toolCallId,
          input: { ...event.input },
          name: event.name,
          subagentId: event.toolScope.subagentId,
          type: 'subagent_tool_use',
        }
        : {
          id: event.toolCallId,
          input: { ...event.input },
          name: event.name,
          ...(event.presentation ? { presentation: event.presentation } : {}),
          ...(event.providerPayload ? { providerPayload: event.providerPayload } : {}),
          type: 'tool_use',
        };
    case 'tool_output':
      return { content: event.content, id: event.toolCallId, type: 'tool_output',
        ...(event.continuesInBackground ? { continuesInBackground: true } : {}),
        ...(event.replace ? { replace: true } : {}) };
    case 'tool_completed':
      return event.toolScope.kind === 'subagent'
        ? {
          content: event.content ?? '',
          id: event.toolCallId,
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          ...(event.isBlocked !== undefined ? { isBlocked: event.isBlocked } : {}),
          subagentId: event.toolScope.subagentId,
          ...(event.toolUseResult ? { toolUseResult: event.toolUseResult } : {}),
          type: 'subagent_tool_result',
        }
        : {
          content: event.content ?? '',
          id: event.toolCallId,
          ...(event.isError !== undefined ? { isError: event.isError } : {}),
          ...(event.isBlocked !== undefined ? { isBlocked: event.isBlocked } : {}),
          ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
          ...(event.outcomeUnknown ? { outcomeUnknown: true } : {}),
          ...(event.toolUseResult ? { toolUseResult: event.toolUseResult } : {}),
          type: 'tool_result',
        };
    case 'usage_updated':
      return { type: 'usage', usage: event.usage };
    case 'context_compacted':
      return { type: 'context_compacted' };
    case 'task_notification':
      return { type: 'task_notification', content: event.content };
    case 'stop_hook':
      return { type: 'stop_hook', content: event.content };
    case 'notice':
      return {
        content: event.message,
        ...(event.level ? { level: event.level } : {}),
        type: 'notice',
      };
    default:
      return null;
  }
}

function mergeToolProviderPayload(toolCall: ToolCallInfo, value: unknown): void {
  const providerPayload = normalizeToolProviderPayload(value);
  if (!providerPayload) return;
  toolCall.providerPayload = {
    ...toolCall.providerPayload,
    ...providerPayload,
  };
}
