import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import type { ProviderHost } from '@/core/providers/ProviderHost';

it('limits launch access to committed inputs for one provider and forwards CLI context', async () => {
  const source = {
    app: { vault: { adapter: { basePath: '/vault' } } },
    settings: {
      providerConfigs: { a: { nested: { value: 1 } }, b: { other: true } },
      providerAdditionalArguments: { a: '--flag\nvalue', b: '--unrelated' },
    },
    getActiveEnvironmentVariables: (id: string) => 'env-' + id,
    getResolvedProviderCliPath: jest.fn().mockResolvedValue('/bin/a'),
    saveData: jest.fn(),
  };
  const launch = createProviderLaunchHost(source as unknown as ProviderHost, 'a');
  expect(launch).not.toHaveProperty('app');
  expect(launch).not.toHaveProperty('settings');
  expect(launch).not.toHaveProperty('updateConfig');
  expect(launch).not.toHaveProperty('saveData');
  expect(launch.config).toEqual({ nested: { value: 1 } });
  (launch.config.nested as { value: number }).value = 2;
  expect(source.settings.providerConfigs.a.nested.value).toBe(1);
  source.settings.providerConfigs.a.nested.value = 3;
  expect(launch.config.nested).toEqual({ value: 3 });
  expect(launch.environmentText).toBe('env-a');
  expect(launch.additionalArguments).toEqual(['--flag', 'value']);
  expect(launch.workingDirectory).toBe('/vault');
  const context = { providerTransitionOwner: true } as const;
  await expect(launch.resolveCliPath(context)).resolves.toBe('/bin/a');
  expect(source.getResolvedProviderCliPath).toHaveBeenCalledWith('a', context);
});
