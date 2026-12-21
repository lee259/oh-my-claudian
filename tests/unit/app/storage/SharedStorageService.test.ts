import { Notice } from 'obsidian';

import { SharedStorageService } from '@/app/storage/SharedStorageService';
import type { SharedAppStorage } from '@/core/bootstrap/storage';

describe('SharedStorageService', () => {
  it('exposes only read-only session capabilities through SharedAppStorage', () => {
    const writerIsExposed: 'saveMetadata' extends keyof SharedAppStorage['sessions']
      ? true
      : false = false;
    const ledgerWriterIsExposed: 'saveInputLedger' extends keyof SharedAppStorage['sessions']
      ? true
      : false = false;

    expect(writerIsExposed).toBe(false);
    expect(ledgerWriterIsExposed).toBe(false);
  });

  it('does not create storage directories during read-only initialization', async () => {
    const adapter = {
      exists: jest.fn().mockResolvedValue(false),
      read: jest.fn(),
      write: jest.fn(),
      mkdir: jest.fn(),
    };
    const plugin = {
      app: { vault: { adapter } },
    } as any;
    const storage = new SharedStorageService(plugin);

    await storage.initialize();

    expect(adapter.mkdir).not.toHaveBeenCalled();
    expect(adapter.write).not.toHaveBeenCalled();
  });

  it('reports and propagates tab layout persistence failures', async () => {
    const error = new Error('disk full');
    const plugin = {
      app: { vault: { adapter: {} } },
      loadData: jest.fn().mockResolvedValue({ existing: true }),
      saveData: jest.fn().mockRejectedValue(error),
    } as any;
    const storage = new SharedStorageService(plugin);

    await expect(storage.setTabManagerState({
      activeTabId: null,
      openTabs: [],
    })).rejects.toBe(error);
    expect(Notice).toHaveBeenCalledWith('Failed to save tab layout');
  });
});

it('merges concurrent history preferences and current-session writes without duplicating transcripts', async () => {
  let data: any = { unrelated: 1, sessionOrganization: {
    mode: 'project', recent: ['a', 'a', null], collapsed: ['p:g'],
    groups: [{ id: 'g', name: ' Plan ', members: ['a', 'a', 3], messages: ['private'] },
      { id: 'h', name: 'Review', members: ['a', 'b'] }],
  } };
  const storage = new SharedStorageService({
    app: { vault: { adapter: {} } },
    loadData: async () => structuredClone(data),
    saveData: async (next: unknown) => { data = next; },
  } as any);
  await storage.loadSessionOrganization();
  expect(storage.sessionOrganization.groups).toEqual([
    { id: 'g', name: 'Plan', members: ['a'] },
    { id: 'h', name: 'Review', members: ['b'] },
  ]);
  const layout = { activeTabId: 'x', openTabs: [{ tabId: 'x', conversationId: 'a' }] };
  await Promise.all([
    storage.updateSessionOrganization(state => { state.recent.unshift('b'); }),
    storage.setTabManagerState(layout),
    storage.updateSessionOrganization(state => { state.mode = 'note'; }),
  ]);
  expect(data).toMatchObject({ unrelated: 1, tabManagerState: layout, sessionOrganization: {
    mode: 'note', recent: ['b', 'a'], collapsed: ['p:g'],
  } });
  expect(JSON.stringify(data)).not.toContain('private');
});
