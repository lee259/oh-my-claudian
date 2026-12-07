// Local protocol subset for Codex app-server stdio JSON-RPC.
// Field names match the wire format (camelCase).
// Validated against the generated codex-cli 0.144.5 schema on 2026-07-16.

// ---------------------------------------------------------------------------
// JSON-RPC base
// ---------------------------------------------------------------------------

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

// ---------------------------------------------------------------------------
// Initialize
// ---------------------------------------------------------------------------

export interface InitializeParams {
  clientInfo: { name: string; version: string };
  capabilities: { experimentalApi?: boolean };
}

export interface InitializeResult {
  userAgent: string;
  codexHome?: string;
  platformFamily: string;
  platformOs: string;
}

// ---------------------------------------------------------------------------
// Thread
// ---------------------------------------------------------------------------

export interface Thread {
  id: string;
  preview: string;
  historyMode?: 'legacy' | 'paginated';
  ephemeral: boolean;
  path: string;
  cwd: string;
  cliVersion: string;
  status: ThreadStatus;
  turns: Turn[];
  createdAt: number;
  updatedAt: number;
  name: string | null;
  modelProvider: string;
  source: string;
  agentNickname: string | null;
  agentRole: string | null;
  gitInfo: GitInfo | null;
}

export interface ThreadStatus {
  type: 'idle' | 'active' | 'systemError' | 'notLoaded';
  activeFlags?: string[];
}

export interface GitInfo {
  sha: string;
  branch: string;
  originUrl: string;
}

export interface Turn {
  id: string;
  items: ThreadItem[];
  status: 'inProgress' | 'completed' | 'failed' | 'interrupted';
  error: TurnError | null;
  durationMs?: number | null;
}

export interface TurnError {
  message: string;
  codexErrorInfo: string | Record<string, unknown>;
  additionalDetails: string | null;
}

// ---------------------------------------------------------------------------
// Thread items
// ---------------------------------------------------------------------------

export type ThreadItem =
  | UserMessageItem
  | AgentMessageItem
  | PlanItem
  | ReasoningItem
  | CommandExecutionItem
  | FileChangeItem
  | ImageViewItem
  | WebSearchItem
  | SubAgentActivityItem
  | CollabAgentToolCallItem
  | McpToolCallItem
  | DynamicToolCallItem
  | ContextCompactionItem
  | HookPromptItem;

export interface UserMessageItem {
  type: 'userMessage';
  id: string;
  content: UserInput[];
}

export interface AgentMessageItem {
  type: 'agentMessage';
  id: string;
  text: string;
  phase: string | null;
  memoryCitation: CodexMemoryCitation | null;
  delivery?: 'async' | 'sync';
  questions?: Array<Record<string, unknown>>;
}

export interface CodexMemoryCitation {
  entries: CodexMemoryCitationEntry[];
  threadIds: string[];
}

export interface CodexMemoryCitationEntry {
  path: string;
  lineStart: number;
  lineEnd: number;
  note: string;
}

export interface PlanItem {
  type: 'plan';
  id: string;
  text: string;
}

export interface ReasoningItem {
  type: 'reasoning';
  id: string;
  summary: string[];
  content: string[];
}

export interface CommandExecutionItem {
  type: 'commandExecution';
  id: string;
  command: string;
  cwd: string;
  processId: string;
  source: string;
  status: string;
  commandActions: CommandAction[];
  aggregatedOutput: string | null;
  exitCode: number | null;
  durationMs: number | null;
}

export interface CommandAction {
  type: string;
  command: string;
  path?: string;
  query?: string;
}

export interface FileChangeItem {
  type: 'fileChange';
  id: string;
  changes: FileChangeEntry[];
  status?: string;
}

export interface FileChangeEntry {
  path: string;
  type?: string;
  kind?: string | { type?: string; move_path?: string | null };
  diff?: string;
}

export interface FileChangePatchUpdatedNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  changes: FileChangeEntry[];
}

export interface ImageViewItem {
  type: 'imageView';
  id: string;
  path: string;
}

export interface WebSearchItem {
  type: 'webSearch';
  id: string;
  query?: string;
  queries?: string[];
  url?: string;
  pattern?: string;
  action?: {
    type?: string;
    query?: string;
    queries?: string[];
    url?: string;
    pattern?: string;
  };
  results?: unknown[] | null;
  status?: string;
}

export interface SubAgentActivityItem {
  type: 'subAgentActivity';
  id: string;
  kind: 'started' | 'interacted' | 'interrupted' | 'completed';
  agentThreadId: string;
  agentPath: string;
}

export interface CollabAgentToolCallItem {
  type: 'collabAgentToolCall';
  id: string;
  tool: string;
  status?: string;
  senderThreadId?: string;
  receiverThreadIds?: string[];
  prompt?: string | null;
  arguments?: Record<string, unknown>;
  result?: unknown;
}

export interface McpToolCallItem {
  type: 'mcpToolCall';
  id: string;
  server: string;
  tool: string;
  status?: string;
  arguments?: Record<string, unknown>;
  result?: { content?: Array<{ type?: string; text?: string }> } | null;
  error?: { message: string } | string | null;
  durationMs?: number | null;
}

export interface DynamicToolCallItem {
  type: 'dynamicToolCall';
  id: string;
  namespace?: string | null;
  tool: string;
  arguments: unknown;
  status: 'inProgress' | 'completed' | 'failed';
  contentItems?: DynamicToolCallOutputContentItem[] | null;
  success?: boolean | null;
  durationMs?: number | null;
}

export interface HookPromptItem {
  type: 'hookPrompt';
  id: string;
  fragments: Array<{ text: string; hookRunId: string }>;
}

export interface ContextCompactionItem {
  type: 'contextCompaction';
  id: string;
}

// ---------------------------------------------------------------------------
// User input
// ---------------------------------------------------------------------------

export interface TextInput {
  type: 'text';
  text: string;
  text_elements?: unknown[];
}

export interface LocalImageInput {
  type: 'localImage';
  path: string;
}

export interface SkillInput {
  type: 'skill';
  name: string;
  path: string;
}

export interface MentionInput {
  type: 'mention';
  name: string;
  path: string;
}

export type UserInput = TextInput | LocalImageInput | SkillInput | MentionInput;

// ---------------------------------------------------------------------------
// skills/list
// ---------------------------------------------------------------------------

export type SkillScope = 'user' | 'repo' | 'system' | 'admin';

export interface SkillInterface {
  displayName?: string;
  shortDescription?: string;
}

export interface SkillMetadata {
  name: string;
  description: string;
  shortDescription?: string;
  interface?: SkillInterface;
  path: string;
  scope: SkillScope;
  enabled: boolean;
}

export interface SkillErrorInfo {
  path: string;
  message: string;
}

export interface SkillsListEntry {
  cwd: string;
  skills: SkillMetadata[];
  errors: SkillErrorInfo[];
}

export interface SkillsListParams {
  cwds?: string[];
  forceReload?: boolean;
  perCwdExtraUserRoots?: Array<{
    cwd: string;
    extraUserRoots: string[];
  }> | null;
}

export interface SkillsListResult {
  data: SkillsListEntry[];
}

// ---------------------------------------------------------------------------
// model/list
// ---------------------------------------------------------------------------

export interface ModelReasoningEffortOption {
  reasoningEffort: string;
  description: string;
}

export interface ModelServiceTier {
  id: string;
  name: string;
  description: string;
}

export interface AppServerModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: ModelReasoningEffortOption[];
  defaultReasoningEffort: string;
  inputModalities?: Array<'text' | 'image'>;
  supportsPersonality?: boolean;
  serviceTiers?: ModelServiceTier[];
  defaultServiceTier?: string | null;
  isDefault: boolean;
}

export interface ModelListResult {
  data: AppServerModel[];
  nextCursor?: string | null;
}

// ---------------------------------------------------------------------------
// config/read
// ---------------------------------------------------------------------------

export interface ConfigReadParams {
  cwd?: string | null;
  includeLayers?: boolean;
}

export interface ConfigReadResult {
  config: {
    sandbox_workspace_write?: {
      writable_roots?: string[];
      network_access?: boolean;
      exclude_tmpdir_env_var?: boolean;
      exclude_slash_tmp?: boolean;
    } | null;
  };
}

// ---------------------------------------------------------------------------
// thread/start
// ---------------------------------------------------------------------------

export interface ThreadStartParams {
  model?: string;
  cwd?: string;
  approvalPolicy?: string;
  sandbox?: string;
  serviceTier?: string | null;
  baseInstructions?: string;
  experimentalRawEvents?: boolean;
  ephemeral?: boolean;
  persistExtendedHistory?: boolean;
  sandboxPolicy?: SandboxPolicy;
  dynamicTools?: LegacyDynamicToolSpec[];
}

export interface DynamicToolFunctionSpec {
  type: 'function';
  name: string;
  description: string;
  inputSchema: unknown;
  deferLoading?: boolean;
}

/**
 * Flat dynamic-tool request shape accepted by Codex before explicit namespace
 * specs and retained as a backwards-compatible input by current app servers.
 */
export interface LegacyDynamicToolSpec {
  namespace?: string | null;
  name: string;
  description: string;
  inputSchema: unknown;
  deferLoading?: boolean;
}

export interface DynamicToolCallParams {
  threadId: string;
  turnId: string;
  callId: string;
  namespace?: string | null;
  tool: string;
  arguments: unknown;
}

export type DynamicToolCallOutputContentItem =
  | { type: 'inputText'; text: string }
  | { type: 'inputImage'; imageUrl: string };

export interface DynamicToolCallResponse {
  success: boolean;
  contentItems: DynamicToolCallOutputContentItem[];
}

export interface ThreadStartResult {
  thread: Thread;
  model: string;
  modelProvider: string;
  serviceTier: string | null;
  cwd: string;
  approvalPolicy: string;
  approvalsReviewer: string;
  sandbox: SandboxPolicy;
  reasoningEffort: string;
}

export interface ThreadReadResult {
  thread: Thread;
}

export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | {
    type: 'workspaceWrite';
    writableRoots: string[];
    readOnlyAccess: { type: string };
    networkAccess: boolean;
    excludeTmpdirEnvVar: boolean;
    excludeSlashTmp: boolean;
  }
  | {
    type: 'readOnly';
    access: { type: string };
    networkAccess: boolean;
  }
  | {
    type: 'externalSandbox';
    networkAccess: string;
  };

// ---------------------------------------------------------------------------
// thread/resume
// ---------------------------------------------------------------------------

export interface ThreadResumeParams {
  threadId: string;
  model?: string;
  approvalPolicy?: string;
  sandbox?: string;
  serviceTier?: string | null;
  baseInstructions?: string;
  experimentalRawEvents?: boolean;
  persistExtendedHistory?: boolean;
}

export type ThreadResumeResult = ThreadStartResult;

export interface ThreadTurnsListResult {
  data: Turn[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// thread/fork
// ---------------------------------------------------------------------------

export interface ThreadForkParams {
  threadId: string;
  lastTurnId?: string;
}

export type ThreadForkResult = ThreadStartResult;

// ---------------------------------------------------------------------------
// thread/revert (codex-cli 0.163.0 experimental schema, 2026-10-19)
// ---------------------------------------------------------------------------

export interface ThreadRevertParams {
  threadId: string;
  beforeTurnId: string;
}

export interface ThreadRevertResult {
  thread: Thread;
}

// ---------------------------------------------------------------------------
// thread/rollback
// ---------------------------------------------------------------------------

export interface ThreadRollbackParams {
  threadId: string;
  numTurns: number;
}

export interface ThreadRollbackResult {
  thread: Thread;
}

// ---------------------------------------------------------------------------
// thread/compact/start
// ---------------------------------------------------------------------------

export interface ThreadCompactStartParams {
  threadId: string;
}

export type ThreadCompactStartResult = Record<string, never>;

// ---------------------------------------------------------------------------
// turn/start
// ---------------------------------------------------------------------------

export interface CollaborationModeSettings {
  model: string;
  reasoning_effort: string | null;
  developer_instructions: string | null;
}

export interface CollaborationMode {
  mode: 'plan' | 'default';
  settings: CollaborationModeSettings;
}

export interface TurnStartParams {
  threadId: string;
  input: UserInput[];
  cwd?: string;
  approvalPolicy?: string;
  approvalsReviewer?: string;
  model?: string;
  serviceTier?: string | null;
  effort?: string;
  summary?: 'auto' | 'concise' | 'detailed' | 'none';
  sandboxPolicy?: SandboxPolicy | null;
  personality?: string;
  outputSchema?: unknown;
  collaborationMode?: CollaborationMode;
}

export interface TurnStartResult {
  turn: Turn;
}

// ---------------------------------------------------------------------------
// turn/steer
// ---------------------------------------------------------------------------

export interface TurnSteerParams {
  threadId: string;
  input: UserInput[];
  expectedTurnId: string;
}

export interface TurnSteerResult {
  turnId: string;
}

// ---------------------------------------------------------------------------
// turn/interrupt
// ---------------------------------------------------------------------------

export interface TurnInterruptParams {
  threadId: string;
  turnId: string;
}

// ---------------------------------------------------------------------------
// Server notifications
// ---------------------------------------------------------------------------

export interface ThreadStartedNotification {
  thread: Thread;
}

export interface ThreadStatusChangedNotification {
  threadId: string;
  status: ThreadStatus;
}

export interface TurnStartedNotification {
  threadId: string;
  turn: Turn;
}

export interface TurnCompletedNotification {
  threadId: string;
  turn: Turn;
}

export interface ItemStartedNotification {
  item: ThreadItem;
  threadId: string;
  turnId: string;
}

export interface ItemCompletedNotification {
  item: ThreadItem;
  threadId: string;
  turnId: string;
}

// -- Automatic approval review (item/autoApprovalReview/*) -------------------

export type GuardianReviewAction =
  | { type: 'command'; source: 'shell' | 'unifiedExec'; command: string; cwd: string }
  | { type: 'execve'; source: 'shell' | 'unifiedExec'; program: string; argv: string[]; cwd: string }
  | { type: 'writeStdin'; approvalId: string; processId: string; stdin: string; cwd: string }
  | { type: 'applyPatch'; cwd: string; files: string[] }
  | { type: 'networkAccess'; target: string; host: string; protocol: 'http' | 'https' | 'socks5Tcp' | 'socks5Udp'; port: number }
  | { type: 'mcpToolCall'; server: string; toolName: string; connectorId: string | null; connectorName: string | null; toolTitle: string | null }
  | { type: 'requestPermissions'; reason: string | null; permissions: RequestPermissionProfile };

export interface GuardianReviewStarted {
  threadId: string;
  turnId: string;
  /** Review timestamps first appeared in Codex 0.130. */
  startedAtMs?: number;
  reviewId: string;
  targetItemId: string | null;
  action: GuardianReviewAction;
  review: {
    status: 'inProgress' | 'approved' | 'denied' | 'timedOut' | 'aborted';
    riskLevel: 'low' | 'medium' | 'high' | 'critical' | null;
    userAuthorization: 'unknown' | 'low' | 'medium' | 'high' | null;
    rationale: string | null;
  };
}

export interface GuardianReviewCompleted extends GuardianReviewStarted {
  completedAtMs?: number;
  decisionSource: 'agent';
}

export interface AgentMessageDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export interface TokenUsage {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface TokenUsageUpdatedNotification {
  threadId: string;
  turnId: string;
  tokenUsage: {
    total: TokenUsage;
    last: TokenUsage;
    modelContextWindow: number;
  };
}

export interface PlanStep {
  step: string;
  status: string;
}

export interface TurnPlanUpdatedNotification {
  threadId: string;
  turnId: string;
  explanation: string | null;
  plan: PlanStep[];
}

export interface ErrorNotification {
  error: TurnError;
  willRetry: boolean;
  threadId: string;
  turnId: string;
}

export interface ReasoningSummaryPartAddedNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  summaryIndex: number;
}

export interface ReasoningSummaryTextDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  summaryIndex: number;
  delta: string;
}

export interface ReasoningTextDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  contentIndex: number;
  delta: string;
}

export interface PlanDeltaNotification {
  threadId: string;
  turnId: string;
  itemId: string;
  delta: string;
}

export type RequestId = string | number;

export interface ServerRequestResolvedNotification {
  threadId: string;
  requestId: RequestId;
}

// ---------------------------------------------------------------------------
// Server requests (require client response)
// ---------------------------------------------------------------------------

// -- Command execution approval (item/commandExecution/requestApproval) ------

export interface CommandApprovalRequest {
  threadId: string;
  turnId: string;
  itemId: string;
  command: string | null;
  cwd: string | null;
  reason?: string | null;
  commandActions?: CommandAction[] | null;
  approvalId?: string | null;
  networkApprovalContext?: {
    host: string;
    protocol: string;
  } | null;
  additionalPermissions?: AdditionalPermissionProfile | null;
  skillMetadata?: { pathToSkillsMd: string } | null;
  proposedExecpolicyAmendment?: string[] | null;
  proposedNetworkPolicyAmendments?: Array<{
    host: string;
    action: 'allow' | 'deny';
  }> | null;
  availableDecisions?: CommandExecutionApprovalDecision[] | null;
}

export type CommandExecutionApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: { host: string; action: 'allow' | 'deny' } } }
  | 'decline'
  | 'cancel';

export interface CommandExecutionApprovalResponse {
  decision: CommandExecutionApprovalDecision;
}

// -- File change approval (item/fileChange/requestApproval) ------------------

export interface FileChangeApprovalRequest {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}

export type FileChangeApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  | 'decline'
  | 'cancel';

export interface FileChangeApprovalResponse {
  decision: FileChangeApprovalDecision;
}

// -- Permissions approval (item/permissions/requestApproval) -----------------

export interface AdditionalFileSystemPermissions {
  read?: string[] | null;
  write?: string[] | null;
}

export interface AdditionalNetworkPermissions {
  enabled?: boolean | null;
}

export interface AdditionalPermissionProfile {
  fileSystem?: AdditionalFileSystemPermissions | null;
  network?: AdditionalNetworkPermissions | null;
  macos?: Record<string, unknown> | null;
}

export interface RequestPermissionProfile {
  fileSystem?: AdditionalFileSystemPermissions | null;
  network?: AdditionalNetworkPermissions | null;
}

export interface GrantedPermissionProfile {
  fileSystem?: AdditionalFileSystemPermissions | null;
  network?: AdditionalNetworkPermissions | null;
}

export type PermissionGrantScope = 'turn' | 'session';

export interface PermissionsApprovalRequest {
  threadId: string;
  turnId: string;
  itemId: string;
  permissions: RequestPermissionProfile;
  reason?: string | null;
}

export interface PermissionsApprovalResponse {
  permissions: GrantedPermissionProfile;
  scope?: PermissionGrantScope;
  strictAutoReview?: boolean;
}

// -- Tool request user input (item/tool/requestUserInput) --------------------

export interface UserInputQuestionOption {
  label: string;
  description: string;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  options: UserInputQuestionOption[] | null;
  isOther: boolean;
  isSecret: boolean;
}

export interface UserInputRequest {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: UserInputQuestion[];
}

export interface UserInputResponse {
  answers: Record<string, { answers: string[] }>;
}

// -- MCP elicitation requests -----------------------------------------------

export interface McpElicitationRequest {
  threadId: string;
  turnId: string;
  serverName: string;
  message: string;
  mode?: 'form' | 'url';
  requestedSchema?: Record<string, unknown> | null;
}

export type McpElicitationResponse =
  | { action: 'accept'; content: Record<string, unknown> }
  | { action: 'decline' | 'cancel' };
