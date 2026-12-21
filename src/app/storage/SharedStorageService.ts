import type { Plugin } from 'obsidian';
import { Notice } from 'obsidian';

import { ComposerDraftStorage } from '../../core/bootstrap/ComposerDraftStorage';
import { ConversationPersistenceStore } from '../../core/bootstrap/ConversationPersistenceStore';
import { normalizeSessionOrganization, type SessionOrganization } from '../../core/bootstrap/SessionOrganization';
import { SessionStorage } from '../../core/bootstrap/SessionStorage';
import type { SharedAppStorage } from '../../core/bootstrap/storage';
import { normalizeTabManagerState } from '../../core/bootstrap/tabManagerState';
import type { AppTabManagerState } from '../../core/providers/types';
import { VaultFileAdapter } from '../../core/storage/VaultFileAdapter';
import { ClaudianSettingsStorage, type StoredClaudianSettings } from '../settings/ClaudianSettingsStorage';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export class SharedStorageService implements SharedAppStorage {
  readonly claudianSettings: ClaudianSettingsStorage;
  readonly sessions: SessionStorage;
  readonly conversationPersistence: ConversationPersistenceStore;
  readonly composerDrafts: ComposerDraftStorage;

  private adapter: VaultFileAdapter;
  private plugin: Plugin;

  constructor(plugin: Plugin) {
    this.plugin = plugin;
    this.adapter = new VaultFileAdapter(plugin.app);
    this.composerDrafts = new ComposerDraftStorage(this.adapter);
    this.claudianSettings = new ClaudianSettingsStorage(this.adapter);
    this.sessions = new SessionStorage(this.adapter);
    this.conversationPersistence = new ConversationPersistenceStore(this.adapter);
  }

  async initialize(): Promise<{ claudian: Record<string, unknown> }> {
    const claudian = await this.claudianSettings.load();
    return { claudian };
  }

  async saveClaudianSettings(settings: Record<string, unknown>): Promise<void> {
    await this.claudianSettings.save(settings as StoredClaudianSettings);
  }

  private dataQueue = Promise.resolve();
  private organization = normalizeSessionOrganization(null);

  get sessionOrganization(): SessionOrganization { return this.organization; }

  /** Both layout and organization live in plugin data. Serialize their entire read-modify-write cycles. */
  private queueData(operation: (data: Record<string, unknown>) => Promise<void>): Promise<void> {
    const work = this.dataQueue.then(async () => {
      const loaded: unknown = await this.plugin.loadData();
      await operation(isRecord(loaded) ? { ...loaded } : {});
    });
    this.dataQueue = work.catch(() => undefined);
    return work;
  }

  loadSessionOrganization(): Promise<void> {
    return this.queueData(async data => {
      this.organization = normalizeSessionOrganization(data.sessionOrganization);
    });
  }

  updateSessionOrganization(change: (state: SessionOrganization) => void): Promise<void> {
    return this.queueData(async data => {
      const state = normalizeSessionOrganization(data.sessionOrganization);
      change(state);
      const next = normalizeSessionOrganization(state);
      data.sessionOrganization = next;
      await this.plugin.saveData(data);
      this.organization = next;
    });
  }

  async setTabManagerState(state: AppTabManagerState): Promise<void> {
    try {
      await this.queueData(async data => {
        data.tabManagerState = state;
        await this.plugin.saveData(data);
      });
    } catch (error) {
      new Notice('Failed to save tab layout');
      throw error;
    }
  }

  async getTabManagerState(): Promise<AppTabManagerState | null> {
    try {
      const data: unknown = await this.plugin.loadData();
      if (!isRecord(data) || !data.tabManagerState) {
        return null;
      }

      return normalizeTabManagerState(data.tabManagerState);
    } catch {
      return null;
    }
  }

  getAdapter(): VaultFileAdapter {
    return this.adapter;
  }
}
