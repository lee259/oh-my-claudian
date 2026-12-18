import '@/providers';

import { TEST_CODEX_MODEL } from '@test/helpers/codexModels';

import { getEnabledProviderForModel, getProviderForModel } from '@/core/providers/modelRouting';

describe('getProviderForModel', () => {
  it('routes Claude default models to claude', () => {
    expect(getProviderForModel('haiku')).toBe('claude');
    expect(getProviderForModel('sonnet')).toBe('claude');
    expect(getProviderForModel('opus')).toBe('claude');
  });

  it('does not infer ownership for unavailable legacy aliases', () => {
    expect(getProviderForModel('claude-sonnet-4-5-20250514')).toBeNull();
    expect(getProviderForModel('claude-opus-4-6-20250616')).toBeNull();
  });

  it('routes Codex default models to codex', () => {
    expect(getProviderForModel(TEST_CODEX_MODEL)).toBe('codex');
  });

  it('does not infer a default for unknown models', () => {
    expect(getProviderForModel('some-unknown-model')).toBeNull();
  });

  it('routes models starting with gpt- to codex', () => {
    expect(getProviderForModel('gpt-4o')).toBe('codex');
    expect(getProviderForModel('gpt-custom')).toBe('codex');
  });

  it('routes models starting with o prefix to codex', () => {
    expect(getProviderForModel('o3')).toBe('codex');
    expect(getProviderForModel('o4-mini')).toBe('codex');
  });

  it('routes custom OPENAI_MODEL to codex when settings are provided', () => {
    const settings = { environmentVariables: 'OPENAI_MODEL=my-custom-model' };
    expect(getProviderForModel('my-custom-model', settings)).toBe('codex');
  });

  it('routes provider-qualified custom model ids without raw name collisions', () => {
    const settings = {
      providerConfigs: {
        claude: {
          customModels: 'deepseek-v4-pro',
        },
        codex: {
          enabled: true,
          customModels: 'deepseek-v4-pro',
        },
      },
    };

    expect(getProviderForModel('claude-code/deepseek-v4-pro', settings)).toBe('claude');
    expect(getProviderForModel('openai-codex/deepseek-v4-pro', settings)).toBe('codex');
  });

  it('routes settings-defined custom Codex models to codex when settings are provided', () => {
    const settings = {
      providerConfigs: {
        codex: {
          enabled: true,
          customModels: 'my-custom-model',
        },
      },
    };

    expect(getProviderForModel('my-custom-model', settings)).toBe('codex');
  });

  it('does not infer a custom owner without settings', () => {
    expect(getProviderForModel('my-custom-model')).toBeNull();
  });

  it('can resolve blank-tab routing within enabled providers only', () => {
    const settings = {
      settingsProvider: 'claude',
      providerConfigs: {
        claude: {
          environmentVariables: `ANTHROPIC_MODEL=${TEST_CODEX_MODEL}`,
        },
        codex: {
          enabled: false,
        },
      },
    };

    expect(getProviderForModel(TEST_CODEX_MODEL, settings)).toBeNull();
    expect(getEnabledProviderForModel(TEST_CODEX_MODEL, settings)).toBe('claude');
  });
});

describe('explicit model admission', () => {
  const settings = {
    providerConfigs: {
      claude: { enabled: true, customModels: 'shared-name' },
      codex: { enabled: true, customModels: 'shared-name' },
    },
  };
  it('requires one available owner, with no implicit reassignment', () => {
    expect(getEnabledProviderForModel('shared-name', settings)).toBeNull();
    expect(getEnabledProviderForModel('openai-codex/shared-name', settings)).toBe('codex');
    expect(getEnabledProviderForModel('claude-code/shared-name', settings)).toBe('claude');
    expect(getEnabledProviderForModel('openai-codex/not-listed', settings)).toBeNull();
    expect(getEnabledProviderForModel('openai-codex/shared-name', {
      providerConfigs: { ...settings.providerConfigs, codex: { enabled: false } },
    })).toBeNull();
  });
});
