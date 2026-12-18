import '@/providers';

import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import ClaudianPlugin from '@/main';

describe('agent skill host invalidation', () => {
  it('invalidates the shared catalog even when all chat presentations are closed', async () => {
    const setCommandSnapshot = jest.fn();
    ProviderWorkspaceRegistry.setServices('codex', {
      commandCatalog: { setCommandSnapshot, refresh: jest.fn().mockResolvedValue(undefined) } as any,
    });
    const plugin = { agentSkillResourceGeneration: 0, getAllViews: () => [] };
    await ClaudianPlugin.prototype.notifyAgentSkillsChanged.call(plugin as any);
    expect(setCommandSnapshot).toHaveBeenCalledWith([]);
    expect(plugin.agentSkillResourceGeneration).toBe(1);
  });

  afterEach(() => {
    for (const id of ['codex', 'cursor', 'claude', 'hermes']) ProviderWorkspaceRegistry.setServices(id, undefined);
  });

  it('publishes the new generation synchronously before Codex refresh settles', async () => {
    let finishRefresh!: () => void;
    const refresh = jest.fn().mockReturnValue(new Promise<void>(resolve => {
      finishRefresh = resolve;
    }));
    ProviderWorkspaceRegistry.setServices('codex', {
      commandCatalog: { refresh, setCommandSnapshot: jest.fn() } as any,
    });
    const invalidateProviderResources = jest.fn();
    const plugin = {
      agentSkillResourceGeneration: 0,
      getAllViews: jest.fn().mockReturnValue([{ invalidateProviderResources }]),
    };

    const pending = ClaudianPlugin.prototype.notifyAgentSkillsChanged.call(plugin as any);

    expect(plugin.agentSkillResourceGeneration).toBe(1);
    expect(invalidateProviderResources).toHaveBeenCalledWith(
      expect.arrayContaining(['codex', 'grok', 'pi', 'opencode', 'hermes', 'cursor', 'antigravity', 'deepseek', 'omp']),
      1,
    );
    expect(refresh).toHaveBeenCalledTimes(1);

    finishRefresh();
    await expect(pending).resolves.toBeUndefined();
  });

  it('refreshes every shared consumer once even when one window is detached', async () => {
    const healthy = jest.fn();
    const detached = jest.fn(() => { throw new Error('Detached window'); });
    const plugin = { agentSkillResourceGeneration: 0, getAllViews: () => [
      { invalidateProviderResources: detached }, { invalidateProviderResources: healthy },
    ] };
    const refresh = jest.fn().mockResolvedValue(undefined);
    const invalidate = jest.fn();
    const unrelated = jest.fn();
    ProviderWorkspaceRegistry.setServices('cursor', { commandLoader: { invalidate } as any });
    ProviderWorkspaceRegistry.setServices('codex', { commandCatalog: { setCommandSnapshot: jest.fn(), refresh } as any });
    ProviderWorkspaceRegistry.setServices('claude', { commandCatalog: { setCommandSnapshot: unrelated, refresh: unrelated } as any });

    await expect(ClaudianPlugin.prototype.notifyAgentSkillsChanged.call(plugin as any, 'cursor')).rejects.toThrow();
    expect(healthy).toHaveBeenCalledWith(expect.arrayContaining(['cursor', 'codex', 'omp', 'deepseek']), 1);
    expect(healthy.mock.calls[0][0]).not.toContain('claude');
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(unrelated).not.toHaveBeenCalled();
  });

  it('keeps Claude-only installations out of shared skill catalogs', async () => {
    const invalidateProviderResources = jest.fn();
    const plugin = { agentSkillResourceGeneration: 2, getAllViews: () => [{ invalidateProviderResources }] };
    const refresh = jest.fn().mockResolvedValue(undefined);
    ProviderWorkspaceRegistry.setServices('claude', { commandCatalog: { setCommandSnapshot: jest.fn(), refresh } as any });
    await ClaudianPlugin.prototype.notifyAgentSkillsChanged.call(plugin as any, 'claude');
    expect(invalidateProviderResources).toHaveBeenCalledWith(['claude'], 3);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('waits for other catalogs after one provider refresh fails', async () => {
    const plugin = { agentSkillResourceGeneration: 0, getAllViews: () => [] };
    const failure = new Error('Unavailable catalog');
    const finish = jest.fn();
    let release!: () => void;
    const catalog = new Promise<void>(resolve => { release = resolve; });
    ProviderWorkspaceRegistry.setServices('codex', { commandCatalog: {
      setCommandSnapshot: jest.fn(), refresh: async () => { throw failure; },
    } as any });
    ProviderWorkspaceRegistry.setServices('hermes', { commandCatalog: {
      setCommandSnapshot: jest.fn(), refresh: async () => {
        await catalog;
        finish();
      },
    } as any });
    jest.useFakeTimers();
    const change = ClaudianPlugin.prototype.notifyAgentSkillsChanged.call(plugin as any);
    const settled = jest.fn();
    void change.catch(settled);
    try {
      await jest.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      release();
    }
    await expect(change).rejects.toThrow();
    expect(finish).toHaveBeenCalledTimes(1);
  });

  it('constructs one settings-owned shared repository coordinator', () => {
    const adapter = {};
    const getAdapter = jest.fn().mockReturnValue(adapter);
    const plugin = {
      storage: { getAdapter },
      notifyAgentSkillsChanged: jest.fn(),
    };

    const tab = new ClaudianSettingTab({} as any, plugin as any);

    expect(getAdapter).toHaveBeenCalledTimes(1);
    expect((tab as any).agentSkillCoordinator).toBeDefined();
  });
});
