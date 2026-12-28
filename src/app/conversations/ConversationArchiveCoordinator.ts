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
      await Promise.all(ids.map(key => this.deps.cool(key)));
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
      await Promise.allSettled([...undos.values()].map(undo => undo()));
      this.deps.notify();
      throw error;
    }
    this.deps.notify();
    if (changed.length) await this.deps.sync(changed);
    if (!undos.size) return;
    return async () => {
      const restored: string[] = [];
      for (const [key, undo] of undos) if (await undo()) restored.push(key);
      if (restored.length) {
        this.deps.notify();
        await this.deps.sync(restored);
      }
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
    const archivedIds = await this.deps.repository.archiveConversationsIf(ids, conversation => (
      !busy(conversation.id) && isEligible(conversation)
    ));
    if (archivedIds.length > 0) {
      this.deps.notify();
      await this.deps.sync(archivedIds);
    }
    return archivedIds;
  }
}
