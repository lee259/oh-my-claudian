import { ConversationArchiveCoordinator } from '@/app/conversations/ConversationArchiveCoordinator';
import type { ConversationMeta } from '@/core/types';

it('guards, archives and restores all versions together', async () => {
  const rows = [{ id: 'root' }, { id: 'edit', origin: { kind: 'fork', sourceConversationId: 'root', editTurn: 1 } }];
  const undo = jest.fn(async () => true);
  const setArchived = jest.fn(async () => ({ undo }));
  const sync = jest.fn(async () => {});
  let busy = true;
  const archives = new ConversationArchiveCoordinator({
    repository: { list: () => rows as ConversationMeta[], setArchived, archiveConversationsIf: jest.fn() },
    hasWork: id => busy && id === 'root', cool: () => undefined,
    busyError: () => new Error('busy'), notify: jest.fn(), sync,
  });
  await expect(archives.setConversationArchived('edit', true)).rejects.toThrow('busy');
  expect(setArchived).not.toHaveBeenCalled();
  busy = false;
  const restore = await archives.setConversationArchived('edit', true);
  expect(sync).toHaveBeenCalledWith(['root', 'edit']);
  await restore?.();
  expect(undo).toHaveBeenCalledTimes(2);
});
