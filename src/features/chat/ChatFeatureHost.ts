import type { FileEditVault } from '@/core/obsidian/FileEditVault';
import type { ObsidianWorkspaceAdapter } from '@/core/obsidian/ObsidianWorkspaceAdapter';
import type { ReplyNoteWriter } from '@/core/obsidian/ReplyNoteWriter';
import type { ProviderCommandDiscoveryResult } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import type { ProviderId } from '@/core/providers/types';
import type {
  Conversation,
  ConversationMeta,
  ConversationOrigin,
  StoredChatModelSelection,
} from '@/core/types';
import type { ConversationUpdate } from '@/core/types/chat';

import type { FeatureHost } from '../FeatureHost';
import type { ChatExecutionPersistence } from './execution/ChatExecutionCoordinator';
import type { WarmExecutionPool } from './execution/WarmExecutionPool';
import type { ConversationRuntimeRegistry } from './sessions/ConversationRuntimeRegistry';
import type { TabData, TabId, TabManagerViewHost } from './tabs/types';
import type { ZenModeController } from './zen/ZenModeController';

export interface FeatureTabManagerHost {
  getProviderCommandDiscovery?(tabId?: TabId, signal?: AbortSignal): Promise<
    ProviderCommandDiscoveryResult<ProviderCommandEntry>
  >;
  getAllTabs(): TabData[];
  getTab(tabId: TabId): TabData | null;
  switchToTab(tabId: TabId): Promise<void>;
  revealPendingResult?(conversationId: string): Promise<void>;
  closeTab(tabId: TabId, force?: boolean): Promise<boolean>;
  primeProviderExecution(providerIds?: ProviderId | ProviderId[]): void;
  invalidateProviderResources(providerIds: ProviderId | ProviderId[], generation: number): void;
}

export interface FeatureViewHost extends TabManagerViewHost {
  getActiveTab(): TabData | null;
  getTabManager(): FeatureTabManagerHost | null;
  notifyConversationListChanged(): void;
  refreshConversationRuntimeState(): void;
  refreshModelSelector(providerId?: ProviderId): void;
  refreshComposerLocale(): void;
  refreshTabControls(): void;
  refreshAutoAttachSetting(): void;
  updateHiddenProviderCommands(): void;
  invalidateProviderResources(providerIds: ProviderId[], generation: number): void;
}

export interface ChatModelSelectionPort {
  beginIntent(): number;
  commitIntent(
    intent: number,
    selection: StoredChatModelSelection,
  ): Promise<boolean>;
}

/** Chat execution, presentation and conversation capabilities. */
export interface ChatFeatureHost extends FeatureHost {
  readonly zenMode?: Pick<ZenModeController, 'register' | 'refresh' | 'expandHistory'>;
  readonly chatModelSelection: ChatModelSelectionPort;
  readonly executionPersistence: ChatExecutionPersistence;
  readonly obsidianWorkspace: ObsidianWorkspaceAdapter;
  readonly fileEditVault: FileEditVault;
  readonly replyNoteWriter: ReplyNoteWriter;
  readonly warmExecutionPool: WarmExecutionPool;
  readonly conversationRuntimes: ConversationRuntimeRegistry;

  openProviderDiagnosticLogDirectory(): Promise<void>;
  getAgentSkillResourceGeneration(): number;
  notifyAgentSkillsChanged(source?: ProviderId): Promise<void>;
  runInactiveSessionArchive(): Promise<void>;
  notifyProviderChatOptionsChanged(providerId: ProviderId): void;

  createConversation(options?: {
    origin?: ConversationOrigin;
    providerId?: ProviderId;
    sessionId?: string;
    selectedModel?: string;
    selectedReasoning?: string;
    selectedPermissionMode?: string;
    selectedServiceTier?: string;
    currentNote?: string;
  }): Promise<Conversation>;
  switchConversation(id: string): Promise<Conversation | null>;
  deleteConversation(id: string): Promise<void>;
  handleMissingProviderSession(
    id: string,
    missingProviderSessionId?: string,
  ): Promise<'deleted' | 'reset' | 'preserved' | 'not_found'>;
  beginTitleGeneration(id: string, expectedTitle: string): Promise<symbol | null>;
  completeTitleGeneration(id: string, token: symbol, title: string | null): Promise<boolean>;
  renameConversation(id: string, title: string): Promise<void>;
  setConversationUnread(id: string, unread: boolean): Promise<void>;
  setConversationPinned(id: string, isPinned: boolean): Promise<void>;
  setConversationArchived(id: string, isArchived: boolean): Promise<(() => Promise<boolean>) | void>;
  archiveConversationsIf(
    ids: readonly string[],
    isEligible: (conversation: Readonly<ConversationMeta>) => boolean,
  ): Promise<readonly string[]>;
  updateConversation(id: string, updates: ConversationUpdate): Promise<void>;
  getConversationById(id: string): Promise<Conversation | null>;
  readNativeHistoryRevision(id: string): Promise<string | null>;
  reloadNativeHistory(id: string): Promise<Conversation | null>;
  getCachedConversation(id: string): Conversation | null;
  getConversationSync(id: string): Conversation | null;
  getConversationList(): ConversationMeta[];
  isConversationDeleted(id: string): Promise<boolean>;
  listDeletedNativeSessionIds(providerId: ProviderId): Promise<string[]>;

  getView(): FeatureViewHost | null;
  getAllViews(): FeatureViewHost[];
  findConversationAcrossViews(
    conversationId: string,
  ): { view: FeatureViewHost; tabId: TabId } | null;
}
