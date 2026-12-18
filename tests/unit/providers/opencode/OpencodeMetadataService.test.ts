import { createOpencodeWorkerHost } from '@/providers/opencode/app/OpencodeWorkerHost';
import {
  type OpencodeMetadataProbe,
  OpencodeMetadataService,
  type OpencodeMetadataWarmResult,
} from '@/providers/opencode/metadata/OpencodeMetadataService';
import { getOpencodeProviderSettings } from '@/providers/opencode/settings';

function createPlugin(): any {
  const instance: any = {
    executionLifecycleRegistry: {
      registerTransitionHook: jest.fn(() => jest.fn()),
    },
    mutateSettings: jest.fn(async (mutation) => mutation(instance.settings)),
    notifyProviderChatOptionsChanged: jest.fn(),
    settings: {
      providerConfigs: {
        opencode: {
          discoveredModels: [],
          visibleModels: [],
        },
      },
    },
  };
  return instance;
}

const plugin = createPlugin();

function createProbe(overrides: Partial<OpencodeMetadataProbe> = {}): OpencodeMetadataProbe {
  return {
    dispose: jest.fn(async () => undefined),
    loadCatalog: jest.fn(async () => ({
      commands: [{ id: 'acp:review', name: 'review', content: '' }],
      configOptions: [],
      models: {
        availableModels: [{
          modelId: 'anthropic/claude',
          name: 'Claude',
        }],
        currentModelId: 'anthropic/claude',
      },
    })),
    warmModel: jest.fn(async (): Promise<OpencodeMetadataWarmResult> => ({
      configOptions: [{
        category: 'thought_level',
        currentValue: 'high',
        id: 'effort',
        name: 'Effort',
        options: [
          { name: 'Low', value: 'low' },
          { name: 'High', value: 'high' },
        ],
        type: 'select',
      }],
      rawModelId: 'anthropic/claude',
    })),
    ...overrides,
  };
}

describe('OpencodeMetadataService', () => {
  it('publishes catalog updates after the initial discovery and stops observation on disposal', async () => {
    const host = createPlugin();
    let notify!: () => Promise<void>;
    let observedSignal!: AbortSignal;
    const probe = createProbe({
      watchCatalog: jest.fn(async (callback, signal) => {
        notify = callback;
        observedSignal = signal;
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      }),
    });
    const commandCatalog = { setCommandSnapshot: jest.fn() };
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(host, 'metadata'), { createProbe: () => probe, commandCatalog });
    expect(await service.loadCatalog()).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(notify).toBeDefined();
    await notify();
    expect(commandCatalog.setCommandSnapshot).toHaveBeenCalledTimes(2);
    await service.dispose();
    expect(observedSignal.aborted).toBe(true);
  });
  it('refreshes the model catalog inside an owned CLI transition without waiting on its own fence', async () => {
    const host = createPlugin();
    const probe = createProbe();
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(host, 'metadata'), { createProbe: () => probe });
    const hook = host.executionLifecycleRegistry.registerTransitionHook.mock.calls[0][1];
    await hook.beforeTransition();
    expect(await service.loadCatalog(undefined, { providerTransitionOwner: true })).toBe(true);
    expect(getOpencodeProviderSettings(host.settings).discoveredModels).toHaveLength(1);
    expect(getOpencodeProviderSettings(host.settings).visibleModels).toEqual([]);
    await hook.afterTransition();
    await service.dispose();
  });

  it('does not publish a metadata projection after its lifecycle signal is aborted', async () => {
    const host = createPlugin();
    const controller = new AbortController();
    const probe = createProbe({ loadCatalog: async (_signal, onMetadata) => {
      controller.abort();
      await onMetadata?.({ models: { availableModels: [{ modelId: 'new', name: 'New' }], currentModelId: 'new' } });
      return { commands: [] };
    } });
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(host, 'metadata'), { createProbe: () => probe });
    expect(await service.loadCatalog(controller.signal, { providerTransitionOwner: true })).toBe(false);
    expect(host.mutateSettings).not.toHaveBeenCalled();
    await service.dispose();
  });

  it('publishes native modes before waiting for command discovery to finish', async () => {
    let finishCatalog!: (catalog: Awaited<ReturnType<OpencodeMetadataProbe['loadCatalog']>>) => void;
    let resolveProjected!: () => void;
    const projected = new Promise<void>(resolve => { resolveProjected = resolve; });
    const probe = createProbe({
      loadCatalog: jest.fn(async (_signal, onMetadata) => {
        await onMetadata?.({
          modes: {
            availableModes: [
              { id: 'build', name: 'Build' },
              { id: 'plan', name: 'Plan' },
            ],
            currentModeId: 'build',
          },
        });
        resolveProjected();
        return await new Promise(resolve => { finishCatalog = resolve; });
      }),
    });
    const metadataPlugin = createPlugin();
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(metadataPlugin, 'metadata'), {
      createProbe: () => probe,
    });

    const loading = service.loadCatalog();
    await projected;

    expect(getOpencodeProviderSettings(metadataPlugin.settings).availableModes).toEqual([
      { id: 'build', name: 'Build' },
      { id: 'plan', name: 'Plan' },
    ]);
    expect(metadataPlugin.notifyProviderChatOptionsChanged).toHaveBeenCalledWith('opencode');

    finishCatalog({ commands: [], modes: { availableModes: [], currentModeId: '' } });
    await expect(loading).resolves.toBe(true);
    await service.dispose();
  });

  it('uses an isolated probe, publishes commands, and persists discovered models', async () => {
    const probe = createProbe();
    const commandCatalog = { setCommandSnapshot: jest.fn() };
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(plugin, 'metadata'), {
      commandCatalog,
      createProbe: jest.fn(() => probe),
    });

    await expect(service.loadCatalog()).resolves.toBe(true);
    await expect(service.loadCommands()).resolves.toEqual([
      { id: 'acp:review', name: 'review', content: '' },
    ]);

    expect(getOpencodeProviderSettings(plugin.settings).discoveredModels).toEqual([
      { label: 'Claude', rawId: 'anthropic/claude' },
    ]);
    expect(commandCatalog.setCommandSnapshot).toHaveBeenCalled();
    expect(probe.loadCatalog).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), 'commands');
    expect(probe.dispose).toHaveBeenCalledTimes(2);
  });

  it('warms detached thought-level metadata without constructing a chat runtime', async () => {
    const probe = createProbe();
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(plugin, 'metadata'), {
      createProbe: () => probe,
    });

    await expect(
      service.warmModelMetadata('opencode:anthropic/claude'),
    ).resolves.toBe(true);

    expect(getOpencodeProviderSettings(plugin.settings).thinkingOptionsByModel).toEqual({
      'anthropic/claude': [
        { label: 'Low', value: 'low' },
        { label: 'High', value: 'high' },
      ],
    });
  });

  it('aborts and disposes every in-flight isolated probe during invalidation', async () => {
    let rejectLoad!: (error: Error) => void;
    const probe = createProbe({
      loadCatalog: jest.fn((_signal) => new Promise((_resolve, reject) => {
        rejectLoad = reject;
      })),
    });
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(plugin, 'metadata'), {
      createProbe: () => probe,
    });

    const load = service.loadCatalog();
    await Promise.resolve();
    const invalidation = service.invalidate();
    rejectLoad(new Error('aborted'));

    await expect(load).resolves.toBe(false);
    await invalidation;
    expect(probe.dispose).toHaveBeenCalledTimes(1);
  });

  it('registers transition invalidation and unregisters it on disposal', async () => {
    let beforeTransition!: () => Promise<void>;
    const unregister = jest.fn();
    const transitionPlugin = createPlugin();
    transitionPlugin.executionLifecycleRegistry.registerTransitionHook
      .mockImplementation((_providerId: string, hook: {
        beforeTransition(): Promise<void>;
      }) => {
        beforeTransition = hook.beforeTransition;
        return unregister;
      });
    let rejectLoad!: (error: Error) => void;
    const probe = createProbe({
      loadCatalog: jest.fn(() => new Promise((_resolve, reject) => {
        rejectLoad = reject;
      })),
    });
    const commandCatalog = { setCommandSnapshot: jest.fn() };
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(transitionPlugin, 'metadata'), {
      commandCatalog,
      createProbe: () => probe,
    });
    const load = service.loadCatalog();
    await Promise.resolve();

    const transition = beforeTransition();
    rejectLoad(new Error('transition'));
    await transition;
    await load;

    expect(
      transitionPlugin.executionLifecycleRegistry.registerTransitionHook,
    ).toHaveBeenCalledWith('opencode', {
      afterTransition: expect.any(Function),
      beforeTransition: expect.any(Function),
    });
    expect(commandCatalog.setCommandSnapshot).toHaveBeenCalledWith([]);
    expect(probe.dispose).toHaveBeenCalledTimes(1);

    await service.dispose();
    expect(unregister).toHaveBeenCalledTimes(1);
  });

  it('fences every metadata entrypoint until the transition mutation completes', async () => {
    let beforeTransition!: () => Promise<void>;
    let afterTransition!: () => Promise<void>;
    const transitionPlugin = createPlugin();
    transitionPlugin.executionLifecycleRegistry.registerTransitionHook
      .mockImplementation((_providerId: string, hook: {
        afterTransition(): Promise<void>;
        beforeTransition(): Promise<void>;
      }) => {
        afterTransition = hook.afterTransition;
        beforeTransition = hook.beforeTransition;
        return jest.fn();
      });
    let environment = 'environment-a';
    const probeEnvironments: string[] = [];
    const createProbeFactory = jest.fn(() => {
      probeEnvironments.push(environment);
      return createProbe();
    });
    const commandCatalog = { setCommandSnapshot: jest.fn() };
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(transitionPlugin, 'metadata'), {
      commandCatalog,
      createProbe: createProbeFactory,
    });

    await beforeTransition();
    transitionPlugin.mutateSettings.mockClear();
    commandCatalog.setCommandSnapshot.mockClear();
    const catalog = service.loadCatalog();
    const commands = service.discoverCommands();
    const warm = service.warmModelMetadata('opencode:anthropic/claude');
    await Promise.resolve();

    expect(createProbeFactory).not.toHaveBeenCalled();
    expect(transitionPlugin.mutateSettings).not.toHaveBeenCalled();
    expect(commandCatalog.setCommandSnapshot).not.toHaveBeenCalled();

    environment = 'environment-b';
    await afterTransition();
    await expect(Promise.all([catalog, commands, warm])).resolves.toEqual([
      true,
      expect.objectContaining({ loaded: true }),
      true,
    ]);
    expect(probeEnvironments).toEqual([
      'environment-b',
      'environment-b',
      'environment-b',
    ]);

    await service.dispose();
  });

  it('releases aborted and disposed callers waiting behind the transition fence', async () => {
    let beforeTransition!: () => Promise<void>;
    let afterTransition!: () => Promise<void>;
    const transitionPlugin = createPlugin();
    transitionPlugin.executionLifecycleRegistry.registerTransitionHook
      .mockImplementation((_providerId: string, hook: {
        afterTransition(): Promise<void>;
        beforeTransition(): Promise<void>;
      }) => {
        afterTransition = hook.afterTransition;
        beforeTransition = hook.beforeTransition;
        return jest.fn();
      });
    const createProbeFactory = jest.fn(() => createProbe());
    const service = new OpencodeMetadataService(createOpencodeWorkerHost(transitionPlugin, 'metadata'), {
      createProbe: createProbeFactory,
    });

    await beforeTransition();
    const controller = new AbortController();
    const aborted = service.loadCatalog(controller.signal);
    const disposed = service.loadCatalog();
    controller.abort();

    await expect(aborted).resolves.toBe(false);
    await service.dispose();
    await expect(disposed).resolves.toBe(false);
    expect(createProbeFactory).not.toHaveBeenCalled();
    await afterTransition();
  });
});
