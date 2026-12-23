import type { EditorView } from '@codemirror/view';

import type { PickedComposerSkill } from '../../../core/bootstrap/ComposerDraft';
import type { TodoItem } from '../../../core/tools/todo';
import type {
  ChatMessage,
  ImageAttachment,
  SubagentInfo,
  ToolCallInfo,
  UsageInfo,
} from '../../../core/types';
import type { BrowserSelectionContext } from '../../../utils/browser';
import type { CanvasSelectionContext } from '../../../utils/canvas';
import type { DiffNote } from '../../../utils/diffNotes';
import type { EditorSelectionContext } from '../../../utils/editor';
import type { ThinkingBlockState } from '../rendering/ThinkingBlockRenderer';
import type { WriteEditState } from '../rendering/WriteEditRenderer';
import type { ResponseModel } from './ResponseModel';

export interface ChatTurnRequest {
  text: string;
  images?: ImageAttachment[];
  currentNotePath?: string;
  editorSelection?: EditorSelectionContext | null;
  browserSelection?: BrowserSelectionContext | null;
  canvasSelection?: CanvasSelectionContext | null;
  externalContextPaths?: string[];
  contextFiles?: string[];
  enabledMcpServers?: Set<string>;
}

export interface QuotedMessage {
  id: string;
  text: string;
  comment?: string;
  source?: { conversationId: string | null; messageId: string };
  noteSource?: { path: string; line?: number };
}

/** Queued message waiting to be sent after current streaming completes. */
export interface QueuedMessage {
  /** Runtime-only identity of the async question this message answers. */
  answeringQuestionId?: string;
  /** Transient send observer; never persisted with conversation history. */
  onDelivery?: (accepted: boolean) => void;
  content: string;
  images?: ImageAttachment[];
  editorContext: EditorSelectionContext | null;
  browserContext?: BrowserSelectionContext | null;
  canvasContext: CanvasSelectionContext | null;
  /** Draft decoration to restore when revising an unsent message. */
  pickedSkills?: readonly PickedComposerSkill[];
  /** Provider-neutral turn snapshot captured at enqueue time. */
  turnRequest?: ChatTurnRequest;
}

/** Pending tool call waiting to be rendered (buffered until input is complete). */
export interface PendingToolCall {
  toolCall: ToolCallInfo;
  parentEl: HTMLElement | null;
}

export type TabAttentionKind = 'review' | 'action-required';
export type TabReviewOutcome = 'completed' | 'error';
export interface TabReviewTarget {
  messageId: string;
  nativeMessageId?: string;
}
export type AutoScrollNavigationIntent = 'away' | 'bottom';

export type TabAttention = {
  kind: TabAttentionKind;
  since: number;
  outcome?: TabReviewOutcome;
  target?: TabReviewTarget;
} | null;

/** Stored selection state from editor polling. */
export interface StoredSelection {
  notePath: string;
  selectedText: string;
  lineCount: number;
  startLine?: number;
  from?: number;
  to?: number;
  editorView?: EditorView;
  domRanges?: Range[];
  highlightHost?: HTMLElement;
}

/** Centralized chat state data. */
export interface ChatStateData {
  // Message state
  messages: ChatMessage[];

  // Streaming control
  isStreaming: boolean;
  cancelRequested: boolean;
  streamGeneration: number;
  /** Guards against concurrent operations during conversation creation. */
  isCreatingConversation: boolean;
  /** Guards against concurrent operations during conversation switching. */
  isSwitchingConversation: boolean;
  /** Guards the destructive rewind transaction from overlapping tab actions. */
  isRewinding: boolean;
  /** Local tab state is ahead of persisted conversation metadata. */
  hasPendingConversationSave: boolean;

  // Conversation identity
  currentConversationId: string | null;

  // Response content and its optional presentation
  response: ResponseModel;

  // Active streaming DOM state
  currentContentEl: HTMLElement | null;
  currentTextEl: HTMLElement | null;
  currentThinkingState: ThinkingBlockState | null;
  thinkingEl: HTMLElement | null;
  queueIndicatorEl: HTMLElement | null;
  /** Debounce timeout for showing thinking indicator after inactivity. */
  thinkingIndicatorTimeout: number | null;

  // Tool tracking maps
  toolCallElements: Map<string, HTMLElement>;
  writeEditStates: Map<string, WriteEditState>;
  /** Pending tool calls buffered until input is complete (for non-streaming-style render). */
  pendingTools: Map<string, PendingToolCall>;

  // Context window usage
  usage: UsageInfo | null;
  // Flag to ignore usage updates (during session reset)
  ignoreUsageUpdates: boolean;

  // Current todo items for the persistent bottom panel
  currentTodos: TodoItem[] | null;

  // Runtime-only attention state
  attention: TabAttention;

  // Auto-scroll control during streaming
  autoScrollEnabled: boolean;
  navigationScrollIntent: AutoScrollNavigationIntent | null;

  // Response timer state
  responseStartTime: number | null;

  // Pending plan content for approve-new-session (auto-sends in new session after stream ends)
  pendingNewSessionPlan: string | null;

  // Plan file path captured from Write tool calls to provider plan directory during plan mode
  planFilePath: string | null;

  // Saved permission mode before entering plan mode (for Shift+Tab toggle restore)
  prePlanPermissionMode: string | null;
}

/** Callbacks for ChatState changes. */
export interface ChatStateCallbacks {
  onMessagesChanged?: () => void;
  onStreamingStateChanged?: (isStreaming: boolean) => void;
  onRewindingStateChanged?: (isRewinding: boolean) => void;
  onConversationChanged?: (id: string | null) => void;
  onUsageChanged?: (usage: UsageInfo | null) => void;
  onTodosChanged?: (todos: TodoItem[] | null) => void;
  onAttentionChanged?: (attention: TabAttention) => void;
  onDiffNotesChanged?: (notes: readonly DiffNote[]) => void;
  onAutoScrollChanged?: (enabled: boolean) => void;
}

// Re-export types that are used across the chat feature
export type {
  ChatMessage,
  EditorSelectionContext,
  ImageAttachment,
  SubagentInfo,
  ThinkingBlockState,
  TodoItem,
  ToolCallInfo,
  UsageInfo,
  WriteEditState,
};
