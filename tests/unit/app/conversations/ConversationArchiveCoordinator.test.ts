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

function setupFamily() {
  const rows = [
    { id: 'root' },
    ...['edit', 'last'].map(id => ({
      id, origin: { kind: 'fork', sourceConversationId: 'root', editTurn: 1 },
    })),
  ] as ConversationMeta[];
  const setArchived = jest.fn<Promise<{ undo?: () => Promise<boolean> } | undefined>, [string, boolean]>();
  const archiveConversationsIf = jest.fn<Promise<string[]>, [readonly string[]]>();
  const notify = jest.fn();
  const sync = jest.fn(async (_ids: readonly string[]) => {});
  const archives = new ConversationArchiveCoordinator({
    repository: { list: () => rows, setArchived, archiveConversationsIf },
    hasWork: () => false, cool: () => undefined,
    busyError: () => new Error('busy'), notify, sync,
  });
  return { archives, setArchived, archiveConversationsIf, notify, sync };
}

it('syncs only changes left after a failed family archive attempts every rollback', async () => {
  const { archives, setArchived, notify, sync } = setupFamily();
  const failure = new Error('write failed');
  const rollback = jest.fn(async () => true);
  setArchived
    .mockResolvedValueOnce({ undo: async () => { throw new Error('rollback failed'); } })
    .mockResolvedValueOnce({ undo: rollback })
    .mockRejectedValueOnce(failure);

  await expect(archives.setConversationArchived('edit', true)).rejects.toBe(failure);
  expect(rollback).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(sync).toHaveBeenCalledWith(['root']);
});

it('publishes successful restores on both sides of an undo failure', async () => {
  const { archives, setArchived, notify, sync } = setupFamily();
  const failure = new Error('undo failed');
  setArchived
    .mockResolvedValueOnce({ undo: async () => true })
    .mockResolvedValueOnce({ undo: async () => { throw failure; } })
    .mockResolvedValueOnce({ undo: async () => true });

  const restore = await archives.setConversationArchived('root', true);
  await expect(restore?.()).rejects.toBe(failure);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(sync).toHaveBeenNthCalledWith(2, ['root', 'last']);
});

it('syncs committed conditional archives when a later write fails', async () => {
  const { archives, archiveConversationsIf, notify, sync } = setupFamily();
  const failure = new Error('write failed');
  archiveConversationsIf.mockImplementation(async ids => {
    if (ids.includes('last')) throw failure;
    return ids.filter(id => id === 'root');
  });

  await expect(archives.archiveConversationsIf(['root', 'root', 'edit', 'last'], () => true))
    .rejects.toBe(failure);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(sync).toHaveBeenCalledWith(['root']);
});

it('preserves the unarchive error if syncing an earlier unarchive also fails', async () => {
  const { archives, setArchived, sync } = setupFamily();
  const failure = new Error('unarchive failed');
  setArchived.mockResolvedValueOnce({}).mockRejectedValueOnce(failure);
  sync.mockRejectedValueOnce(new Error('sync failed'));

  await expect(archives.setConversationArchived('edit', false)).rejects.toBe(failure);
  expect(sync).toHaveBeenCalledWith(['root']);
});

it('refreshes views without native sync after a complete rollback', async () => {
  const { archives, setArchived, notify, sync } = setupFamily();
  const failure = new Error('write failed');
  setArchived.mockResolvedValueOnce({ undo: async () => true }).mockRejectedValueOnce(failure);

  await expect(archives.setConversationArchived('root', true)).rejects.toBe(failure);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(sync).not.toHaveBeenCalled();
});
