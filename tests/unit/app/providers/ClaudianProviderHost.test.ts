import { ClaudianProviderHost } from '@/app/providers/ClaudianProviderHost';
import { SettingsCoordinator } from '@/app/settings/SettingsCoordinator';
import type { ProviderExecutionTransitionScope } from '@/core/execution';
import type ClaudianPlugin from '@/main';

function createPlugin(overrides: Record<string, unknown> = {}): ClaudianPlugin {
  return {
    app: {},
    executionLifecycleRegistry: {},
    settings: {},
    storage: {},
    manifest: { version: '1.2.3' },
    saveSettings: jest.fn(async () => undefined),
    loadData: jest.fn(async () => ({})),
    saveData: jest.fn(async () => undefined),
    normalizeModelVariantSettings: jest.fn(() => false),
    getActiveEnvironmentVariables: jest.fn(() => 'OPENAI_API_KEY=test'),
    getEnvironmentVariablesForScope: jest.fn(() => 'SHARED=value'),
    applyEnvironmentVariables: jest.fn(async () => undefined),
    applyEnvironmentVariablesBatch: jest.fn(async () => undefined),
    applyProviderRuntimeSettings: jest.fn(async () => undefined),
    getResolvedProviderCliPath: jest.fn(() => '/usr/bin/provider'),
    runProviderExecutionTransition: jest.fn(
      async (_providerIds: string[], mutation: () => Promise<unknown>) => mutation(),
    ),
    notifyProviderChatOptionsChanged: jest.fn(),
    getAllViews: jest.fn(() => []),
    getView: jest.fn(() => null),
    ...overrides,
  } as unknown as ClaudianPlugin;
}

describe('ClaudianProviderHost', () => {
  it('delegates provider capabilities without exposing plugin lifecycle APIs', async () => {
    const trace: string[] = [];
    const plugin = createPlugin({
      saveSettings: jest.fn(async () => { trace.push('save'); }),
      applyEnvironmentVariables: jest.fn(async () => { trace.push('environment'); }),
      getResolvedProviderCliPath: jest.fn(() => {
        trace.push('cli');
        return '/usr/bin/codex';
      }),
    });
    const host = new ClaudianProviderHost(plugin);

    await host.saveSettings();
    await host.applyEnvironmentVariables('provider:codex', 'OPENAI_API_KEY=test');
    await expect(host.getResolvedProviderCliPath('codex')).resolves.toBe('/usr/bin/codex');

    expect(trace).toEqual(['save', 'environment', 'cli']);
    expect('registerView' in host).toBe(false);
    expect('addCommand' in host).toBe(false);
  });

  it('routes provider chat-option changes through the application reconciliation boundary', () => {
    const notifyProviderChatOptionsChanged = jest.fn();
    const plugin = createPlugin({
      notifyProviderChatOptionsChanged,
    });
    const host = new ClaudianProviderHost(plugin);

    host.notifyProviderChatOptionsChanged('codex');

    expect(notifyProviderChatOptionsChanged).toHaveBeenCalledWith('codex');
  });

  it('delegates execution transitions through the application lifecycle registry', async () => {
    const executionLifecycleRegistry = {};
    const mutation = jest.fn(async () => 'result');
    const runProviderExecutionTransition = jest.fn(
      async (_providerIds: string[], callback: () => Promise<string>) => callback(),
    );
    const plugin = createPlugin({
      executionLifecycleRegistry,
      runProviderExecutionTransition,
    });
    const host = new ClaudianProviderHost(plugin);

    expect(host.executionLifecycleRegistry).toBe(executionLifecycleRegistry);
    await expect(
      host.runProviderExecutionTransition(['opencode', 'claude'], mutation),
    ).resolves.toBe('result');

    expect(runProviderExecutionTransition).toHaveBeenCalledWith(
      ['opencode', 'claude'],
      mutation,
    );

    const parentScope = {
      providerIds: ['claude'],
    } as unknown as ProviderExecutionTransitionScope;
    await host.runProviderExecutionTransition(
      ['codex'],
      mutation,
      parentScope,
    );
    expect(runProviderExecutionTransition).toHaveBeenLastCalledWith(
      ['codex'],
      mutation,
      parentScope,
    );
  });

  it('delegates atomic provider runtime settings changes', async () => {
    const mutation = jest.fn();
    const onApplied = jest.fn();
    const applyProviderRuntimeSettings = jest.fn(async () => undefined);
    const plugin = createPlugin({ applyProviderRuntimeSettings });
    const host = new ClaudianProviderHost(plugin);

    await host.applyProviderRuntimeSettings(['codex'], mutation, onApplied);

    expect(applyProviderRuntimeSettings).toHaveBeenCalledWith(
      ['codex'],
      mutation,
      onApplied,
    );
  });

});

describe('runtime config isolation', () => {
  function setup() {
    const settings = {
      providerConfigs: { codex: { modelAliases: { model: 'Original' } } },
      userName: '',
    };
    const persist = jest.fn(async () => {});
    const coordinator = new SettingsCoordinator(settings, persist);
    const host = new ClaudianProviderHost(createPlugin({
      settings,
      mutateSettings: coordinator.mutate.bind(coordinator),
      mutateSettingsConditionally: coordinator.mutateConditionally.bind(coordinator),
    }));
    return { settings, persist, host, runtime: host.getRuntimeHost('codex'), writer: host.getRuntimeConfigWriter('codex') };
  }

  it('does not give session readers the catalog writer or notification authority', () => {
    const { runtime } = setup();
    expect(runtime).not.toHaveProperty('updateConfig');
    expect(runtime).not.toHaveProperty('notifyChatOptionsChanged');
    expect(runtime).not.toHaveProperty('settings');
    expect(runtime).not.toHaveProperty('storage');
  });

  it('keeps nested runtime reads out of unrelated settings saves', async () => {
    const { settings, host, runtime } = setup();
    const aliases = runtime.config.modelAliases as Record<string, string>;
    aliases.model = 'Changed outside the transaction';
    await host.mutateSettings(current => { current.userName = 'New'; });
    expect(settings.providerConfigs.codex.modelAliases.model).toBe('Original');
  });

  it('waits for an asynchronous decision and discards declined nested changes', async () => {
    const { settings, persist, writer } = setup();
    const changed = await writer.updateConfig(async config => {
      await Promise.resolve();
      (config.modelAliases as Record<string, string>).model = 'Declined';
      return false;
    });
    expect(changed).toBe(false);
    expect(persist).not.toHaveBeenCalled();
    expect(settings.providerConfigs.codex.modelAliases.model).toBe('Original');
  });

  it('commits accepted updates once without retaining caller-owned nested values', async () => {
    const { settings, persist, writer } = setup();
    const aliases = { model: 'Saved' };
    expect(await writer.updateConfig(async config => {
      await Promise.resolve();
      config.modelAliases = aliases;
      return true;
    })).toBe(true);
    aliases.model = 'Later';
    expect(persist).toHaveBeenCalledTimes(1);
    expect(settings.providerConfigs.codex.modelAliases.model).toBe('Saved');
  });
});
