import '@/providers';

import { OfficialSkillManager } from '@/features/settings/OfficialSkillManager';
import type { SettingsFeatureHost } from '@/features/settings/SettingsFeatureHost';

function setup(providerId: string, names: string[], status = 'ready') {
  const tab = { id: 'test', providerId };
  const getProviderCommandDiscovery = jest.fn(async () => ({
    status, items: names.map(name => ({ name, providerId, kind: 'skill', insertPrefix: '/' })),
  }));
  const host = {
    settings: {},
    getView: () => ({ getActiveTab: () => tab, getTabManager: () => ({ getProviderCommandDiscovery }) }),
  } as unknown as SettingsFeatureHost;
  return new OfficialSkillManager(host);
}

it.each([
  ['pi', 'skill:knap'], ['omp', 'skill:agents/knap'], ['deepseek', 'knap'],
  ['cursor', 'knap'], ['grok', 'knap'], ['opencode', 'knap'],
])('keeps the advertised %s invocation when identifying an official skill', async (id, name) => {
  const result = await setup(id, [name]).discover(id, new AbortController().signal);
  expect(result?.get('knap')).toBe('/' + name);
});

it('prefers the direct OMP invocation and ignores unrelated namespaces', async () => {
  const result = await setup('omp', ['skill:knap', 'skill:agents/knap', 'skill:other/defuddle'])
    .discover('omp', new AbortController().signal);
  expect(result?.get('knap')).toBe('/skill:knap');
  expect(result?.has('defuddle')).toBe(false);
});

it('distinguishes missing session metadata from an empty catalog', async () => {
  await expect(setup('deepseek', [], 'requires-session').discover('deepseek', new AbortController().signal))
    .resolves.toBeNull();
});

it('does not label a built-in command or disabled entry as an invocable skill', async () => {
  const tab = { id: 'chat', providerId: 'pi' };
  const items = [
    { providerId: 'pi', name: 'skill:knap', insertPrefix: '/', scope: 'builtin' },
    { providerId: 'pi', name: 'skill:defuddle', insertPrefix: '/', userInvocable: false },
    { providerId: 'pi', name: 'skill:json-canvas', insertPrefix: '/' },
  ];
  const host = {
    settings: { hiddenProviderCommands: { pi: ['skill:json-canvas'] } },
    getView: () => ({
      getActiveTab: () => tab,
      getTabManager: () => ({ getProviderCommandDiscovery: async () => ({ status: 'ready', items }) }),
    }),
  } as unknown as SettingsFeatureHost;
  expect((await new OfficialSkillManager(host).discover('pi', new AbortController().signal))?.size).toBe(0);
});
