import type { ProviderId } from '../providers/types';

export type HiddenProviderCommands = Record<string, string[]>;

export interface ApprovalSelectionDecision {
  type: 'select-option';
  value: string;
}

/** User decision from the approval modal. */
export type ApprovalDecision =
  | 'allow'
  | 'allow-always'
  | 'deny'
  | 'cancel'
  | ApprovalSelectionDecision;

/** Saved environment variable configuration. */
export interface EnvSnippet {
  id: string;
  name: string;
  description: string;
  envVars: string;
  scope?: EnvironmentScope;
  contextLimits?: Record<string, number>;  // Optional: context limits for custom models
  modelAliases?: Record<string, string>;   // Optional: display aliases for custom models
}

/** Source of a slash command. */
export type SlashCommandSource = 'builtin' | 'user' | 'plugin' | 'sdk';

/** Slash command configuration shared by the UI, storage, and runtime boundary. */
export interface SlashCommand {
  id: string;
  name: string;                // Command name used after / (e.g., "review-code")
  description?: string;        // Optional description shown in dropdown
  argumentHint?: string;       // Placeholder text for arguments (e.g., "[file] [focus]")
  allowedTools?: string[];     // Restrict tools when command is used
  model?: string;              // Optional provider-specific model override
  content: string;             // Prompt template with placeholders
  source?: SlashCommandSource; // Origin of the command (builtin, user, plugin, sdk)
  kind?: 'command' | 'skill';  // Explicit type — replaces id-prefix heuristic
  // Provider-owned command metadata that the UI preserves and round-trips.
  disableModelInvocation?: boolean;  // Disable model invocation for this skill
  userInvocable?: boolean;           // Whether user can invoke this skill directly
  context?: 'fork';                  // Subagent execution mode
  agent?: string;                    // Subagent type when context='fork'
  hooks?: Record<string, unknown>;   // Pass-through to SDK
  /** Original file header and filename-derived identity for lossless vault edits. */
  sourceFrontmatter?: { name: string; header: string };
}

/** Keyboard navigation settings for vim-style scrolling. */
export interface KeyboardNavigationSettings {
  scrollUpKey: string;         // Key to scroll up when focused on messages (default: 'w')
  scrollDownKey: string;       // Key to scroll down when focused on messages (default: 's')
  focusInputKey: string;       // Key to focus input (default: 'i', like vim insert mode)
}

export const CHAT_VIEW_PLACEMENTS = [
  'right-sidebar',
  'left-sidebar',
  'main-tab',
] as const;

/** Workspace location used when opening the Oh My Claudian chat view. */
export type ChatViewPlacement = typeof CHAT_VIEW_PLACEMENTS[number];

/** Forced provider transition invalidated a parked auxiliary continuation. */
export interface AuxiliaryContinuityReset {
  success: false;
  resetRequired: true;
  error: string;
  refinedInstruction?: never;
  editedText?: never;
  insertedText?: never;
  clarification?: never;
}

/** Ordinary result from an instruction refinement agent query. */
export interface InstructionRefineOutcome {
  success: boolean;
  resetRequired?: false;
  refinedInstruction?: string;  // The refined instruction text
  clarification?: string;       // Agent's clarifying question (if any)
  error?: string;               // Error message (if failed)
}

export type InstructionRefineResult =
  | InstructionRefineOutcome
  | AuxiliaryContinuityReset;

/** Permission mode for tool execution. */
export type PermissionMode = 'yolo' | 'plan' | 'normal';

/** Scope for environment variable storage and snippets. */
export type EnvironmentScope = 'shared' | `provider:${string}`;

/** Opaque device-keyed CLI paths for per-device configuration. */
export type HostnameCliPaths = Record<string, string>;
export type HostnameCLIPaths = HostnameCliPaths;

/** Opaque provider-owned settings bags keyed by provider id. */
export type ProviderConfigMap = Partial<Record<string, Record<string, unknown>>>;

/** Provider-qualified model explicitly selected in chat and used to seed future tabs. */
export interface StoredChatModelSelection {
  providerId: string;
  model: string;
}

/**
 * Application settings stored in .claudian/claudian-settings.json.
 *
 * Provider-specific fields (model, thinkingBudget, effortLevel, serviceTier, etc.) use
 * `string` here.  The active provider casts internally when it needs
 * narrower types.
 */
export interface ClaudianSettings {
  // User preferences
  userName: string;

  // Security
  permissionMode: PermissionMode;

  // Model & thinking (provider interprets values)
  model: string;
  thinkingBudget: string;
  effortLevel: string;
  serviceTier: string;
  enableAutoTitleGeneration: boolean;
  titleGenerationLocale: string;
  titleGenerationModel: string;

  // Content settings
  excludedTags: string[];
  autoAttachFocusedNote: boolean;
  mediaFolder: string;
  systemPrompt: string;
  useClaudianSystemPrompt: boolean;
  persistentExternalContextPaths: string[];

  // Environment
  sharedEnvironmentVariables: string;
  envSnippets: EnvSnippet[];
  customContextLimits: Record<string, number>;
  customModelAliases: Record<string, string>;

  // UI settings
  keyboardNavigation: KeyboardNavigationSettings;
  requireCommandOrControlEnterToSend: boolean;

  // Internationalization
  locale: string;

  // Provider-owned settings
  providerConfigs: ProviderConfigMap;
  providerAdditionalArguments?: Partial<Record<ProviderId, string>>;

  // Provider selection
  settingsProvider: string;  // ProviderId — which provider's model/effort/budget is projected to top-level fields
  lastSelectedChatModel: StoredChatModelSelection | null;
  /** Provider-qualified favorites; unavailable models remain stored but are not selectable. */
  favoriteModels?: StoredChatModelSelection[];
  savedProviderModel: Partial<Record<string, string>>;
  savedProviderEffort: Partial<Record<string, string>>;
  savedProviderServiceTier: Partial<Record<string, string>>;
  savedProviderThinkingBudget: Partial<Record<string, string>>;
  savedProviderPermissionMode: Partial<Record<string, string>>;

  // Internal lifecycle state. Entries remain until all affected session metadata is durable.
  pendingProviderSessionInvalidations: Partial<Record<string, number>>;

  // State (provider-specific, round-tripped opaquely)
  lastCustomModel?: string;

  // UI preferences
  enableZenMode?: boolean;
  enableUnfocusedNotifications?: boolean;
  zenHistoryHeight?: number | null;
  accessibleColors?: boolean;
  zenModePosition?: { x: number; y: number } | null;
  maxWarmAgentProcesses: number;
  providerDiagnosticLogsEnabled: boolean;
  providerDiagnosticLogDirectory: string;
  enableAutoScroll: boolean;
  /** Opt in to following past the prompt. Older settings retain the prompt limit. */
  followReplyToEnd?: boolean;
  showTabTitlesByDefault: boolean;
  /** Chat text size as a percentage of the note font size. */
  chatFontScale?: number;
  deferMathRenderingDuringStreaming: boolean;
  expandFileEditsByDefault: boolean;
  chatViewPlacement: ChatViewPlacement;
  sessionAutoArchiveAfter: SessionAutoArchiveAfter;

  // Provider command visibility
  hiddenProviderCommands: HiddenProviderCommands;

  // Allow provider-specific extension fields
  [key: string]: unknown;
}

/** Idle duration before closed, unpinned sessions may be archived automatically. */
export type SessionAutoArchiveAfter = 'off' | '7d' | '14d' | '30d';
