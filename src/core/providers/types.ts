import type { FileEditEvidence } from '@/core/obsidian/FileEditVault';
import type { SDKToolUseResult } from '@/core/types';

import type { CursorContext } from '../../utils/editor';
import type { ConversationInputRecord } from '../bootstrap/ConversationInputLedgerStorage';
import type { SharedAppStorage } from '../bootstrap/storage';
import type {
  ProviderExecutionBackend,
  ProviderExecutionTransitionScope,
} from '../execution';
import type { McpServerManager } from '../mcp/McpServerManager';
import type { SkillMigrationService } from '../skills/SkillMigration';
import type { VaultFileAdapter } from '../storage/VaultFileAdapter';
import type {
  AgentDefinition,
  AskUserAnswers,
  AuxiliaryContinuityReset,
  ChatMessage,
  Conversation,
  InstructionRefineResult,
  ManagedMcpServer,
  PluginInfo,
  SessionMetadata,
  SlashCommand,
  SubagentInfo,
  ToolCallInfo,
  UsageInfo,
} from '../types';
import type { ProviderId } from '../types/provider';
import type { AccountQuotaService } from './AccountQuota';
import type { ProviderCliSettingsProjection } from './cli/CachedProviderCliResolver';
import type { ProviderCliLifecycleAdapter } from './cli/ProviderCliLifecycle';
import type { ProviderCommandCatalog } from './commands/ProviderCommandCatalog';
import type { ProviderCommandDiscoveryResult } from './commands/ProviderCommandDiscoveryResult';
import type { ProviderVaultEntryRepository } from './commands/ProviderVaultEntryRepository';
import type { PermissionModePolicy } from './permissionModes';
import type { ProviderDiagnosticCollector } from './ProviderDiagnostics';
import type { ProviderHost } from './ProviderHost';

export type { ProviderId } from '../types/provider';

export interface ProviderCapabilities {
  providerId: ProviderId;
  supportsNativeHistory: boolean;
  /** Can execute auxiliary work without saving native conversation history. */
  supportsEphemeralSessions?: boolean;
  supportsPlanMode: boolean;
  supportsRewind: boolean;
  supportsUnansweredPromptWithdrawal?: boolean;
  rewindConversationOnly?: boolean;
  supportsFastCommand?: boolean;
  supportsApprovalCommand?: boolean;
  supportsAccountQuota?: boolean;
  supportsCompactCommand?: boolean;
  supportsFork: boolean;
  /**
   * True enables settled checkpoints during a turn. False also blocks the legacy
   * /side fallback. Omitted keeps existing side-chat behavior for unverified providers.
   */
  supportsForkDuringTurn?: boolean;
  supportsConversationBranches?: boolean;
  supportsResponseThroughput?: boolean;
  supportsEphemeralFork?: boolean;
  forkMode?: 'checkpoint' | 'full-session';
  supportsProviderCommands: boolean;
  supportsImageAttachments: boolean;
  supportsInstructionMode: boolean;
  supportsMcpTools: boolean;
  supportsTurnSteer?: boolean;
  reasoningControl: 'effort' | 'token-budget' | 'none';
  planPathPrefix?: string;
}

export const DEFAULT_CHAT_PROVIDER_ID = 'claude' as const satisfies ProviderId;

/** Provider-native question replies are sent as user input and may be hidden in the chat UI. */
export interface ProviderQuestionReply {
  content: string;
  displayContent: string;
}

/**
 * Chat-facing provider registration.
 *
 * This is intentionally limited to application-facing services.
 * Shared bootstrap (defaults, storage) is in `src/core/bootstrap/`.
 * Provider-owned workspace services (CLI resolution, commands, agents,
 * MCP, settings tabs) live behind `src/providers/<id>/app/`.
 * Settings-only services that need a vault adapter but no initialized
 * workspace belong here so they cannot disrupt live provider sessions.
 */
export interface ProviderRegistration {
  /** Runtime names in preference order, including provider-specific namespaces. */
  officialSkillCommands?: (name: string) => string[];
  /** Available synchronously during invalidation, without reading user config or starting a CLI. */
  officialSkillRoot?: '.agents/skills' | '.claude/skills';
  getUserSkillLocations?: (environment: NodeJS.ProcessEnv, cwd?: string) => Promise<{
    userRoots: string[];
    disabled?: string[];
  }>;
  cliLifecycle?: ProviderCliLifecycleAdapter;
  displayName: string;
  settingsTabLabel?: string;
  blankTabOrder: number;
  isEnabled: (settings: Record<string, unknown>) => boolean;
  setEnabled?: (settings: Record<string, unknown>, enabled: boolean) => void;
  capabilities: ProviderCapabilities;
  /** Undefined permits local observation. Null rejects inconsistent native evidence. */
  readFileEditEvidence?: (input: Record<string, unknown>, result: SDKToolUseResult) => FileEditEvidence | null | undefined;
  getConversationCapabilities?: (providerState?: Record<string, unknown>) => ProviderCapabilities;
  environmentKeyPatterns?: RegExp[];
  projectCliInputs(settings: Record<string, unknown>): ProviderCliSettingsProjection;
  modelPolicy: ProviderModelPolicy;
  chatUIConfig: ProviderChatUIConfig;
  settingsReconciler: ProviderSettingsReconciler;
  createExecutionBackend: (plugin: ProviderHost) => ProviderExecutionBackend;
  createSubagentHistoryService?: (plugin: ProviderHost) => ProviderSubagentHistoryService;
  resolveTitleGenerationModel?: (plugin: ProviderHost) => string | undefined;
  historyService: ProviderConversationHistoryService;
  taskResultInterpreter: ProviderTaskResultInterpreter;
  subagentAdapter?: ProviderSubagentAdapter;
  formatQuestionReply?: (tool: ToolCallInfo, answers: AskUserAnswers) => ProviderQuestionReply | null;
  collectDiagnostics?: ProviderDiagnosticCollector;
  createSkillMigrationService?: (files: VaultFileAdapter) => SkillMigrationService | null;
}

export interface ProviderModule extends ProviderRegistration {
  id: ProviderId;
  settingsStorage: ProviderSettingsStorageAdapter;
  workspace: ProviderWorkspaceRegistration;
}

export interface ProviderSettingsStorageAdapter {
  hostScopedFields?: string[];
  legacyTopLevelFields?: string[];
  runtimeOnlyFields?: string[];
  normalizeStored(
    target: Record<string, unknown>,
    stored: Record<string, unknown>,
  ): boolean;
}

export type ProviderEnvironmentSessionPolicy = 'invalidate' | 'reload';

export interface ProviderSettingsReconciler {
  /** Defaults to `invalidate` for backward compatibility. */
  environmentSessionPolicy?: ProviderEnvironmentSessionPolicy;

  handleEnvironmentChange?(settings: Record<string, unknown>): boolean;

  invalidateConversationSessions(conversations: Conversation[]): Conversation[];

  reconcileModelWithEnvironment(
    settings: Record<string, unknown>,
    conversations: Conversation[],
  ): { changed: boolean; invalidatedConversations: Conversation[] };

  normalizeModelVariantSettings(settings: Record<string, unknown>): boolean;
}

// ---------------------------------------------------------------------------
// App-level service interfaces
// ---------------------------------------------------------------------------

/** Tab manager state persisted across restarts. */
export interface AppTabManagerState {
  openTabs: Array<{ tabId: string; conversationId: string | null; draftModel?: string | null }>;
  activeTabId: string | null;
  expandedTitleTabIds?: string[];
}

/** Provider-neutral session metadata storage. */
export interface SessionMetadataListOptions {
  /** Receives successful reads incrementally. Batches may follow completion order. */
  onBatch?: (metadata: SessionMetadata[]) => void;
  batchSize?: number;
}

export interface SessionMetadataScanResult {
  metadata: SessionMetadata[];
  /** False when any metadata directory or listed metadata file could not be read. */
  complete: boolean;
  /** Files that were read successfully but did not contain valid session metadata. */
  invalidMetadataCount: number;
}

// ---------------------------------------------------------------------------
// Provider-owned workspace sub-interfaces
//
// These remain here as standalone types so app-level settings/chat code can
// depend on stable provider workspace contracts without importing concrete
// provider implementations. They are NOT part of the shared bootstrap storage
// contract (`SharedAppStorage`).
// ---------------------------------------------------------------------------

export interface AppMcpStorage {
  load(): Promise<ManagedMcpServer[]>;
  save(servers: ManagedMcpServer[]): Promise<void>;
  tryParseClipboardConfig?(text: string): unknown;
}

export interface AppCommandStorage {
  save(command: SlashCommand): Promise<void>;
  delete(name: string): Promise<void>;
}

export interface AppSkillStorage {
  save(skill: SlashCommand): Promise<void>;
  delete(name: string): Promise<void>;
}

export interface AppAgentStorage {
  load(agent: AgentDefinition): Promise<AgentDefinition | null>;
  save(agent: AgentDefinition): Promise<void>;
  delete(agent: AgentDefinition): Promise<void>;
}

export type AgentMentionSource = AgentDefinition['source'];

export interface AgentMentionProvider {
  ensureLoaded?(): Promise<void>;
  isLoaded?(): boolean;
  searchAgents(query: string): Array<{
    id: string;
    name: string;
    description?: string;
    source: AgentMentionSource;
  }>;
}

/** Provider plugin manager interface consumed by the app layer. */
export interface AppPluginManager {
  loadPlugins(): Promise<void>;
  getPlugins(): PluginInfo[];
  hasPlugins(): boolean;
  hasEnabledPlugins(): boolean;
  getEnabledCount(): number;
  getPluginsKey(): string;
  togglePlugin(pluginId: string): Promise<void>;
  enablePlugin(pluginId: string): Promise<void>;
  disablePlugin(pluginId: string): Promise<void>;
}

/** Provider agent manager interface consumed by the app layer. */
export interface AppAgentManager extends AgentMentionProvider {
  loadAgents(): Promise<void>;
  getAvailableAgents(): AgentDefinition[];
  getAgentById(id: string): AgentDefinition | undefined;
  searchAgents(query: string): AgentDefinition[];
  setBuiltinAgentNames(names: string[]): void;
}

// ---------------------------------------------------------------------------
// Provider-owned chat UI configuration
// ---------------------------------------------------------------------------

/** Option for model, reasoning, or other UI selectors. */
export interface ProviderUIOption {
  value: string;
  label: string;
  description?: string;
  /** Provider that owns this option when options from multiple providers are mixed. */
  providerId?: ProviderId;
  /** Optional group label for visual separators in dropdowns. */
  group?: string;
  /** Per-option icon override (e.g. when mixing providers in a single dropdown). */
  providerIcon?: ProviderIconSvg;
}

export interface ProviderPathIconSvg {
  kind?: 'path';
  viewBox: string;
  path: string;
  /** Optional branded fill; otherwise the icon inherits its current text color. */
  fill?: string;
}

export interface ProviderSvgPathChild {
  tag: 'path';
  attributes: Record<string, string>;
}

export interface ProviderSvgGroupChild {
  tag: 'g';
  attributes: Record<string, string>;
  children: ProviderSvgPathChild[];
}

export interface ProviderSvgImageChild {
  tag: 'image';
  attributes: Record<string, string>;
}

export type ProviderSvgChild = ProviderSvgGroupChild | ProviderSvgPathChild | ProviderSvgImageChild;

export interface ProviderCompositeIconSvg {
  kind: 'composite';
  viewBox: string;
  children: ProviderSvgChild[];
}

/** SVG icon descriptor for provider branding in selectors and headers. */
export type ProviderIconSvg = ProviderPathIconSvg | ProviderCompositeIconSvg;

/** Extended option with token count for budget-based reasoning controls. */
export interface ProviderReasoningOption extends ProviderUIOption {
  /** A reversible mode outside the ordered effort slider. */
  effortStyle?: 'infinity';
  tokens?: number;
}

/** Provider-owned modes used to build the shared menu when no full option list is supplied. */
export interface ProviderPermissionModeToggleConfig {
  /** Extra native mode IDs accepted by settings projection beyond the compact toggle values. */
  values?: string[];
  inactiveValue: string;
  inactiveLabel: string;
  inactiveDescription?: string;
  inactiveIcon?: string;
  activeValue: string;
  activeLabel: string;
  activeDescription?: string;
  activeIcon?: string;
  activeIsDangerous?: boolean;
  planValue?: string;
  planLabel?: string;
  planDescription?: string;
  planIcon?: string;
}

/** Provider-owned option rendered in the chat permission-mode menu. */
export interface ProviderPermissionModeOption extends ProviderUIOption {
  /** Obsidian/Lucide icon name describing the mode. */
  icon?: string;
  /** Marks modes that require the provider's plan-mode capability. */
  isPlanMode?: boolean;
  /** Marks modes that bypass permission checks and need stronger visual caution. */
  isDangerous?: boolean;
}

/** Provider-reported service-tier choices and the resolved selection. */
export interface ProviderServiceTierToggleConfig {
  /** Choices in menu order; the first is the standard tier, which turns acceleration off. */
  options: ProviderUIOption[];
  /** The option the provider will use for the next request. */
  selectedValue: string;
  /** The option `/fast` switches to from the standard tier; null when the provider has no Fast tier. */
  fastValue: string | null;
}

export interface ProviderModeSelectorConfig {
  activeValue?: string;
  label: string;
  options: ProviderUIOption[];
  value: string;
}

export interface ProviderModelRules {
  /**
   * Model options for the selector dropdown. Provider extracts what it needs from the settings bag.
   * The shared selector renders this array in reverse display order, so return options in
   * reverse of the intended top-to-bottom order.
   */
  getModelOptions(settings: Record<string, unknown>): ProviderUIOption[];

  /** Semantic default model, independent from selector display order. */
  getDefaultModel?(settings: Record<string, unknown>): string | null;

  /** Whether this provider owns the given model id. */
  ownsModel(model: string, settings: Record<string, unknown>): boolean;

  /** Whether the model uses adaptive reasoning (effort levels vs token budgets). */
  isAdaptiveReasoningModel(model: string, settings: Record<string, unknown>): boolean;

  /** Reasoning options for the current model (effort levels if adaptive, budgets otherwise). */
  getReasoningOptions(model: string, settings: Record<string, unknown>): ProviderReasoningOption[];

  /** Default reasoning value for the model. */
  getDefaultReasoningValue(model: string, settings: Record<string, unknown>): string;

  /** Whether this is a built-in (default) model vs custom/env model. */
  isDefaultModel(model: string): boolean;

  /** Apply model change side effects to settings (defaults, tracking). */
  applyModelDefaults(model: string, settings: unknown): void;

  /** Track provider-owned metadata when the global title-generation model changes. */
  applyTitleGenerationModelSelection?(model: string, settings: unknown): void;

  /** Apply model-scoped defaults to an ephemeral conversation settings projection. */
  applyModelProjectionDefaults?(model: string, settings: unknown): void;

  /** Normalize model variant based on visibility flags. Provider extracts what it needs from the settings bag. */
  normalizeModelVariant(model: string, settings: Record<string, unknown>): string;

  /** Canonicalize an alias to a current option without applying provider fallback policy. */
  normalizeAvailableModelSelection?(
    model: string,
    settings: Record<string, unknown>,
  ): string;

  /** Extract custom model IDs from parsed environment variables. Used for per-model context limit UI. */
  getCustomModelIds(envVars: Record<string, string>): Set<string>;

  /** Optional provider-owned mapping back into the shared permission-mode contract. */
  resolvePermissionMode?(settings: Record<string, unknown>): string | null;
}

export interface ProviderModelPolicy extends ProviderModelRules {
  getPermissionPolicy(settings: Record<string, unknown>): PermissionModePolicy | null;
  getServiceTierPolicy(settings: Record<string, unknown>): { defaultValue?: string; selectedValue: string } | null;
}

/** Synchronous UI projection owned by the provider and backed by provider-owned metadata. */
export interface ProviderChatUIConfig extends ProviderModelRules {
  /** Render reasoning as a transient live status instead of expandable transcript blocks. */
  thinkingPresentation?: 'expandable' | 'status';
  /** Native slash entry for returning from Plan to the prior normal interaction mode. */
  planExitSlashCommand?: 'default';

  /** Optional provider-owned context snapshot for a restored conversation without usage data. */
  getInitialUsage?(model: string, settings: Record<string, unknown>): UsageInfo | null;

  /** Context window size in tokens. */
  getContextWindowSize(
    model: string,
    customLimits?: Record<string, number>,
    settings?: Record<string, unknown>,
  ): number;

  /** Optional provider hook to discover model-scoped metadata after a model is selected. */
  prepareModelMetadata?(
    model: string,
    settings: Record<string, unknown>,
    context: { plugin: ProviderHost },
  ): Promise<void>;

  /** Optional hook when the toolbar changes a reasoning selection. */
  applyReasoningSelection?(model: string, value: string, settings: unknown): void;

  /** Optional permission-mode toggle descriptor. Return null when the provider exposes no permission toggle UI. */
  getPermissionModeToggle?(): ProviderPermissionModeToggleConfig | null;

  /** Optional provider-owned presentation of the selected chat permission mode. */
  resolvePermissionModeOption?(settings: Record<string, unknown>): string | null;

  /** Optional provider-owned permission menu options. Omitted options hide the menu; choices are never inferred from the toggle descriptor. */
  getPermissionModeOptions?(settings: Record<string, unknown>): ProviderPermissionModeOption[];

  /** Optional hook when the toolbar changes permission mode. */
  applyPermissionMode?(value: string, settings: unknown): void;

  /** Optional service-tier toggle descriptor. Return null when the provider exposes no fast/standard UI. */
  getServiceTierToggle?(settings: Record<string, unknown>): ProviderServiceTierToggleConfig | null;

  /** Optional provider-owned mode selector descriptor. */
  getModeSelector?(settings: Record<string, unknown>): ProviderModeSelectorConfig | null;

  /** Optional hook when the toolbar changes a provider-owned mode selection. */
  applyModeSelection?(value: string, settings: unknown): void;

  /** Whether the provider enables the shared bang-bash input mode. */
  isBangBashEnabled?(settings: Record<string, unknown>): boolean;

  /** SVG icon for the provider (shown next to model names in selectors). */
  getProviderIcon?(): ProviderIconSvg | null;
}

// ---------------------------------------------------------------------------
// Provider-owned boundary services
// ---------------------------------------------------------------------------

export interface ProviderTransitionOwnerContext {
  signal?: AbortSignal;
  providerTransitionOwner?: boolean;
}

export interface ProviderCliResolutionContext extends ProviderTransitionOwnerContext {
  executionTarget?: unknown;
}

export interface ProviderCliResolver {
  resolveFromInputs(
    inputs: ProviderCliSettingsProjection,
    context?: ProviderCliResolutionContext,
  ): string | null | Promise<string | null>;
  reset(): void;
}

export interface ProviderCommandLoaderContext {
  allowIsolatedMetadataCreation: boolean;
  conversation: Conversation | null;
  externalContextPaths: string[];
  plugin: ProviderHost;
  readyCommandSnapshot?: readonly SlashCommand[];
  /** Cancels provider-owned discovery work when its consumer is invalidated. */
  signal?: AbortSignal;
}

export interface ProviderCommandLoader {
  /** Evicts provider-owned workspace metadata before an explicit discovery retry. */
  invalidate?(): void;
  /**
   * Returns a provider-owned, non-secret identity for inputs that affect command discovery.
   * Raw settings, environment values, session state, and external paths must not be included.
   */
  getCacheFingerprint(settings: Record<string, unknown>): string;
  isAvailable(settings: Record<string, unknown>): boolean;
  loadCommands(
    context: ProviderCommandLoaderContext,
  ): Promise<ProviderCommandDiscoveryResult<SlashCommand>>;
}

export type ProviderTabWarmupMode = 'none' | 'commands' | 'execution';

export type ProviderTabWarmupLifecycleState = 'provisional' | 'cold' | 'warm' | 'closing';

export interface ProviderTabWarmupContext {
  coordinatorState: 'absent' | 'idle' | 'active' | 'stale';
  conversation: Conversation | null;
  externalContextPaths: string[];
  hasResumableNativeSeed: boolean;
  plugin: ProviderHost;
  tab: {
    conversationId: string | null;
    draftModel: string | null;
    lifecycleState: ProviderTabWarmupLifecycleState;
    providerId: ProviderId;
  };
}

export interface ProviderTabWarmupPolicy {
  resolveMode(context: ProviderTabWarmupContext): ProviderTabWarmupMode;
}

export interface ProviderWorkspaceServices {
  accountQuota?: Pick<AccountQuotaService, 'read'>;
  commandCatalog?: ProviderCommandCatalog | null;
  vaultCommandRepository?: ProviderVaultEntryRepository | null;
  agentMentionProvider?: AgentMentionProvider | null;
  cliResolver?: ProviderCliResolver | null;
  commandLoader?: ProviderCommandLoader | null;
  tabWarmupPolicy?: ProviderTabWarmupPolicy | null;
  mcpServerManager?: McpServerManager | null;
  settingsTabRenderer?: ProviderSettingsTabRenderer | null;
  sessionArchive?: ProviderSessionArchive | null;
  /** Lists native sessions for explicit import into Claudian. */
  listNativeSessions?(signal?: AbortSignal): Promise<readonly ProviderNativeSession[]>;
  refreshAgentMentions?(context?: ProviderTransitionOwnerContext): Promise<void>;
  refreshModelCatalog?(
    context?: ProviderTransitionOwnerContext,
  ): Promise<ProviderModelCatalogRefreshResult>;
  prepareSettings?(): Promise<void>;
  dispose?(): Promise<void> | void;
}

export interface ProviderNativeSession {
  sessionId: string;
  selectedModel?: string;
  title?: string;
  updatedAt?: string;
}

export interface ProviderSessionArchiveChange {
  conversation: Conversation;
  isArchived: boolean;
}

/** Explicit provider-native archive operation; application archive state stays authoritative. */
export interface ProviderSessionArchive {
  setSessionsArchived(changes: readonly ProviderSessionArchiveChange[]): Promise<void>;
}

export interface ProviderModelCatalogRefreshResult {
  /** Whether runtime catalog or persisted selection state changed. */
  changed: boolean;
  diagnostics?: string;
  /** Whether the provider-owned refresh persisted selection settings. */
  persistedSettingsChanged?: boolean;
}

export interface ProviderSettingsTabRendererContext {
  plugin: ProviderHost;
  renderHiddenProviderCommandSetting(
    container: HTMLElement,
    providerId: ProviderId,
    copy: { name: string; desc: string; placeholder: string },
  ): void;
  /** Publish provider model-option changes to every settings and chat consumer. */
  notifyProviderModelOptionsChanged(providerId: ProviderId): void;
  renderCustomContextLimits(container: HTMLElement, providerId: ProviderId): void;
}

export interface ProviderSettingsTabRenderer {
  render(container: HTMLElement, context: ProviderSettingsTabRendererContext): void;
}

export interface ProviderWorkspaceInitContext {
  plugin: ProviderHost;
  storage: SharedAppStorage;
  vaultAdapter: VaultFileAdapter;
  transitionScope: ProviderExecutionTransitionScope;
}

export interface ProviderWorkspaceRegistration<
  TServices extends ProviderWorkspaceServices = ProviderWorkspaceServices,
> {
  /** Lets callers skip initializing providers without native archive support. */
  providesSessionArchive?: boolean;
  /** Allows native session discovery to initialize lazily from the resume picker. */
  providesNativeSessionList?: boolean;
  initialize(context: ProviderWorkspaceInitContext): Promise<TServices>;
}

export interface ProviderConversationHistoryService {
  /** Match accepted inputs when native history intentionally omits attachment bytes. */
  matchesLossyUserInput?(message: ChatMessage, record: ConversationInputRecord): boolean;
  /** Whether this conversation still references native history worth model recovery. */
  hasConversationModelRecoverySource?(conversation: Conversation): boolean;
  /**
   * Recovers a stable provider-owned model selection from native history.
   * Implementations must not require the model to remain in the current catalog.
   */
  recoverConversationModelSelection?(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null>;
  /** Recovers a missing provider-native session reference before history hydration. */
  recoverConversationSessionReference?(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<boolean>;
  /**
   * Reports whether the provider-native session needed to resume a persisted
   * conversation is still available. Providers that cannot distinguish a
   * missing session from an inaccessible history store should return unknown.
   */
  getConversationSessionAvailability?(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<ProviderConversationSessionAvailability>;
  /** Clears stale resume state so relocated provider history can rebuild natively. */
  prepareRelocatedConversationSession?(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<boolean>;
  /** Decides whether a confirmed missing resume session makes the whole record disposable. */
  resolveMissingConversationSession?(
    conversation: Conversation,
    vaultPath: string | null,
    missingProviderSessionId?: string,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<'delete' | 'reset' | 'preserve'>;
  /** Requests a retry or refresh when a provider-owned history projection is incomplete or stale. */
  needsConversationHistoryHydration?(
    conversation: Conversation,
    options?: { projectionOnly?: boolean },
  ): boolean;
  /**
   * Reads an opaque revision for the live native history without starting a provider session. Callers only
   * compare revisions for equality; a change is history written outside the caller's turn.
   */
  readNativeHistoryRevision?(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null>;
  hydrateConversationHistory(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void>;
  resolveSessionIdForConversation(conversation: Conversation | null): string | null;
  /** Allows an unsent branch to fork from its inherited history without claiming the source session. */
  resolveForkSourceSessionId?(conversation: Conversation | null): string | null;
  isPendingForkConversation(conversation: Conversation): boolean;
  /** Builds opaque provider state for a forked conversation. */
  buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** Projects provider state for persistence without mutating live state or native history. */
  buildPersistedProviderState?(
    conversation: Conversation,
    options?: {
      preserveProviderState?: boolean;
      getNativeHistory?: () => { vaultPath: string | null; pathContext?: ProviderHistoryPathContext };
    },
  ): Record<string, unknown> | undefined;
}

export interface ProviderSubagentHistoryRequest {
  providerSessionId: string;
  subagentId: string;
  vaultPath: string;
}

/** Provider-owned transcript recovery kept separate from live execution. */
export interface ProviderSubagentHistoryService {
  loadToolCalls(request: ProviderSubagentHistoryRequest): Promise<ToolCallInfo[]>;
  loadFinalResult(request: ProviderSubagentHistoryRequest): Promise<string | null>;
  /**
   * Loads the full read-only transcript of a subagent as chat messages, or
   * null when the provider cannot replay it (missing file or unsupported).
   */
  loadConversation?(request: ProviderSubagentHistoryRequest): Promise<ChatMessage[] | null>;
}

export interface ProviderHistoryPathContext {
  environment: NodeJS.ProcessEnv;
  hostPlatform?: NodeJS.Platform;
  settings?: Record<string, unknown>;
  vaultPath?: string | null;
}

export type ProviderConversationSessionAvailability =
  | 'available'
  | 'relocated'
  | 'missing'
  | 'unknown';

export type ProviderTaskTerminalStatus = Extract<ToolCallInfo['status'], 'completed' | 'error'>;

export interface ProviderTaskResultInterpreter {
  hasAsyncLaunchMarker(toolUseResult: unknown): boolean;
  extractAgentId(toolUseResult: unknown): string | null;
  extractStructuredResult(toolUseResult: unknown): string | null;
  resolveTerminalStatus(
    toolUseResult: unknown,
    fallbackStatus: ProviderTaskTerminalStatus,
  ): ProviderTaskTerminalStatus;
  extractTagValue(payload: string, tagName: string): string | null;
}

export interface ProviderSubagentLaunchResult {
  agentId?: string;
  nickname?: string;
}

export interface ProviderSubagentWaitStatus {
  completed?: string;
  error?: string;
  failed?: string;
}

export interface ProviderSubagentWaitResult {
  statuses: Record<string, ProviderSubagentWaitStatus>;
  timedOut: boolean;
}

export interface ProviderManagedSubagentAdapter {
  protocol: 'managed-agent';
  isOutputTool(name: string): boolean;
  isSpawnTool(name: string): boolean;
}

export interface ProviderSubagentLifecycleAdapter {
  protocol: 'lifecycle';
  isHiddenTool(name: string): boolean;
  isToolCallFullyOwned(
    toolCall: ToolCallInfo,
    agentIdToSpawnId: ReadonlyMap<string, string>,
  ): boolean;
  isSpawnTool(name: string): boolean;
  isWaitTool(name: string): boolean;
  isCloseTool(name: string): boolean;
  resolveSpawnToolIds(
    waitToolCall: ToolCallInfo,
    agentIdToSpawnId: ReadonlyMap<string, string>,
  ): string[];
  buildSubagentInfo(
    spawnToolCall: ToolCallInfo,
    siblingToolCalls?: ToolCallInfo[],
  ): SubagentInfo;
  extractSpawnResult(
    raw: string | undefined,
    toolCall?: ToolCallInfo,
  ): ProviderSubagentLaunchResult;
  extractWaitResult(
    raw: string | undefined,
    toolCall?: ToolCallInfo,
  ): ProviderSubagentWaitResult;
}

export type ProviderSubagentAdapter =
  | ProviderManagedSubagentAdapter
  | ProviderSubagentLifecycleAdapter;

// ---------------------------------------------------------------------------
// Auxiliary service contracts
// ---------------------------------------------------------------------------

// -- Title generation --

export type TitleGenerationResult =
  | { success: true; title: string }
  | { success: false; error: string };

export type TitleGenerationCallback = (
  conversationId: string,
  result: TitleGenerationResult
) => Promise<void>;

export interface TitleGenerationService {
  canGenerate?(): boolean;
  generateTitle(
    conversationId: string,
    userMessage: string,
    callback: TitleGenerationCallback
  ): Promise<void>;
  cancel(): void;
}

// -- Instruction refinement --

export type RefineProgressCallback = (update: InstructionRefineResult) => void;

export interface InstructionRefineService {
  setModelOverride?(model?: string): void;
  resetConversation(): void;
  refineInstruction(
    rawInstruction: string,
    existingInstructions: string,
    onProgress?: RefineProgressCallback
  ): Promise<InstructionRefineResult>;
  continueConversation(
    message: string,
    onProgress?: RefineProgressCallback
  ): Promise<InstructionRefineResult>;
  cancel(): void;
}

// -- Inline edit --

export type InlineEditMode = 'selection' | 'cursor';

export interface InlineEditSelectionRequest {
  mode: 'selection';
  instruction: string;
  notePath: string;
  selectedText: string;
  startLine?: number;
  lineCount?: number;
  contextFiles?: string[];
}

export interface InlineEditCursorRequest {
  mode: 'cursor';
  instruction: string;
  notePath: string;
  cursorContext: CursorContext;
  contextFiles?: string[];
}

export type InlineEditRequest = InlineEditSelectionRequest | InlineEditCursorRequest;

export interface InlineEditOutcome {
  success: boolean;
  resetRequired?: false;
  editedText?: string;
  insertedText?: string;
  clarification?: string;
  error?: string;
}

export type InlineEditResult = InlineEditOutcome | AuxiliaryContinuityReset;

export interface InlineEditService {
  setModelOverride?(model?: string): void;
  resetConversation(): void;
  editText(request: InlineEditRequest): Promise<InlineEditResult>;
  continueConversation(message: string, contextFiles?: string[]): Promise<InlineEditResult>;
  cancel(): void;
}
