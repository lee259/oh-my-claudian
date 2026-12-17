import '@/providers';

import { DEFAULT_CLAUDIAN_SETTINGS } from '@/app/settings/defaultSettings';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { createClaudeCatalogHost } from '@/providers/claude/app/ClaudeCatalogHost';
import { createCodexCatalogHost, createCodexDiscoveryHost } from '@/providers/codex/app/CodexCatalogHost';
import { createDeepSeekCatalogHost } from '@/providers/deepseek/app/DeepSeekCatalogHost';
import { createGrokCatalogHost, createGrokDiscoveryHost } from '@/providers/grok/app/GrokCatalogHost';
import { createPiDiscoveryHost } from '@/providers/pi/app/PiDiscoveryHost';

describe('model discovery authority', () => {
  const settings = { providerConfigs: { codex: { enabled: true }, other: { private: true } } };
  const plugin = { settings, app: { vault: { adapter: { basePath: '/vault' } } },
    mutateSettings: jest.fn(), mutateSettingsConditionally: jest.fn(),
    getActiveEnvironmentVariables: () => 'KEY=value',
  } as unknown as ProviderHost;

  it('never supplies a settings document, vault or unrestricted writer to catalog workers', () => {
    for (const bind of [
      createClaudeCatalogHost, createCodexDiscoveryHost, createCodexCatalogHost,
      createGrokDiscoveryHost, createGrokCatalogHost, createPiDiscoveryHost, createDeepSeekCatalogHost,
    ]) {
      const host = bind(plugin);
      for (const key of ['settings', 'app', 'storage', 'saveData', 'mutateSettings', 'mutateSettingsConditionally']) {
        expect(host).not.toHaveProperty(key);
      }
    }
  });

  it('reads fresh provider state and exposes no writer on discovery-only hosts', () => {
    const host = createCodexDiscoveryHost(plugin);
    expect(host.enabled).toBe(true);
    expect(host).not.toHaveProperty('commit');
    expect(host.launch).not.toHaveProperty('updateConfig');
    expect(host.launch.config).toEqual({ enabled: true });
    settings.providerConfigs.codex.enabled = false;
    expect(host.enabled).toBe(false);
  });
});

it('a catalog proposal cannot change Codex enablement, CLI paths or other providers', async () => {
  const settings = {
    ...structuredClone(DEFAULT_CLAUDIAN_SETTINGS),
    providerConfigs: { codex: { enabled: true, cliPath: '/configured/codex' }, other: { private: true } },
  };
  const plugin = {
    settings,
    mutateSettingsConditionally: async (mutate: (draft: typeof settings) => Promise<boolean>) => mutate(settings),
  } as unknown as ProviderHost;
  const catalog = createCodexCatalogHost(plugin);
  await catalog.commit(async current => ({
    ...current, enabled: false, cliPath: '/ignored', catalogTimestamp: 10,
  }));
  expect(settings.providerConfigs.codex).toMatchObject({ enabled: true, cliPath: '/configured/codex', catalogTimestamp: 10 });
  expect(settings.providerConfigs.other).toEqual({ private: true });
});
