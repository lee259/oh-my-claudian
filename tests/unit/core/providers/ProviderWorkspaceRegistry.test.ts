import '@/providers';

import {
  ProviderExecutionLifecycleRegistry,
  type ProviderExecutionTransitionScope,
} from '@/core/execution';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderId } from '@/core/providers/types';

function createProviderHost(): ProviderHost {
  const executionLifecycleRegistry = new ProviderExecutionLifecycleRegistry();
  return {
    app: {},
    executionLifecycleRegistry,
    runProviderExecutionTransition: <T>(
      providerIds: ProviderId[],
      mutation: (scope: ProviderExecutionTransitionScope) => Promise<T>,
      parentScope?: ProviderExecutionTransitionScope,
    ) => (
      executionLifecycleRegistry.runTransition(
        providerIds,
        mutation,
        parentScope,
      )
    ),
    settings: {},
    storage: {
      getAdapter: jest.fn().mockReturnValue({}),
    },
  } as unknown as ProviderHost;
}

async function flushAsyncWork(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
}

describe('ProviderWorkspaceRegistry', () => {
  afterEach(() => {
    ProviderWorkspaceRegistry.clear();
  });

  it('exposes native session discovery registration before initialization', () => {
    ProviderWorkspaceRegistry.register('hermes', { providesNativeSessionList: true, initialize: async () => ({}) });
    ProviderWorkspaceRegistry.register('claude', { initialize: async () => ({}) });
    expect(ProviderWorkspaceRegistry.providesNativeSessionList('hermes')).toBe(true);
    expect(ProviderWorkspaceRegistry.providesNativeSessionList('claude')).toBe(false);
  });

  it('returns agent mention providers through the workspace registry', () => {
    const claudeProvider = { searchAgents: jest.fn().mockReturnValue([]) };
    const codexProvider = { searchAgents: jest.fn().mockReturnValue([]) };

    ProviderWorkspaceRegistry.setServices('claude', {
      agentMentionProvider: claudeProvider as any,
    });
    ProviderWorkspaceRegistry.setServices('codex', {
      agentMentionProvider: codexProvider as any,
    });

    expect(ProviderWorkspaceRegistry.getAgentMentionProvider('claude')).toBe(claudeProvider);
    expect(ProviderWorkspaceRegistry.getAgentMentionProvider('codex')).toBe(codexProvider);
  });

  it('refreshes agent mention state through the workspace registry', async () => {
    const refreshClaude = jest.fn().mockResolvedValue(undefined);
    const refreshCodex = jest.fn().mockResolvedValue(undefined);

    ProviderWorkspaceRegistry.setServices('claude', {
      refreshAgentMentions: refreshClaude,
    });
    ProviderWorkspaceRegistry.setServices('codex', {
      refreshAgentMentions: refreshCodex,
    });

    await ProviderWorkspaceRegistry.refreshAgentMentions('codex');

    expect(refreshClaude).not.toHaveBeenCalled();
    expect(refreshCodex).toHaveBeenCalled();
  });

  it('returns the assigned catalog for a provider', () => {
    const mockCatalog = {
      listDropdownEntries: jest.fn(),
      listVaultEntries: jest.fn(),
      saveVaultEntry: jest.fn(),
      deleteVaultEntry: jest.fn(),
      setCommandSnapshot: jest.fn(),
      getDropdownConfig: jest.fn(),
      refresh: jest.fn(),
    };

    ProviderWorkspaceRegistry.setServices('claude', {
      commandCatalog: mockCatalog as any,
    });

    expect(ProviderWorkspaceRegistry.getCommandCatalog('claude')).toBe(mockCatalog);
  });

  it('returns the command loader for a provider', () => {
    const commandLoader = {
      getCacheFingerprint: jest.fn().mockReturnValue('enabled:bundled-cli'),
      isAvailable: jest.fn().mockReturnValue(true),
      loadCommands: jest.fn().mockResolvedValue({ status: 'empty' }),
    };

    ProviderWorkspaceRegistry.setServices('opencode', {
      commandLoader: commandLoader as any,
    });

    expect(ProviderWorkspaceRegistry.getCommandLoader('opencode')).toBe(commandLoader);
  });

  it('keeps editable vault repositories separate from runtime command catalogs', () => {
    const commandCatalog = {
      listDropdownEntries: jest.fn(),
      setCommandSnapshot: jest.fn(),
      getDropdownConfig: jest.fn(),
      refresh: jest.fn(),
    };
    const vaultCommandRepository = {
      listVaultEntries: jest.fn(),
      saveVaultEntry: jest.fn(),
      deleteVaultEntry: jest.fn(),
    };

    ProviderWorkspaceRegistry.setServices('claude', {
      commandCatalog,
      vaultCommandRepository,
    });

    const services = ProviderWorkspaceRegistry.getServices('claude');
    expect(services?.commandCatalog).toBe(commandCatalog);
    expect(services?.vaultCommandRepository).toBe(vaultCommandRepository);
    expect(commandCatalog).not.toHaveProperty('saveVaultEntry');
  });

  it('returns the tab warmup policy for a provider', () => {
    const tabWarmupPolicy = {
      resolveMode: jest.fn().mockReturnValue('commands'),
    };

    ProviderWorkspaceRegistry.setServices('opencode', {
      tabWarmupPolicy: tabWarmupPolicy as any,
    });

    expect(ProviderWorkspaceRegistry.getTabWarmupPolicy('opencode')).toBe(tabWarmupPolicy);
  });

  it('fences both pending and ready services by host until disposal', async () => {
    const host = createProviderHost();
    const other = createProviderHost();
    const service = { dispose: jest.fn() };
    const initialize = jest.fn(async () => service);
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const pending = ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first');
    await expect(ProviderWorkspaceRegistry.ensureInitialized(other, 'codex', 'pending')).rejects.toThrow(/owner/);
    expect(await pending).toBe(service);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex', other)).toBeNull();
    expect(ProviderWorkspaceRegistry.getServices('codex', host)).toBe(service);
    await expect(ProviderWorkspaceRegistry.ensureInitialized(other, 'codex', 'ready')).rejects.toThrow(/owner/);
    expect(initialize).toHaveBeenCalledTimes(1);
    await ProviderWorkspaceRegistry.disposeInitialized();
    await expect(ProviderWorkspaceRegistry.ensureInitialized(other, 'codex', 'next')).resolves.toBe(service);
    await ProviderWorkspaceRegistry.disposeInitialized(host);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBe(service);
    expect(service.dispose).toHaveBeenCalledTimes(1);
  });

  it('publishes nothing during hook release and rejects all joiners after disposal', async () => {
    const host = createProviderHost();
    const dispose = jest.fn();
    const initialize = jest.fn(async () => ({ dispose }));
    ProviderWorkspaceRegistry.register('codex', { initialize });
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    host.executionLifecycleRegistry.registerTransitionHook('codex', { afterTransition: () => gate });
    const first = ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first');
    await flushAsyncWork();
    expect(initialize).toHaveBeenCalledTimes(1);
    const exposed = ProviderWorkspaceRegistry.getIfInitialized('codex');
    const joined = ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'join');
    const results = Promise.allSettled([first, joined]);
    await ProviderWorkspaceRegistry.disposeInitialized();
    finish();
    const settled = await results;
    expect(exposed).toBeNull();
    expect(settled.map(result => result.status)).toEqual(['rejected', 'rejected']);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBeNull();
  });

  it('disposes a failed transition candidate and retries with fresh services', async () => {
    const host = createProviderHost();
    const failed = { dispose: jest.fn() };
    const ready = { dispose: jest.fn() };
    const initialize = jest.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce(ready);
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const unregister = host.executionLifecycleRegistry.registerTransitionHook('codex', {
      afterTransition: async () => { throw new Error('hook failed'); },
    });
    await expect(ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first')).rejects.toThrow('hook failed');
    expect(failed.dispose).toHaveBeenCalledTimes(1);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBeNull();
    unregister();
    await expect(ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'retry')).resolves.toBe(ready);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent provider initialization', async () => {
    const initialize = jest.fn(async () => ({ commandCatalog: {} as any }));
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = createProviderHost();

    await Promise.all([
      ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first'),
      ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'second'),
    ]);

    expect(initialize).toHaveBeenCalledTimes(1);
  });

  it('allows provider initialization to retry after failure', async () => {
    const initialize = jest.fn()
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce({ commandCatalog: {} as any });
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = createProviderHost();

    await expect(
      ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first'),
    ).rejects.toThrow('temporary failure');
    await expect(
      ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'retry'),
    ).resolves.toHaveProperty('commandCatalog');

    expect(initialize).toHaveBeenCalledTimes(2);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).not.toBeNull();
  });

  it('keeps registrations available after disposing initialized services', async () => {
    const dispose = jest.fn();
    const initialize = jest.fn(async () => ({ dispose }));
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = createProviderHost();

    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first');
    await ProviderWorkspaceRegistry.disposeInitialized();
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'second');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it('reinitializes a provider after its assigned services are cleared', async () => {
    const initialize = jest.fn(async () => ({ commandCatalog: {} as any }));
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = createProviderHost();

    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'first');
    ProviderWorkspaceRegistry.setServices('codex', undefined);
    await ProviderWorkspaceRegistry.ensureInitialized(host, 'codex', 'second');

    expect(initialize).toHaveBeenCalledTimes(2);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).not.toBeNull();
  });

  it.each(['throw', 'reject'] as const)('disposes every initialized provider after a cleanup %s', async failure => {
    const registeredDuringCleanup: unknown[] = [];
    const disposeClaude = jest.fn(() => {
      registeredDuringCleanup.push(
        ProviderWorkspaceRegistry.getIfInitialized('claude'),
        ProviderWorkspaceRegistry.getIfInitialized('codex'),
      );
      if (failure === 'throw') throw new Error('cleanup failed');
      return Promise.reject(new Error('cleanup failed'));
    });
    const disposeCodex = jest.fn().mockResolvedValue(undefined);
    ProviderWorkspaceRegistry.setServices('claude', { dispose: disposeClaude });
    ProviderWorkspaceRegistry.setServices('codex', { dispose: disposeCodex });

    await expect(ProviderWorkspaceRegistry.disposeInitialized()).resolves.toBeUndefined();

    expect(disposeClaude).toHaveBeenCalledTimes(1);
    expect(disposeCodex).toHaveBeenCalledTimes(1);
    expect(registeredDuringCleanup).toEqual([null, null]);
    expect(ProviderWorkspaceRegistry.getIfInitialized('claude')).toBeNull();
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBeNull();
  });

  it('disposes services that finish initializing after provider disposal', async () => {
    let finishInitialization!: (services: { dispose: jest.Mock }) => void;
    const dispose = jest.fn().mockResolvedValue(undefined);
    const initialize = jest.fn(() => new Promise<{ dispose: jest.Mock }>((resolve) => {
      finishInitialization = resolve;
    }));
    ProviderWorkspaceRegistry.register('codex', { initialize });
    const host = createProviderHost();

    const initialization = ProviderWorkspaceRegistry.ensureInitialized(
      host,
      'codex',
      'cold-start',
    );
    await flushAsyncWork();
    expect(initialize).toHaveBeenCalledTimes(1);
    await ProviderWorkspaceRegistry.disposeInitialized();
    const replacement = { dispose: jest.fn() };
    ProviderWorkspaceRegistry.register('codex', { initialize: async () => replacement });
    await ProviderWorkspaceRegistry.ensureInitialized(createProviderHost(), 'codex', 'restart');
    finishInitialization({ dispose });
    await expect(initialization).rejects.toThrow(/superseded/);

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(ProviderWorkspaceRegistry.getIfInitialized('codex')).toBe(replacement);
    expect(replacement.dispose).not.toHaveBeenCalled();
  });

  it('prepares provider settings through initialized workspace services', async () => {
    const prepareSettings = jest.fn().mockResolvedValue(undefined);
    ProviderWorkspaceRegistry.setServices('codex', { prepareSettings });

    await ProviderWorkspaceRegistry.prepareSettings('codex');

    expect(prepareSettings).toHaveBeenCalledTimes(1);
  });

  it('runs cold provider initialization inside the execution lifecycle transition', async () => {
    const host = createProviderHost();
    const events: string[] = [];
    host.executionLifecycleRegistry.registerTransitionHook('grok', {
      beforeTransition: () => {
        events.push('before');
      },
      afterTransition: () => {
        events.push('after');
      },
    });
    ProviderWorkspaceRegistry.register('grok', {
      initialize: jest.fn(async () => {
        events.push('initialize');
        return { commandCatalog: {} as any };
      }),
    });

    await ProviderWorkspaceRegistry.ensureInitialized(host, 'grok', 'cold-query');

    expect(events).toEqual(['before', 'initialize', 'after']);
    expect(host.executionLifecycleRegistry.getProviderGeneration('grok')).toBe(1);
  });

  it('rejects a nested transition started by async provider initialization', async () => {
    const host = createProviderHost();
    const nestedMutation = jest.fn(async () => undefined);
    ProviderWorkspaceRegistry.register('grok', {
      initialize: jest.fn(async (context) => {
        await Promise.resolve();
        await context.plugin.runProviderExecutionTransition(
          ['grok'],
          nestedMutation,
          context.transitionScope,
        );
        return { commandCatalog: {} as any };
      }),
    });

    const initialization = ProviderWorkspaceRegistry.ensureInitialized(
      host,
      'grok',
      'nested-transition',
    );
    const outcome = await Promise.race([
      initialization.then(
        () => ({ kind: 'resolved' as const }),
        (error: unknown) => ({ kind: 'rejected' as const, error }),
      ),
      new Promise<{ kind: 'timeout' }>((resolve) => {
        setTimeout(() => resolve({ kind: 'timeout' }), 100);
      }),
    ]);

    expect(outcome).toMatchObject({
      kind: 'rejected',
      error: {
        providerId: 'grok',
        retryable: true,
      },
    });
    expect(nestedMutation).not.toHaveBeenCalled();
  });
});
