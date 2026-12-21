import type { AppTabManagerState } from '../providers/types';
import type { VaultFileAdapter } from '../storage/VaultFileAdapter';
import type { ComposerDraftStorage } from './ComposerDraftStorage';
import type { SessionOrganization } from './SessionOrganization';
import type { SessionMetadataReader } from './SessionStorage';

/**
 * Minimal shared app storage contract.
 *
 * This interface covers only the storage concerns that are shared across
 * all providers: Claudian settings, tab manager state, and session metadata.
 *
 * Provider-specific storage surfaces (CC settings, slash commands, skills,
 * agents, MCP config) live behind provider-owned modules.
 */
export interface SharedAppStorage {
  readonly sessionOrganization: SessionOrganization;
  loadSessionOrganization(): Promise<void>;
  updateSessionOrganization(change: (state: SessionOrganization) => void): Promise<void>;
  readonly composerDrafts: ComposerDraftStorage;
  initialize(): Promise<{ claudian: Record<string, unknown> }>;
  saveClaudianSettings(settings: Record<string, unknown>): Promise<void>;
  setTabManagerState(state: AppTabManagerState): Promise<void>;
  getTabManagerState(): Promise<AppTabManagerState | null>;
  /** Read-only startup metadata access; conversation writers stay repository-private. */
  sessions: SessionMetadataReader;
  getAdapter(): VaultFileAdapter;
}
