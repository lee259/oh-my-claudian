import type { ProviderCommandDiscoveryResult } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import type { ProviderId } from '@/core/providers/types';

import type { FeatureHost } from '../FeatureHost';

interface SettingsView {
  getActiveTab(): { id: string; providerId: ProviderId } | null;
  getTabManager(): {
    getProviderCommandDiscovery?(tabId: string, signal?: AbortSignal): Promise<
      ProviderCommandDiscoveryResult<ProviderCommandEntry>
    >;
  } | null;
  refreshComposerLocale(): void;
  notifyConversationListChanged(): void;
  refreshAutoAttachSetting(): void;
  updateHiddenProviderCommands(): void;
}

export interface SettingsFeatureHost extends FeatureHost {
  getView(): SettingsView | null;
  getAllViews(): SettingsView[];
  readonly warmExecutionPool: { reconcileLimit(): Promise<boolean> };
  openProviderDiagnosticLogDirectory(): Promise<void>;
  notifyAgentSkillsChanged(source?: ProviderId): Promise<void>;
  runInactiveSessionArchive(): Promise<void>;
  notifyProviderChatOptionsChanged(providerId: ProviderId): void;
}
