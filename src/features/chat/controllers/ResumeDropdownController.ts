import { Notice } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderId, ProviderNativeSession } from '@/core/providers/types';
import type { ConversationMeta } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { PromptVersions } from '@/features/chat/PromptVersions';
import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

import { ResumeSessionDropdown } from '../../../shared/components/ResumeSessionDropdown';
import type { ConversationController } from './ConversationController';

export interface ResumeDropdownControllerDeps {
  plugin: ChatFeatureHost;
  conversationController: ConversationController;
  getInputContainerEl: () => HTMLElement | null;
  getInputEl: () => ComposerInputElement | null;
  getCurrentConversationId: () => string | null;
  getProviderId?: () => ProviderId;
  openConversation?: (conversationId: string) => Promise<void>;
}

const importsByHost = new WeakMap<ChatFeatureHost, Map<string, Promise<string>>>();

/** Owns the ephemeral resume-session dropdown and its selection cleanup. */
export class ResumeDropdownController {
  private activeDropdown: ResumeSessionDropdown | null = null;
  private pending: AbortController | null = null;
  private readonly imports: Map<string, Promise<string>>;

  constructor(private readonly deps: ResumeDropdownControllerDeps) {
    const imports = importsByHost.get(deps.plugin) ?? new Map<string, Promise<string>>();
    importsByHost.set(deps.plugin, imports);
    this.imports = imports;
  }

  handleKeydown(event: KeyboardEvent): boolean {
    return this.activeDropdown?.isVisible() === true
      ? this.activeDropdown.handleKeydown(event)
      : false;
  }

  isVisible(): boolean {
    return this.activeDropdown?.isVisible() ?? false;
  }

  destroy(): void {
    this.pending?.abort();
    this.pending = null;
    this.activeDropdown?.destroy();
    this.activeDropdown = null;
  }

  show(): void {
    this.destroy();
    const pending = new AbortController();
    this.pending = pending;
    // The composer clears the submitted command after this callback returns.
    // Start observing input only after that synchronous cleanup has finished.
    void Promise.resolve().then(() => {
      if (!pending.signal.aborted) return this.showSessions(pending);
    });
  }

  private async showSessions(pending: AbortController): Promise<void> {
    const container = this.deps.getInputContainerEl();
    const input = this.deps.getInputEl();
    if (!container || !input) return;
    const providerId = this.deps.getProviderId?.();
    const conversationId = this.deps.getCurrentConversationId();
    let services = providerId ? ProviderWorkspaceRegistry.getServices(providerId, this.deps.plugin.providerHost) : null;
    const needsInitialization = !!providerId && !services && ProviderWorkspaceRegistry.providesNativeSessionList(providerId);
    const nativeById = new Map<string, ProviderNativeSession>();
    let selecting = false;
    const openConversation = this.deps.openConversation
      ?? ((id: string) => this.deps.conversationController.switchTo(id));
    const showDropdown = (items: ConversationMeta[]) => {
      if (this.activeDropdown) { this.activeDropdown.updateConversations(items); return; }
      this.activeDropdown = new ResumeSessionDropdown(container, input, items, conversationId, {
        onDismiss: () => this.destroy(),
        onSelect: (id) => {
          if (selecting) return;
          selecting = true;
          this.destroy();
          const selected = nativeById.get(id);
          const open = async () => {
            if (!selected || !providerId) return openConversation(id);
            const importedId = await this.importNativeSession(providerId, selected);
            if (this.deps.getCurrentConversationId() !== conversationId || this.deps.getProviderId?.() !== providerId) return;
            await openConversation(importedId);
          };
          void open().catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            new Notice(t('common.errorDetails', { message: t('chat.errors.openConversation'), error: message }));
          });
        },
      });
    };
    const saved = new PromptVersions(this.deps.plugin.getConversationList(), conversationId).activeHistory();
    if (saved.length || services?.listNativeSessions || needsInitialization) {
      showDropdown(saved);
      if (!saved.length && (services?.listNativeSessions || needsInitialization)) this.activeDropdown?.updateConversations(saved, true);
    }
    let native: readonly ProviderNativeSession[] = [];
    const reportFailure = (error: unknown) => {
      if (!pending.signal.aborted && this.pending === pending && providerId === this.deps.getProviderId?.()
        && conversationId === this.deps.getCurrentConversationId()) {
        new Notice(t('chat.errors.nativeListFailed', { error: error instanceof Error ? error.message : String(error) }));
      }
    };
    const abortOnInput = () => pending.abort();
    input.addEventListener('input', abortOnInput);
    if (needsInitialization && providerId) {
      try {
        const workspace = await ProviderWorkspaceRegistry.ensureInitialized(this.deps.plugin.providerHost, providerId, 'native-session-list');
        if (!pending.signal.aborted) services = workspace;
      } catch (error) { reportFailure(error); }
    }
    if (!pending.signal.aborted && providerId === this.deps.getProviderId?.()
      && conversationId === this.deps.getCurrentConversationId() && services?.listNativeSessions) {
      try { native = await services.listNativeSessions(pending.signal); }
      catch (error) { reportFailure(error); }
    }
    input.removeEventListener('input', abortOnInput);
    if (pending.signal.aborted || this.pending !== pending) return;
    if (providerId !== this.deps.getProviderId?.() || conversationId !== this.deps.getCurrentConversationId()) {
      this.destroy();
      return;
    }
    // Archived conversations still own their native IDs and must block re-import.
    const all = this.deps.plugin.getConversationList();
    const conversations = new PromptVersions(all, conversationId).activeHistory();
    if (providerId && native.length) {
      const existingSessions = new Set(all.filter(item => item.providerId === providerId).map(item => {
        const conversation = this.deps.plugin.getConversationSync(item.id);
        return conversation ? ProviderRegistry.getConversationHistoryService(providerId).resolveSessionIdForConversation(conversation) : null;
      }));
      let deletionStates: boolean[];
      try {
        const [deletedIds, directStates] = await Promise.all([
          this.deps.plugin.listDeletedNativeSessionIds?.(providerId) ?? [],
          Promise.all(native.map(item => this.deps.plugin.isConversationDeleted?.(item.sessionId) ?? false)),
        ]);
        const deleted = new Set(deletedIds);
        deletionStates = native.map((item, index) => directStates[index] || deleted.has(item.sessionId));
      }
      catch (error) { reportFailure(error); deletionStates = native.map(() => true); }
      if (pending.signal.aborted || this.pending !== pending) return;
      if (providerId !== this.deps.getProviderId?.() || conversationId !== this.deps.getCurrentConversationId()) { this.destroy(); return; }
      for (const [index, item] of native.entries()) {
        if (deletionStates[index]) continue;
        if (existingSessions.has(item.sessionId) || all.some(conversation => conversation.id === item.sessionId)) continue;
        const id = `native:${providerId}:${item.sessionId}`;
        const date = item.updatedAt ? Date.parse(item.updatedAt) : 0;
        nativeById.set(id, item);
        conversations.push({ id, providerId, title: item.title || item.sessionId, createdAt: date || 0,
          lastActivityAt: date || 0, messageCount: 0, preview: '' } satisfies ConversationMeta);
      }
    }
    if (conversations.length === 0) {
      if (this.activeDropdown) this.activeDropdown.updateConversations([]);
      else new Notice(t('chat.errors.noResume'));
      return;
    }
    showDropdown(conversations);
  }

  private importNativeSession(providerId: ProviderId, selected: ProviderNativeSession): Promise<string> {
    const key = JSON.stringify([providerId, selected.sessionId]);
    const pending = this.imports.get(key);
    if (pending) return pending;
    const importSession = async () => {
      const [deletedIds, deleted] = await Promise.all([
        this.deps.plugin.listDeletedNativeSessionIds?.(providerId) ?? [],
        this.deps.plugin.isConversationDeleted?.(selected.sessionId) ?? false,
      ]);
      if (deleted || deletedIds.includes(selected.sessionId)) throw new Error(t('chat.errors.noResume'));
      const existing = this.deps.plugin.getConversationList().find(item => item.providerId === providerId &&
        ProviderRegistry.getConversationHistoryService(providerId).resolveSessionIdForConversation(this.deps.plugin.getConversationSync(item.id)) === selected.sessionId);
      if (existing) return existing.id;
      if (this.deps.plugin.getConversationSync(selected.sessionId)) throw new Error('A different conversation already uses this session ID.');
      const conversation = await this.deps.plugin.createConversation({ providerId, sessionId: selected.sessionId,
        ...(selected.selectedModel ? { selectedModel: selected.selectedModel } : {}) });
      if (selected.title) await this.deps.plugin.renameConversation(conversation.id, selected.title);
      return conversation.id;
    };
    const flight = importSession().finally(() => { if (this.imports.get(key) === flight) this.imports.delete(key); });
    this.imports.set(key, flight);
    return flight;
  }
}
