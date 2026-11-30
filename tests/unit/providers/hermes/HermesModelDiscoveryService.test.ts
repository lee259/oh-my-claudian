import { HermesModelDiscoveryService } from '@/providers/hermes/metadata/HermesModelDiscoveryService';

describe('Hermes model discovery', () => {
  it('collects commands from an isolated ACP session and releases it', async () => {
    let options: any;
    const kernel = { connect: jest.fn(), openSession: jest.fn().mockImplementation(async () => {
      options.onNotification({ sessionId: 'probe', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'help', description: 'Help' }] } });
      return { sessionId: 'probe' };
    }), dispose: jest.fn() };
    const disposeHome = jest.fn();
    const plugin = { settings: {}, app: { vault: { adapter: { basePath: '/vault' } } }, getActiveEnvironmentVariables: () => '' } as never;
    const service = new HermesModelDiscoveryService(plugin, { createKernel: value => { options = value; return kernel as never; }, isolate: async () => ({ home: '/isolated', dispose: disposeHome }) });
    expect(await service.discoverCommands()).toEqual([expect.objectContaining({ name: 'help' })]);
    expect(kernel.dispose).toHaveBeenCalled();
    expect(disposeHome).toHaveBeenCalled();
  });
  it('returns an empty command catalog when an older Hermes does not advertise commands', async () => {
    jest.useFakeTimers();
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { setTimeout, clearTimeout } });
    try {
      const kernel = { connect: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 'probe' }), dispose: jest.fn() };
      const plugin = { settings: {}, app: { vault: { adapter: { basePath: '/vault' } } }, getActiveEnvironmentVariables: () => '' } as never;
      const service = new HermesModelDiscoveryService(plugin, { createKernel: () => kernel as never, isolate: async () => ({ home: '/isolated', dispose: jest.fn() }) });
      const result = service.discoverCommands();
      await jest.advanceTimersByTimeAsync(1500);
      await expect(result).resolves.toEqual([]);
      expect(kernel.dispose).toHaveBeenCalled();
    } finally { Reflect.deleteProperty(globalThis, 'window'); jest.useRealTimers(); }
  });
  it('waits for aborted probe shutdown before removing its isolated home', async () => {
    let finishConnect!: () => void;
    let finishDispose!: () => void;
    const connect = new Promise<void>(resolve => { finishConnect = resolve; });
    const disposing = new Promise<void>(resolve => { finishDispose = resolve; });
    const kernel = { connect: jest.fn().mockReturnValue(connect), dispose: jest.fn().mockImplementation(() => { finishConnect(); return disposing; }) };
    const disposeHome = jest.fn();
    const plugin = { settings: {}, app: { vault: { adapter: { basePath: '/vault' } } }, getActiveEnvironmentVariables: () => '' } as never;
    const service = new HermesModelDiscoveryService(plugin, { createKernel: () => kernel as never, isolate: async () => ({ home: '/isolated', dispose: disposeHome }) });
    const controller = new AbortController();
    const result = service.discoverCommands(controller.signal);
    await new Promise(resolve => setTimeout(resolve, 0));
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(disposeHome).not.toHaveBeenCalled();
    finishDispose();
    await expect(result).rejects.toThrow();
    expect(disposeHome).toHaveBeenCalled();
  });
  it('discovers provider-qualified model IDs in an isolated session and disposes it', async () => {
    const kernel = { connect: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 'probe', models: { currentModelId: 'custom:one', availableModels: [{ modelId: 'custom:one', name: 'One' }] } }), dispose: jest.fn() };
    const isolate = jest.fn().mockResolvedValue({ home: '/isolated', dispose: jest.fn() });
    const plugin = { settings: {}, app: { vault: { adapter: { basePath: '/vault' } } }, getActiveEnvironmentVariables: () => '' } as never;
    const service = new HermesModelDiscoveryService(plugin, { createKernel: () => kernel as never, isolate });
    expect(await service.discover()).toEqual([{ rawId: 'custom:one', label: 'One' }]);
    expect(kernel.dispose).toHaveBeenCalled();
    expect((await isolate.mock.results[0].value).dispose).toHaveBeenCalled();
  });
  it('removes the isolated home even if kernel disposal fails', async () => {
    const disposeHome = jest.fn();
    const kernel = { connect: jest.fn(), openSession: jest.fn().mockResolvedValue({ sessionId: 'probe' }), dispose: jest.fn().mockRejectedValue(new Error('dispose failed')) };
    const plugin = { settings: {}, app: { vault: { adapter: { basePath: '/vault' } } }, getActiveEnvironmentVariables: () => '' } as never;
    const service = new HermesModelDiscoveryService(plugin, { createKernel: () => kernel as never, isolate: async () => ({ home: '/isolated', dispose: disposeHome }) });
    await expect(service.discover()).rejects.toThrow('dispose failed');
    expect(disposeHome).toHaveBeenCalled();
  });
});
