import type { ConversationMeta } from '@/core/types';
import { PromptFamilies } from '@/core/types/PromptFamilies';

import type { ConversationRepository } from './ConversationRepository';

interface ArchiveDependencies {
  repository: Pick<ConversationRepository, 'setArchived' | 'archiveConversationsIf' | 'list'>;
  hasWork(id: string): boolean;
  cool(id: string): Promise<void> | undefined;
  busyError(): Error;
  notify(): void;
  sync(ids: readonly string[]): Promise<void>;
}

export class ConversationArchiveCoordinator {
  constructor(private readonly deps: ArchiveDependencies) {}

  async setConversationArchived(id: string, isArchived: boolean): Promise<(() => Promise<boolean>) | void> {
    const ids = new PromptFamilies(this.deps.repository.list()).members(id).map(item => item.id);
    if (!ids.length) ids.push(id);
    const busy = () => ids.some(key => this.deps.hasWork(key));
    if (isArchived) {
      if (busy()) throw this.deps.busyError();
      const cooling = ids.map(key => this.deps.cool(key)).filter(task => task !== undefined);
      await Promise.all(cooling);
      if (busy()) throw this.deps.busyError();
    }
    const changed: string[] = [];
    const undos = new Map<string, () => Promise<boolean>>();
    try {
      for (const key of ids) {
        if (isArchived && busy()) throw this.deps.busyError();
        const change = await this.deps.repository.setArchived(key, isArchived);
        if (change) changed.push(key);
        if (change?.undo) undos.set(key, change.undo);
      }
    } catch (error) {
      const remaining = new Set(changed);
      await Promise.allSettled([...undos].map(async ([key, undo]) => {
        if (await undo()) remaining.delete(key);
      }));
      return this.publishFailure([...remaining], error);
    }
    await this.publish(changed);
    if (!undos.size) return;
    return async () => {
      const restored: string[] = [];
      let failure: { error: unknown } | undefined;
      for (const [key, undo] of undos) {
        try {
          if (await undo()) restored.push(key);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure && !restored.length) throw failure.error;
      if (failure) return this.publishFailure(restored, failure.error);
      if (restored.length) await this.publish(restored);
      return restored.length === undos.size;
    };
  }

  async archiveConversationsIf(
    ids: readonly string[],
    isEligible: (conversation: Readonly<ConversationMeta>) => boolean,
  ): Promise<readonly string[]> {
    const rows = this.deps.repository.list();
    const families = new PromptFamilies(rows);
    const busy = (id: string) => families.members(id).some(item => this.deps.hasWork(item.id));
    const conversations = new Map(rows.map(conversation => [conversation.id, conversation]));
    for (const id of ids) {
      const conversation = conversations.get(id);
      if (conversation && !busy(id) && isEligible(conversation)) await this.deps.cool(id);
    }
    const archivedIds: string[] = [];
    const eligible = (conversation: Readonly<ConversationMeta>) =>
      !busy(conversation.id) && isEligible(conversation);
    try {
      // The repository only returns committed IDs when the entire call succeeds.
      for (const id of new Set(ids)) {
        archivedIds.push(...await this.deps.repository.archiveConversationsIf([id], eligible));
      }
    } catch (error) {
      if (!archivedIds.length) throw error;
      return this.publishFailure(archivedIds, error);
    }
    if (archivedIds.length) await this.publish(archivedIds);
    return archivedIds;
  }

  private async publish(ids: readonly string[]): Promise<void> {
    this.deps.notify();
    if (ids.length) await this.deps.sync(ids);
  }

  private async publishFailure(ids: readonly string[], error: unknown): Promise<never> {
    try {
      await this.publish(ids);
    } catch {
      // Preserve the original mutation error if publication also fails.
    }
    throw error;
  }
}
