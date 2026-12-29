import type { SDKToolUseResult } from './diff';
import type { ProviderId } from './provider';
import type { SubagentMode, ToolCallInfo, ToolCallPresentation, ToolProviderPayload } from './tools';

/** Fork origin reference: identifies the source session and checkpoint. */
export interface ForkSource {
  sessionId: string;
  resumeAt: string;
}

/** View type identifier for Obsidian. */
export const VIEW_TYPE_CLAUDIAN = 'oh-my-claudian-view';

/** Root class used to identify Oh My Claudian-owned view DOM. */
export const OH_MY_CLAUDIAN_ROOT_CLASS = 'oh-my-claudian-root';

/** Supported image media types for attachments. */
export type ImageMediaType = 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';

/** Image attachment metadata. */
export interface ImageAttachment {
  id: string;
  name: string;
  mediaType: ImageMediaType;
  /** Base64 encoded image data - single source of truth. */
  data: string;
  width?: number;
  height?: number;
  size: number;
  source: 'file' | 'paste' | 'drop';
}

export interface ExecutionInputCurrentNoteSnapshot {
  path: string;
  content?: string;
}

export interface ExecutionInputCursorSnapshot {
  beforeCursor: string;
  afterCursor: string;
  isInbetween: boolean;
  line: number;
  column: number;
}

export interface ExecutionInputEditorSnapshot {
  notePath: string;
  mode: 'selection' | 'cursor' | 'none';
  selectedText?: string;
  cursorContext?: ExecutionInputCursorSnapshot;
  lineCount?: number;
  startLine?: number;
}

export interface ExecutionInputBrowserSnapshot {
  source: string;
  selectedText: string;
  title?: string;
  url?: string;
}

export interface ExecutionInputCanvasSnapshot {
  canvasPath: string;
  nodeIds: string[];
}

export interface ExecutionInputContextSnapshot {
  currentNote?: ExecutionInputCurrentNoteSnapshot;
  editorSelection?: ExecutionInputEditorSnapshot | null;
  browserSelection?: ExecutionInputBrowserSnapshot | null;
  canvasSelection?: ExecutionInputCanvasSnapshot | null;
  contextFiles?: readonly string[];
  externalContextPaths?: readonly string[];
}

/** Canonical feature-owned input, before provider-native prompt formatting. */
export interface ExecutionInputSnapshot {
  schemaVersion: 1;
  canonicalText: string;
  context?: ExecutionInputContextSnapshot;
}

export const CONVERSATION_TASK_SCHEMA_VERSION = 1 as const;

export type ConversationTaskStatus = 'execute' | 'review' | 'done';

/** Claudian-owned task lifecycle metadata attached to one conversation. */
export interface ConversationTask {
  schemaVersion: typeof CONVERSATION_TASK_SCHEMA_VERSION;
  status: ConversationTaskStatus;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  summaryNotePath?: string;
}

export interface CitationEntry {
  path: string;
  lineStart: number;
  lineEnd: number;
  note: string;
}

export interface CitationGroup {
  kind: 'memory';
  entries: CitationEntry[];
}

/** Content block for preserving streaming order in messages. */
export type ContentBlock = (
  | { type: 'text'; content: string }
  | { type: 'tool_use'; toolId: string }
  | { type: 'thinking'; content: string; durationSeconds?: number }
  | { type: 'subagent'; subagentId: string; mode?: SubagentMode }
  | { type: 'citations'; citations: CitationGroup }
  | { type: 'task_notification'; content: string }
  | { type: 'stop_hook'; content: string }
  | { type: 'context_compacted' }
) & {
  /** Stable Claudian transcript identity; absent on provider-sourced legacy blocks. */
  id?: string;
};

/** Authoritative main-agent output across a completed turn, including reasoning. */
export interface TurnStats {
  outputTokens: number;
  /** Total elapsed turn time, including tools and waits. */
  durationMs: number;
}

/** Chat message with content, tool calls, and attachments. */
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Display-only content (e.g., "/tests" when content is the expanded prompt). */
  displayContent?: string;
  timestamp: number;
  /** Assistant completion time; absent until the response finishes. */
  completedAt?: number;
  /** Native provider turn identity. */
  turnId?: string;
  /** Provider-triggered response without a new user request. */
  isAutomaticResponse?: boolean;
  toolCalls?: ToolCallInfo[];
  contentBlocks?: ContentBlock[];
  currentNote?: string;
  images?: ImageAttachment[];
  /** Canonical submitted input correlated from Oh My Claudian-owned persistence. */
  executionInput?: ExecutionInputSnapshot;
  /** True if this message represents a user interrupt (from SDK storage). */
  isInterrupt?: boolean;
  /** True if this message is rebuilt context sent to SDK on session reset (should be hidden). */
  isRebuiltContext?: boolean;
  /** Provider-generated continuation input that remains part of the current user turn. */
  isProviderContinuation?: boolean;
  /** Duration in seconds from user send to response completion. */
  durationSeconds?: number;
  /** Model label selected for this turn, captured when execution starts. */
  modelName?: string;
  turnStats?: TurnStats;
  /** Flavor word used for duration display (e.g., "Baked", "Cooked"). */
  durationFlavorWord?: string;
  /** Provider-native user message identifier used for rewind. */
  userMessageId?: string;
  /** Provider-native assistant message identifier used for rewind/fork checkpoints. */
  assistantMessageId?: string;
  /** Provider-projected sibling prompt IDs for inline conversation-tree navigation. */
  treeBranches?: readonly string[];
}

export function isCanonicalUserMessage(message: ChatMessage): boolean {
  return message.role === 'user'
    && !message.isInterrupt
    && !message.isRebuiltContext
    && !message.isProviderContinuation;
}

/** Claudian-owned display metadata correlated with a provider transcript turn. */
export interface ConversationTurnModel {
  modelName: string;
  userTurnOrdinal: number;
  inputDigest?: string;
  userMessageId?: string;
  assistantMessageId?: string;
}

/** Persisted conversation with messages and session state. */
/** Lineage of a conversation created from another conversation. Older records omit it. */
export interface ConversationOrigin {
  kind: 'session' | 'fork' | 'subagent';
  sourceConversationId?: string;
  /** One-based canonical prompt position for an inline edit. Absent for explicit forks. */
  editTurn?: number;
}

/** Per-conversation choices. Missing values follow current defaults until saved. */
export interface ConversationSelections {
  /** Reasoning effort or thinking budget for the conversation's selected model. */
  selectedReasoning?: string;
  selectedPermissionMode?: string;
  /** Service tier preference for this conversation. */
  selectedServiceTier?: string;
}

export interface Conversation extends ConversationSelections {
  id: string;
  providerId: ProviderId;
  title: string;
  createdAt: number;
  /** Timestamp of the most recent user or agent conversation activity. */
  lastActivityAt: number;
  sessionId: string | null;
  /** Optional lineage; absence means a regular user-started conversation. */
  origin?: ConversationOrigin;
  /** Conversation-owned model selection. Missing values are migrated lazily. */
  selectedModel?: string;
  /** Historical turn labels, independent of the current model selection. */
  turnModels?: ConversationTurnModel[];
  /** Opaque provider-owned state bag (session tracking, fork metadata, etc.). */
  providerState?: Record<string, unknown>;
  /** Claudian-owned task metadata; provider state never belongs here. */
  task?: ConversationTask;
  /** Read-only native locator retained solely for historical model recovery. */
  modelRecoverySource?: ConversationModelRecoverySource;
  messages: ChatMessage[];
  currentNote?: string;
  /** Whether the conversation is pinned in History. */
  isPinned?: boolean;
  /** Manual reading reminder, independent of runtime attention. */
  isUnread?: boolean;
  /** Whether the session is archived and hidden from active session lists. */
  isArchived?: boolean;
  /** Session-specific external context paths (directories with full access). Resets on new session. */
  externalContextPaths?: string[];
  /** Context window usage information. */
  usage?: UsageInfo;
  /** Status of AI title generation. */
  titleGenerationStatus?: 'pending' | 'success' | 'failed';
  /** UI-enabled MCP servers for this session (context-saving servers activated via selector). */
  enabledMcpServers?: string[];
  /** Assistant checkpoint identifier for resumeAtMessageId after rewind. */
  resumeAtMessageId?: string;
}

export const CONVERSATION_UPDATE_FIELDS = [
  'title', 'lastActivityAt', 'sessionId', 'selectedModel',
  'selectedReasoning', 'selectedPermissionMode', 'selectedServiceTier',
  'providerState', 'task',
  'messages', 'currentNote', 'externalContextPaths', 'usage', 'titleGenerationStatus',
  'enabledMcpServers', 'resumeAtMessageId',
] as const satisfies readonly (keyof Conversation)[];

export type ConversationUpdate = Partial<Pick<Conversation, typeof CONVERSATION_UPDATE_FIELDS[number]>>;

/** Native session locator that must never make an invalidated session resumable. */
export interface ConversationModelRecoverySource {
  sessionId: string | null;
  providerState?: Record<string, unknown>;
  resumeAtMessageId?: string;
}

/** Lightweight conversation metadata for the history dropdown. */
export interface ConversationMeta {
  id: string;
  providerId: ProviderId;
  /** Conversation-owned model selection, projected without hydrating history. */
  selectedModel?: string;
  title: string;
  createdAt: number;
  /** Timestamp of the most recent user or agent conversation activity. */
  lastActivityAt: number;
  messageCount: number;
  preview: string;
  /** An edit fork that has not yet received its replacement prompt. */
  pendingEdit?: boolean;
  /** Optional lineage mirrored from the conversation record. */
  origin?: ConversationOrigin;
  /** Vault-relative path of the note linked to this session. */
  currentNote?: string;
  /** Whether the conversation is pinned in History. */
  isPinned?: boolean;
  /** Manual reading reminder, independent of runtime attention. */
  isUnread?: boolean;
  /** Whether the session is archived and hidden from active session lists. */
  isArchived?: boolean;
  /** Status of AI title generation. */
  titleGenerationStatus?: 'pending' | 'success' | 'failed';
}

/**
 * Session metadata overlay for provider-native storage.
 * The provider handles message storage; this stores UI-only state.
 */
export interface SessionMetadata extends ConversationSelections {
  id: string;
  providerId?: ProviderId;
  title: string;
  titleGenerationStatus?: 'pending' | 'success' | 'failed';
  createdAt: number;
  lastActivityAt: number;
  /** Session ID used for provider resume (may be cleared when invalidated). */
  sessionId?: string | null;
  /** Conversation-owned model selection. */
  selectedModel?: string;
  /** Historical turn labels, independent of the current model selection. */
  turnModels?: ConversationTurnModel[];
  /** Opaque provider-owned state bag. */
  providerState?: Record<string, unknown>;
  /** Claudian-owned task metadata. */
  task?: ConversationTask;
  /** Read-only native locator retained solely for historical model recovery. */
  modelRecoverySource?: ConversationModelRecoverySource;
  /** Optional lineage; absence means a regular user-started conversation. */
  origin?: ConversationOrigin;
  currentNote?: string;
  isPinned?: boolean;
  /** Manual reading reminder, independent of runtime attention. */
  isUnread?: boolean;
  isArchived?: boolean;
  externalContextPaths?: string[];
  enabledMcpServers?: string[];
  usage?: UsageInfo;
  /** Assistant checkpoint identifier for resumeAtMessageId after rewind. */
  resumeAtMessageId?: string;
}

/**
 * Normalized stream chunk emitted by the active provider runtime.
 *
 * All providers must emit: text, tool_use, tool_result, error, done, usage.
 * Provider-specific behavior must be normalized before reaching this contract.
 * Providers may keep provider-native turn metadata internally and expose it via
 * runtime methods instead of encoding it as stream-control chunks.
 */
export type StreamChunk =
  | { type: 'user_message_start'; content: string; itemId?: string }
  | { type: 'assistant_message_start'; itemId?: string }
  | { type: 'text'; content: string }
  | { type: 'thinking'; content: string }
  | { type: 'citations'; citations: CitationGroup }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: Record<string, unknown>;
      presentation?: ToolCallPresentation;
      providerPayload?: ToolProviderPayload;
    }
  | {
      type: 'tool_result';
      id: string;
      content: string;
      isError?: boolean;
      isBlocked?: boolean;
      exitCode?: number;
      outcomeUnknown?: boolean;
      toolUseResult?: SDKToolUseResult;
    }
  | { type: 'tool_output'; id: string; content: string; continuesInBackground?: boolean; replace?: boolean }
  | {
      type: 'error';
      content: string;
      code?: 'provider_session_missing';
      providerSessionId?: string;
    }
  | { type: 'notice'; content: string; level?: 'info' | 'warning' }
  | { type: 'done' }
  | { type: 'usage'; usage: UsageInfo; sessionId?: string | null }
  | { type: 'context_compacted' }
  | { type: 'task_notification'; content: string }
  | { type: 'stop_hook'; content: string }
  | { type: 'subagent_tool_use'; subagentId: string; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'subagent_tool_result';
      subagentId: string;
      id: string;
      content: string;
      isError?: boolean;
      isBlocked?: boolean;
      toolUseResult?: SDKToolUseResult;
    };

/**
 * Context window usage information.
 *
 * `contextTokens` is the provider-computed total token count in the context window.
 * Claude sets it to `inputTokens + cacheCreationInputTokens + cacheReadInputTokens`;
 * other providers should set it to their equivalent total.
 *
 * Cache token fields are optional — only providers with prompt caching (Claude)
 * populate them. Feature code should use `contextTokens` for display, not recompute
 * from the cache breakdown.
 */
export interface UsageInfo {
  model?: string;
  /** Actual model served by the provider runtime, when it differs from `model`. */
  runtimeModel?: string;
  inputTokens: number;
  /** Prompt caching: tokens used to create cache entries. Claude-specific; 0 if omitted. */
  cacheCreationInputTokens?: number;
  /** Prompt caching: tokens read from cache. Claude-specific; 0 if omitted. */
  cacheReadInputTokens?: number;
  contextWindow: number;
  /** True when `contextWindow` came from provider runtime data or an explicit limit instead of a local heuristic. */
  contextWindowIsAuthoritative?: boolean;
  /** True when this is an on-demand provider context-usage snapshot, not a streamed estimate. */
  contextUsageSnapshot?: boolean;
  /** Model/capacity defaults only; the token count has not been measured by the provider. */
  contextUsageIsProvisional?: boolean;
  /** Compaction invalidated the last measurement. Ignore token counts until a new report arrives. */
  contextPendingAfterCompaction?: boolean;
  contextTokens: number;
  percentage: number;
}
