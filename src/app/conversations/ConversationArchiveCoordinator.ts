import type { ConversationMeta } from '@/core/types';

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
    if (isArchived) {
      if (this.deps.hasWork(id)) throw this.deps.busyError();
      await this.deps.cool(id);
      if (this.deps.hasWork(id)) throw this.deps.busyError();
    }
    const change = await this.deps.repository.setArchived(id, isArchived);
    this.deps.notify();
    if (change) await this.deps.sync([id]);
    const undo = change?.undo;
    if (!undo) return;
    return async () => {
      const restored = await undo();
      if (restored) {
        this.deps.notify();
        await this.deps.sync([id]);
      }
      return restored;
    };
  }

  async archiveConversationsIf(
    ids: readonly string[],
    isEligible: (conversation: Readonly<ConversationMeta>) => boolean,
  ): Promise<readonly string[]> {
    const conversations = new Map(this.deps.repository.list().map(conversation => [conversation.id, conversation]));
    for (const id of ids) {
      const conversation = conversations.get(id);
      if (conversation && !this.deps.hasWork(id) && isEligible(conversation)) await this.deps.cool(id);
    }
    const archivedIds = await this.deps.repository.archiveConversationsIf(ids, conversation => (
      !this.deps.hasWork(conversation.id) && isEligible(conversation)
    ));
    if (archivedIds.length > 0) {
      this.deps.notify();
      await this.deps.sync(archivedIds);
    }
    return archivedIds;
  }
}
