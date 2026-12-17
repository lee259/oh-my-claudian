import { existsSync, readdirSync,readFileSync } from 'node:fs';
import * as path from 'node:path';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { BUILT_IN_PROVIDER_MODULES } from '@/providers';
import { getCodexProviderSettings } from '@/providers/codex/settings';
import { getBuiltInProviderDefaultConfigs } from '@/providers/defaultProviderConfigs';

function getProviderConfig(
  settings: Record<string, unknown>,
  providerId: string,
): Record<string, unknown> {
  const providerConfigs = settings.providerConfigs as Record<string, unknown>;
  return providerConfigs[providerId] as Record<string, unknown>;
}

describe('built-in ProviderModule catalog', () => {
  it('keeps every provider registration, capability owner and scoped guide in sync', () => {
    const root = path.resolve('src/providers');
    const ids = BUILT_IN_PROVIDER_MODULES.map(module => module.id);
    const directories = readdirSync(root).filter(name => existsSync(path.join(root, name, 'registration.ts')));
    expect([...ids].sort()).toEqual(directories.sort());
    expect(ProviderRegistry.getRegisteredProviderIds().sort()).toEqual([...ids].sort());
    const instructions = readFileSync('AGENTS.md', 'utf8');
    for (const module of BUILT_IN_PROVIDER_MODULES) {
      expect(module.capabilities.providerId).toBe(module.id);
      expect(ProviderRegistry.getChatUIConfig(module.id)).toBe(module.chatUIConfig);
      expect(ProviderRegistry.getConversationHistoryService(module.id)).toBe(module.historyService);
      expect(instructions).toContain(`src/providers/${module.id}/AGENTS.md`);
      expect(existsSync(path.join(root, module.id, 'AGENTS.md'))).toBe(true);
    }
  });

  it('routes namespaced Hermes models to Hermes', () => {
    expect(ProviderRegistry.resolveProviderForModel('hermes:custom:model')).toBe('hermes');
  });
  it('is the single ordered source for chat, workspace, and settings composition', () => {
    expect(BUILT_IN_PROVIDER_MODULES.map(module => module.id)).toEqual([
      'antigravity',
      'claude',
      'codex',
      'cursor',
      'grok',
      'opencode',
      'omp',
      'pi',
      'deepseek',
      'hermes',
    ]);
    for (const module of BUILT_IN_PROVIDER_MODULES) {
      expect(module.workspace.initialize).toEqual(expect.any(Function));
      expect(module.settingsStorage.normalizeStored).toEqual(expect.any(Function));
    }
  });

  it('runtime-decodes malformed persisted scalar settings for every provider', () => {
    const malformedSettings: Record<string, unknown> = {
      providerConfigs: Object.fromEntries(BUILT_IN_PROVIDER_MODULES.map(module => [
        module.id,
        {
          cliPath: 7,
          enabled: 'false',
          environmentHash: false,
          environmentVariables: ['SECRET=not-a-string'],
        },
      ])),
    };
    Object.assign(getProviderConfig(malformedSettings, 'claude'), {
      customModels: {},
      defaultModel: {},
      enableBangBash: 1,
      enableChrome: 'true',
      lastModel: [],
      loadUserSettings: 'false',
      safeMode: 'unknown',
    });
    Object.assign(getProviderConfig(malformedSettings, 'codex'), {
      catalogFingerprint: [],
      catalogTimestamp: 'now',
      customModels: {},
      reasoningSummary: 'verbose',
      safeMode: 'danger-full-access',
    });
    Object.assign(getProviderConfig(malformedSettings, 'opencode'), {
      selectedMode: 123,
    });
    Object.assign(getProviderConfig(malformedSettings, 'pi'), {
      toolMode: 'danger-full-access',
    });

    const defaultEnabled: Record<string, boolean> = {
      antigravity: false,
      claude: true,
      codex: false,
      cursor: false,
      grok: false,
      opencode: false,
      omp: false,
      pi: false,
      deepseek: false,
      hermes: false,
    };

    for (const module of BUILT_IN_PROVIDER_MODULES) {
      expect(module.isEnabled(malformedSettings)).toBe(defaultEnabled[module.id]);
    }
    expect(getCodexProviderSettings(malformedSettings).safeMode).toBe('read-only');

    const normalizedSettings: Record<string, unknown> = {};
    for (const module of BUILT_IN_PROVIDER_MODULES) {
      const normalized = module.settingsStorage.normalizeStored(
        normalizedSettings,
        malformedSettings,
      );
      expect(normalized).toBe(true);
      const config = getProviderConfig(normalizedSettings, module.id);
      expect(config.enabled).toBe(defaultEnabled[module.id]);
      expect(config.cliPath).toEqual(expect.any(String));
      expect(config.environmentHash).toEqual(expect.any(String));
      expect(config.environmentVariables).toEqual(expect.any(String));
    }

    expect(getProviderConfig(normalizedSettings, 'claude')).toMatchObject({
      customModels: expect.any(String),
      defaultModel: expect.any(String),
      enableBangBash: false,
      enableChrome: false,
      lastModel: expect.any(String),
      loadUserSettings: true,
      safeMode: 'default',
    });
    expect(getProviderConfig(normalizedSettings, 'codex')).toMatchObject({
      catalogFingerprint: expect.any(String),
      catalogTimestamp: 0,
      customModels: expect.any(String),
      reasoningSummary: 'detailed',
      safeMode: 'read-only',
    });
    expect(getProviderConfig(normalizedSettings, 'opencode')).toMatchObject({
      selectedMode: '',
    });
    expect(getProviderConfig(normalizedSettings, 'pi')).toMatchObject({
      toolMode: 'readonly',
    });
  });

  it('keeps ephemeral OpenCode plan-mode normalization provider-owned', () => {
    const opencodeModule = BUILT_IN_PROVIDER_MODULES.find(module => module.id === 'opencode');
    const normalizedSettings: Record<string, unknown> = {};

    expect(opencodeModule?.settingsStorage.normalizeStored(normalizedSettings, {
      providerConfigs: {
        opencode: {
          selectedMode: 'plan',
        },
      },
    })).toBe(true);
    expect(getProviderConfig(normalizedSettings, 'opencode').selectedMode).toBe('');
  });

  it('does not report canonical provider defaults as changed', () => {
    const storedSettings = {
      providerConfigs: getBuiltInProviderDefaultConfigs(),
    };
    const normalizedSettings: Record<string, unknown> = {};

    for (const module of BUILT_IN_PROVIDER_MODULES) {
      expect(module.settingsStorage.normalizeStored(
        normalizedSettings,
        storedSettings,
      )).toBe(false);
    }
  });
});

it.each(BUILT_IN_PROVIDER_MODULES)('exposes $id model rules without UI or host hooks', module => {
  const policy = ProviderRegistry.getModelPolicy(module.id);
  expect(policy).toBe(module.modelPolicy);
  expect(policy).not.toBe(module.chatUIConfig);
  expect(policy).not.toHaveProperty('getProviderIcon');
  expect(policy).not.toHaveProperty('prepareModelMetadata');
  expect(policy).not.toHaveProperty('getPermissionModeToggle');
  const settings = { providerConfigs: getBuiltInProviderDefaultConfigs() };
  expect(policy.getModelOptions(settings)).toEqual(module.chatUIConfig.getModelOptions(settings));
  expect(policy.getDefaultModel?.(settings)).toEqual(module.chatUIConfig.getDefaultModel?.(settings));
});

it.each(BUILT_IN_PROVIDER_MODULES)('only delivers device, executable and scoped environment inputs to $id CLI resolution', module => {
  const input = module.projectCliInputs({
    systemPrompt: 'unrelated',
    sharedEnvironmentVariables: 'SHARED=common',
    providerConfigs: {
      another: { environmentVariables: 'PRIVATE=hidden' },
      [module.id]: { cliPath: '/chosen', environmentVariables: 'ACTIVE=here', unrelated: 'unrelated' },
    },
  });
  expect(input.legacyCliPath).toBe('/chosen');
  expect(input.environmentText).toContain('ACTIVE=here');
  expect(input.environmentText).toContain('SHARED=common');
  expect(JSON.stringify(input)).not.toMatch(/unrelated|PRIVATE|providerConfigs/);
});
