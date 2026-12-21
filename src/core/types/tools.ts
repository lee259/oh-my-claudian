import type { DiffLine, DiffStats } from './diff';

/** Diff data for Write/Edit tool operations (pre-computed from SDK structuredPatch). */
export interface ToolDiffData {
  filePath: string;
  diffLines: DiffLine[];
  stats: DiffStats;
}

/** Parsed option for AskUserQuestion tool. */
export interface AskUserQuestionOption {
  label: string;
  description: string;
  value?: string;
}

/** Parsed question for AskUserQuestion tool. */
export interface AskUserQuestionItem {
  detail?: string;
  question: string;
  id?: string;
  header: string;
  options: AskUserQuestionOption[];
  multiSelect: boolean;
  isOther?: boolean;
  isSecret?: boolean;
}

/** User-provided answers keyed by question text or stable question id. */
export type AskUserAnswers = Record<string, string | string[]>;

/** Provider-owned fields for lossless per-tool replay and persistence. */
export interface ToolProviderPayload {
  rawInput?: unknown;
  rawName?: string;
  rawOutput?: unknown;
}

/** Provider-supplied tool presentation. Execution identity stays in `ToolCallInfo.name`. */
export interface ToolCallPresentation {
  name: string;
  summary?: string;
  /** Output that accompanies other work and contributes no additional activity. */
  countsAsActivity?: false;
}

/** Image data returned by a provider tool. */
export type ToolResultImage =
  | { kind: 'file'; path: string; alt?: string }
  | { kind: 'data'; mediaType: string; data: string; alt?: string };

export type ToolExplorationAction =
  | { type: 'read'; path: string }
  | { type: 'search'; path?: string; query?: string };

/** Tool call tracking with status and result. */
export interface ToolCallInfo {
  id: string;
  name: string;
  input: Record<string, unknown>;
  presentation?: ToolCallPresentation;
  status: 'running' | 'completed' | 'error' | 'blocked' | 'cancelled' | 'unknown';
  /** Shell exit status reported by the provider for command tools. */
  exitCode?: number;
  /** Provider-confirmed read and search activity for a command that only explored files. */
  exploration?: { reads: number; searches: number; actions?: readonly ToolExplorationAction[] };
  /** Provider reported work that may continue independently of the current turn. */
  continuesInBackground?: boolean;
  /** Provider-recorded elapsed execution time in milliseconds. */
  durationMs?: number;
  /** Local observation times for live tool execution. */
  startedAt?: number;
  completedAt?: number;
  result?: string;
  /** Provider-declared result presentation; plain results must not be parsed as numbered output. */
  resultFormat?: 'plain';
  resultImages?: ToolResultImage[];
  providerPayload?: ToolProviderPayload;
  isExpanded?: boolean;
  diffData?: ToolDiffData;
  resolvedAnswers?: AskUserAnswers;
  /** Live async question state; history replay never opens an input prompt. */
  questionStatus?: 'pending' | 'expired';
  subagent?: SubagentInfo;
}

/** Provider-neutral summary of work that is currently executing. */
export interface ToolActivitySubagentInfo {
  taskToolId: string;
  agentId?: string;
  description: string;
  status?: AsyncSubagentStatus;
}

export interface ToolActivityInfo {
  id: string;
  name: string;
  summary?: string;
  kind?: 'tool' | 'agent';
  subagent?: ToolActivitySubagentInfo;
}

export type ExitPlanModeDecision =
  | { type: 'approve' }
  | { type: 'approve-new-session'; planContent: string }
  | { type: 'feedback'; text: string }
  | { type: 'abandon' };

export interface ExitPlanModePresentationOptions {
  allowAbandon?: boolean;
  allowNewSession?: boolean;
  approveLabel?: string;
  dismissOnEscape?: boolean;
  feedbackLabel?: string;
  shiftTabDecision?: 'abandon';
}

export type ExitPlanModeCallback = (
  input: Record<string, unknown>,
  signal?: AbortSignal,
  presentation?: ExitPlanModePresentationOptions,
) => Promise<ExitPlanModeDecision | null>;

/** Subagent execution mode: sync (nested tools) or async (background). */
export type SubagentMode = 'sync' | 'async';

/** Async subagent lifecycle states. */
export type AsyncSubagentStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'error'
  | 'orphaned';

/** Subagent (Agent tool) tracking for sync and async modes. */
export interface SubagentInfo {
  id: string;
  /** Identifies updates reconstructed from provider-native child-session events. */
  lifecycleSource?: 'session';
  description: string;
  prompt?: string;
  mode?: SubagentMode;
  isExpanded: boolean;
  result?: string;
  status: 'running' | 'completed' | 'error';
  toolCalls: ToolCallInfo[];
  asyncStatus?: AsyncSubagentStatus;
  agentId?: string;
  outputToolId?: string;
  startedAt?: number;
  completedAt?: number;
}

/** Ephemeral progress snapshot reported for a running subagent. */
export interface SubagentProgress {
  toolCallId: string;
  summary?: string;
  lastToolName?: string;
  toolUses?: number;
  totalTokens?: number;
  durationMs?: number;
}
