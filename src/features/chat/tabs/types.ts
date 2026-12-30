import type { Component, WorkspaceLeaf } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

import type { ProviderCommandDropdownConfig } from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderCommandDiscoveryController } from '../../../core/providers/commands/ProviderCommandDiscoveryStore';
import type { ProviderCommandEntry } from '../../../core/providers/commands/ProviderCommandEntry';
import type { InstructionRefineService, ProviderId, TitleGenerationService } from '../../../core/providers/types';
import type { Conversation } from '../../../core/types';
import type { SlashCommandDropdown } from '../../../shared/components/SlashCommandDropdown';
import type { PreactRoot } from '../../../shared/ui/PreactRoot';
import type { BrowserSelectionController } from '../controllers/BrowserSelectionController';
import type { CanvasSelectionController } from '../controllers/CanvasSelectionController';
import type { ConversationController } from '../controllers/ConversationController';
import type { InputController } from '../controllers/InputController';
import type { NavigationController } from '../controllers/NavigationController';
import type { SelectionController } from '../controllers/SelectionController';
import type { StreamController } from '../controllers/StreamController';
import type { ChatExecutionCoordinator } from '../execution/ChatExecutionCoordinator';
import type { MessageRenderer } from '../rendering/MessageRenderer';
import type { WelcomeHomeOptions } from '../rendering/WelcomeRenderer';
import type { SubagentManager } from '../services/SubagentManager';
import type { ConversationRuntime } from '../sessions/ConversationRuntime';
import type { ChatState } from '../state/ChatState';
import type { QuotedMessage, TabAttention, TabReviewOutcome } from '../state/types';
import type { BangBashModeManager } from '../ui/BangBashModeManager';
import type { ChangedFilesPanel } from '../ui/ChangedFilesPanel';
import type { ComposerContextTray } from '../ui/ComposerContextTray';
import type { ComposerQuotesPanel } from '../ui/ComposerQuotesPanel';
import type { FileContextManager } from '../ui/FileContext';
import type { ImageContextManager } from '../ui/ImageContext';
import type {
  ContextUsageMeter,
  ExternalContextSelector,
  McpServerSelector,
  ModelSelector,
  ModeSelector,
  PermissionModeMenuHandle,
  ServiceTierToggle,
  ThinkingBudgetSelector,
} from '../ui/InputToolbar';
import type { InstructionModeManager } from '../ui/InstructionModeManager';
import type { NavigationSidebar } from '../ui/NavigationSidebar';
import type { PromptSuggestionController } from '../ui/PromptSuggestionController';
import type { ScopePreview } from '../ui/ScopePreview';
import type { StatusPanel } from '../ui/StatusPanel';

/**
 * Minimal interface for the ClaudianView methods used by TabManager and Tab.
 * Extends Component for Obsidian integration (event handling, cleanup).
 * Avoids circular dependency by not importing ClaudianView directly.
 */
export interface TabManagerViewHost extends Component {
  /** Reference to the workspace leaf for revealing the view. */
  leaf: WorkspaceLeaf;

  /** Gets the tab manager instance (used for cross-view coordination). */
  getTabManager(): TabManagerInterface | null;

  /** Gets view-owned elements that should preserve active tab selection context. */
  getSharedSelectionFocusScopeEls?(): HTMLElement[];

  /** Handles /clear and /new when the active layout gives New different semantics. */
  handleNewConversationCommand?(): Promise<boolean>;

  /** Starts approved plan content in a layout-owned new conversation when required. */
  handleNewSessionPlan?(planContent: string): Promise<boolean>;
  openAgentHandoff?(): void;
  offerSessionHandoff?(text: string, draftModel: string | null): void;

  /** Provides the presentation-only home surface actions and recent conversations. */
  getWelcomeHomeOptions?(): WelcomeHomeOptions;
}

/**
 * Minimal interface for TabManager methods used by external code.
 * Used to break circular dependencies.
 */
export interface TabManagerInterface {
  /** Switches to a specific tab. */
  switchToTab(tabId: TabId): Promise<void>;

  /** Gets all tabs. */
  getAllTabs(): TabData[];
}

/** Tab identifier type. */
export type TabId = string;

export type ProviderCatalogInfo = {
  config: ProviderCommandDropdownConfig;
  discovery: ProviderCommandDiscoveryController<ProviderCommandEntry>;
} | null;

export type ProviderCatalogResolver = () => ProviderCatalogInfo;

export interface TabCreateOptions {
  plugin: ChatFeatureHost;

  containerEl: HTMLElement;
  conversation?: Conversation;
  runtime?: ConversationRuntime;
  tabId?: TabId;
  /** Initial draft model for an unbound tab. */
  draftModel?: string | null;
  getWelcomeHomeOptions?: () => WelcomeHomeOptions;
  isActive?: () => boolean;
  getActivationRevision?: () => number;
  lifecycleState?: Extract<TabData['lifecycleState'], 'provisional' | 'cold'>;
  onStreamingChanged?: (isStreaming: boolean) => void;
  onWorkChanged?: () => void;
  onRewindingChanged?: (isRewinding: boolean) => void;
  onTitleChanged?: (title: string) => void;
  onAttentionChanged?: (attention: TabAttention) => void;
  captureReviewableSettlement?: (outcome?: TabReviewOutcome, target?: NonNullable<TabAttention>['target']) => () => void;
  onConversationIdChanged?: (conversationId: string | null) => void;
}

/** Generates a unique tab ID. */
export function generateTabId(): TabId {
  return `tab-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Controllers managed per-tab.
 * Each tab has its own set of controllers for independent operation.
 */
export interface TabControllers {
  selectionController: SelectionController | null;
  browserSelectionController: BrowserSelectionController | null;
  canvasSelectionController: CanvasSelectionController | null;
  conversationController: ConversationController | null;
  streamController: StreamController | null;
  inputController: InputController | null;
  navigationController: NavigationController | null;
}

/**
 * Services managed per-tab.
 */
export interface TabServices {
  subagentManager: SubagentManager;
  instructionRefineService: InstructionRefineService | null;
  titleGenerationService: TitleGenerationService | null;
}

/**
 * UI components managed per-tab.
 */
export interface TabUIComponents {
  promptEdit?: { cancel(): void; dispose(): void; send(): Promise<boolean> };
  contextTray: ComposerContextTray | null;
  quotesPanel: ComposerQuotesPanel | null;
  quotedMessages: QuotedMessage[];
  quoteNoteSelection?: (text: string) => void;
  scopePreview: ScopePreview | null;
  fileContextManager: FileContextManager | null;
  imageContextManager: ImageContextManager | null;
  modelSelector: ModelSelector | null;
  modeSelector: ModeSelector | null;
  thinkingBudgetSelector: ThinkingBudgetSelector | null;
  externalContextSelector: ExternalContextSelector | null;
  mcpServerSelector: McpServerSelector | null;
  permissionToggle: PermissionModeMenuHandle | null;
  serviceTierToggle: ServiceTierToggle | null;
  refreshComposerLocale: (() => void) | null;
  slashCommandDropdown: SlashCommandDropdown | null;
  instructionModeManager: InstructionModeManager | null;
  bangBashModeManager: BangBashModeManager | null;
  contextUsageMeter: ContextUsageMeter | null;
  statusPanel: StatusPanel | null;
  changedFilesPanel: ChangedFilesPanel | null;
  navigationSidebar: NavigationSidebar | null;
  promptSuggestion: PromptSuggestionController | null;
}

/**
 * DOM elements managed per-tab.
 */
export interface TabDOMElements {
  contentEl: HTMLElement;
  messagesEl: HTMLElement;
  welcomeEl: HTMLElement | null;

  /** Preact-owned header for bound conversations. */
  conversationHeaderRoot: PreactRoot;
  updateConversationHeader: (
    title: string,
    isHome?: boolean,
    conversationId?: string | null,
  ) => void;
  setHeaderDirectoryHandler?: (handler: (() => void) | null) => void;

  /** Container for status panel (fixed between messages and input). */
  statusPanelContainerEl: HTMLElement;

  /** Per-tab composer root. Inline prompts render here as siblings of the input container. */
  inputComposerEl: HTMLElement;
  inputContainerEl: HTMLElement;
  queueIndicatorEl: HTMLElement;
  inputWrapper: HTMLElement;
  inputEl: ComposerInputElement;
  sendButtonEl: HTMLButtonElement;
  stopButtonEl: HTMLButtonElement;

  /** Nav row for tab badges and header icons (above input wrapper). */
  navRowEl: HTMLElement;

  /** Composer-owned context tray container inside the input wrapper. */
  contextRowEl: HTMLElement;
  linkedNoteEl?: HTMLElement;

  /** Cleanup functions for event listeners (prevents memory leaks). */
  eventCleanups: Array<() => void>;
}

/**
 * Runtime tab lifecycle states, independent from conversation binding:
 * - `provisional`: Replaceable session preview created by dual-mode navigation.
 * - `cold`: Retained working state without provider execution resources.
 * - `warm`: Retained working state holding provider execution resources.
 * - `closing`: Tab is being torn down.
 */
export type TabLifecycleState = 'provisional' | 'cold' | 'warm' | 'closing';

/** Conversation hydration state, independent from runtime activation. */
export type TabHydrationState = 'idle' | 'loading' | 'ready' | 'failed';

/**
 * Represents a single tab in the multi-tab system.
 * Each tab is an independent chat session with its own runtime instance.
 */
export interface TabData {
  /** Authoritative identity and runtime owner for the tab. */
  session: ConversationRuntime;
  /** Fences late cleanup from a previous presentation of the same runtime. */
  readonly presentationEpoch?: symbol;
  /** Unique tab identifier. */
  id: TabId;

  /** Explicit lifecycle state. */
  lifecycleState: TabLifecycleState;

  /** State of loading the provider-owned conversation into the tab UI. */
  hydrationState: TabHydrationState;

  /**
   * Draft model selected in a blank tab (before first send).
   * Used to derive provider on first send. Null after binding.
   */
  draftModel: string | null;

  /** Active provider for this tab's current conversation/runtime. */
  providerId: ProviderId;

  /** Conversation ID bound to this tab (null for new/empty tabs). */
  conversationId: string | null;

  /** Per-tab owner of provider execution and session lifecycle. */
  executionCoordinator: ChatExecutionCoordinator | null;

  /** Tab-manager-owned provider discovery callback retained across UI/runtime refreshes. */
  providerCatalogResolver: ProviderCatalogResolver | null;

  /** Captures whether completed runtime work will need review after finalization. */
  captureReviewableSettlement: NonNullable<TabCreateOptions['captureReviewableSettlement']> | null;

  /** Per-tab chat state. */
  state: ChatState;

  /** Per-tab controllers. */
  controllers: TabControllers;

  /** Per-tab services. */
  services: TabServices;

  /** Per-tab UI components. */
  ui: TabUIComponents;

  /** Per-tab DOM elements. */
  dom: TabDOMElements;

  /** Per-tab renderer. */
  renderer: MessageRenderer | null;
}

export type TabProviderContext = Pick<
  TabData,
  'conversationId' | 'providerId' | 'lifecycleState' | 'draftModel'
> & Partial<Pick<TabData, 'session'>>;

/**
 * Callbacks for tab state changes.
 */
export interface TabManagerCallbacks {
  /** Skips the target prompt when the active layout always forks into a new runtime tab. */
  shouldForkToNewTab?: () => boolean;

  /** Called when a tab is created. */
  onTabCreated?: (tab: TabData) => void;

  /** Called immediately after the active tab changes, before async tab loading completes. */
  onActiveTabChanged?: (fromTabId: TabId | null, toTabId: TabId) => void;

  /** Called when switching to a different tab. */
  onTabSwitched?: (fromTabId: TabId | null, toTabId: TabId) => void;

  /** Called when a tab is closed. */
  onTabClosed?: (tabId: TabId) => void;

  /** Called when tab streaming state changes. */
  onTabStreamingChanged?: (tabId: TabId, isStreaming: boolean) => void;

  /** Called when user-visible work starts or finishes in a tab. */
  onTabWorkChanged?: (tabId: TabId) => void;

  /** Called when tab rewind transaction state changes. */
  onTabRewindingChanged?: (tabId: TabId, isRewinding: boolean) => void;

  /** Called when tab title changes. */
  onTabTitleChanged?: (tabId: TabId, title: string) => void;

  /** Called when tab attention state changes (approval pending, etc.). */
  onTabAttentionChanged?: (tabId: TabId, attention: TabAttention) => void;

  /** Called when a tab's conversation changes (loaded different conversation in same tab). */
  onTabConversationChanged?: (tabId: TabId, conversationId: string | null) => void;

  /** Called when the active provider changes within a tab (blank tab model selection). */
  onTabProviderChanged?: (tabId: TabId, providerId: ProviderId) => void;
}

/**
 * Tab bar item representation for rendering.
 */
export interface TabBarItem {
  id: TabId;
  /** 1-based index for display. */
  index: number;
  title: string;
  providerId: ProviderId;
  isActive: boolean;
  isWorking: boolean;
  /** @deprecated Use isWorking. Kept for integrations that construct tab items. */
  isStreaming?: boolean;
  needsAttention: boolean;
  attention?: TabAttention;
  canClose: boolean;
}
