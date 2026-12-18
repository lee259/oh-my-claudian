import { createMetadataProbeHost, createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { ProviderHost } from '@/core/providers/ProviderHost';

function fixture() {
  const resolve = jest.fn(async () => '/cli');
  const settings = {
    systemPrompt: 'prompt', userName: 'author', sharedEnvironmentVariables: 'SHARED=ok',
    providerConfigs: { pi: { environmentVariables: 'PI=ok', nested: { value: 1 } }, other: { key: 'secret' } },
    savedProviderModel: { pi: 'pi/my-choice', other: 'private' },
    providerAdditionalArguments: { pi: '--user', other: '--private' },
    unrelated: 'private',
  };
  const plugin = {
    app: { vault: { adapter: { basePath: '/vault' } } }, settings,
    getResolvedProviderCliPath: resolve, getActiveEnvironmentVariables: jest.fn(() => 'PI=ok'),
    storage: {}, executionLifecycleRegistry: {}, obsidianWorkspace: {}, obsidianWorkspaceToolBridge: {},
    mutateSettings: jest.fn(), saveSettings: jest.fn(),
  } as unknown as ProviderHost;
  return { plugin, resolve, settings };
}

it('restricts execution to a detached, live projection for one provider', async () => {
  const { plugin, resolve, settings } = fixture();
  const host = createProviderWorkerHost(plugin, 'pi');
  for (const key of ['app', 'storage', 'executionLifecycleRegistry', 'saveSettings', 'mutateSettings', 'obsidianWorkspace']) {
    expect(host).not.toHaveProperty(key);
  }
  expect(host.vaultPath).toBe('/vault');
  expect(JSON.stringify(host.settings)).not.toMatch(/secret|private/);
  expect(host.settings).toMatchObject({ systemPrompt: 'prompt', savedProviderModel: { pi: 'pi/my-choice' } });
  const copy = host.settings.providerConfigs.pi!;
  (copy.nested as { value: number }).value = 2;
  expect(settings.providerConfigs.pi.nested.value).toBe(1);
  settings.systemPrompt = 'latest';
  expect(host.settings.systemPrompt).toBe('latest');
  expect(() => host.getActiveEnvironmentVariables('other')).toThrow();
  await expect(host.getResolvedProviderCliPath('other')).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
  await expect(host.getResolvedProviderCliPath('pi')).resolves.toBe('/cli');
});

it('omits prompt content, user data and workspace tools from metadata probes', () => {
  const { plugin } = fixture();
  const host = createProviderWorkerHost(plugin, 'pi', 'metadata');
  expect(host).not.toHaveProperty('obsidianWorkspaceToolBridge');
  expect(JSON.stringify(host.settings)).not.toMatch(/prompt|author|secret|private/);
});

it('drops execution privileges when a role change spawns a nested probe', () => {
  const { plugin } = fixture();
  const execution = createProviderWorkerHost(plugin, 'omp', 'bridge');
  const nested = createMetadataProbeHost(execution);
  expect(nested).not.toHaveProperty('obsidianWorkspaceToolBridge');
  expect(nested.settings.systemPrompt).toBe('');
  expect(nested.settings.userName).toBe('');
  expect(nested.vaultPath).toBe('/vault');
});
