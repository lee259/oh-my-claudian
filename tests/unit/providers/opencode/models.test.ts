import {
  buildOpencodeBaseModels,
  combineOpencodeRawModelSelection,
  decodeOpencodeModelId,
  encodeOpencodeModelId,
  extractOpencodeModelVariantValue,
  getOpencodeModelVariants,
  groupOpencodeDiscoveredModels,
  isOpencodeModelSelectionId,
  OPENCODE_DEFAULT_THINKING_LEVEL,
  resolveOpencodeBaseModelRawId,
  resolveOpencodeDefaultThinkingLevel,
  splitOpencodeModelLabel,
} from '../../../../src/providers/opencode/models';
import { opencodeChatUIConfig } from '../../../../src/providers/opencode/ui/OpencodeChatUIConfig';

describe('OpenCode model identity', () => {
  it('namespaces provider-owned model ids for the shared selector', () => {
    expect(encodeOpencodeModelId('anthropic/claude-sonnet-4')).toBe('opencode:anthropic/claude-sonnet-4');
    expect(decodeOpencodeModelId('opencode:anthropic/claude-sonnet-4')).toBe('anthropic/claude-sonnet-4');
    expect(encodeOpencodeModelId('')).toBe('');
    expect(isOpencodeModelSelectionId('opencode:anthropic/claude-sonnet-4')).toBe(true);
    expect(isOpencodeModelSelectionId('claude-sonnet-4')).toBe(false);
  });
});

describe('OpenCode thinking defaults', () => {
  it('falls back to the current provider level when high is unsupported', () => {
    expect(resolveOpencodeDefaultThinkingLevel(
      [
        { label: 'Low', value: 'low' },
        { label: 'Medium', value: 'medium' },
      ],
      undefined,
      'medium',
    )).toBe('medium');
  });
});

describe('OpenCode base model derivation', () => {
  const discoveredModels = [
    { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
    { label: 'Anthropic/Claude Sonnet 4 (high)', rawId: 'anthropic/claude-sonnet-4/high' },
    { label: 'Anthropic/Claude Sonnet 4 (max)', rawId: 'anthropic/claude-sonnet-4/max' },
    { label: 'Google/Gemini 2.5 Pro', rawId: 'google/gemini-2.5-pro' },
  ];

  it('collapses discovered variants into base models', () => {
    expect(buildOpencodeBaseModels(discoveredModels)).toEqual([
      {
        label: 'Anthropic/Claude Sonnet 4',
        rawId: 'anthropic/claude-sonnet-4',
        variants: [
          { label: 'High', value: 'high' },
          { label: 'Max', value: 'max' },
        ],
      },
      {
        label: 'Google/Gemini 2.5 Pro',
        rawId: 'google/gemini-2.5-pro',
        variants: [],
      },
    ]);
  });

  it('sorts thinking variants by semantic effort instead of alphabetically', () => {
    expect(buildOpencodeBaseModels([
      { label: 'OpenAI/GPT-5', rawId: 'openai/gpt-5' },
      { label: 'OpenAI/GPT-5 (xhigh)', rawId: 'openai/gpt-5/xhigh' },
      { label: 'OpenAI/GPT-5 (medium)', rawId: 'openai/gpt-5/medium' },
      { label: 'OpenAI/GPT-5 (low)', rawId: 'openai/gpt-5/low' },
      { label: 'OpenAI/GPT-5 (high)', rawId: 'openai/gpt-5/high' },
      { label: 'OpenAI/GPT-5 (max)', rawId: 'openai/gpt-5/max' },
    ])).toEqual([
      {
        label: 'OpenAI/GPT-5',
        rawId: 'openai/gpt-5',
        variants: [
          { label: 'Low', value: 'low' },
          { label: 'Medium', value: 'medium' },
          { label: 'High', value: 'high' },
          { label: 'Max', value: 'max' },
          { label: 'xHigh', value: 'xhigh' },
        ],
      },
    ]);
  });

  it('extracts and combines thinking variants from discovered model ids', () => {
    expect(resolveOpencodeBaseModelRawId(
      'anthropic/claude-sonnet-4/high',
      discoveredModels,
    )).toBe('anthropic/claude-sonnet-4');
    expect(extractOpencodeModelVariantValue(
      'anthropic/claude-sonnet-4/high',
      discoveredModels,
    )).toBe('high');
    expect(getOpencodeModelVariants(
      'anthropic/claude-sonnet-4',
      discoveredModels,
    )).toEqual([
      { label: 'High', value: 'high' },
      { label: 'Max', value: 'max' },
    ]);
    expect(combineOpencodeRawModelSelection(
      'anthropic/claude-sonnet-4',
      'high',
      discoveredModels,
    )).toBe('anthropic/claude-sonnet-4/high');
    expect(combineOpencodeRawModelSelection(
      'anthropic/claude-sonnet-4',
      OPENCODE_DEFAULT_THINKING_LEVEL,
      discoveredModels,
    )).toBe('anthropic/claude-sonnet-4');
  });
});

describe('opencodeChatUIConfig', () => {
  it('excludes saved variant selections when their base model is not enabled', () => {
    const options = opencodeChatUIConfig.getModelOptions({
      model: 'haiku',
      providerConfigs: {
        opencode: {
          discoveredModels: [
            { label: 'OpenAI/GPT-5', rawId: 'openai/gpt-5' },
            { label: 'OpenAI/GPT-5 (high)', rawId: 'openai/gpt-5/high' },
            { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
            { label: 'Anthropic/Claude Sonnet 4 (high)', rawId: 'anthropic/claude-sonnet-4/high' },
          ],
          visibleModels: [
            'openai/gpt-5',
          ],
          preferredThinkingByModel: {
            'anthropic/claude-sonnet-4': 'high',
          },
        },
      },
      savedProviderModel: {
        opencode: 'opencode:anthropic/claude-sonnet-4/high',
      },
    });

    expect(options).toEqual([
      {
        description: 'ACP runtime',
        label: 'OpenAI/GPT-5',
        value: 'opencode:openai/gpt-5',
      },
    ]);
  });

  it('returns visible model selector options in reverse order with aliases', () => {
    const options = opencodeChatUIConfig.getModelOptions({
      providerConfigs: {
        opencode: {
          discoveredModels: [
            { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
            { label: 'OpenAI/GPT-5', rawId: 'openai/gpt-5' },
          ],
          modelAliases: {
            'anthropic/claude-sonnet-4': 'Sonnet',
          },
          visibleModels: [
            'anthropic/claude-sonnet-4',
            'openai/gpt-5',
          ],
        },
      },
    });

    expect(options).toEqual([
      {
        description: 'ACP runtime',
        label: 'OpenAI/GPT-5',
        value: 'opencode:openai/gpt-5',
      },
      {
        description: 'ACP runtime',
        label: 'Sonnet',
        value: 'opencode:anthropic/claude-sonnet-4',
      },
    ]);
    expect(opencodeChatUIConfig.getDefaultModel!({
      providerConfigs: {
        opencode: {
          discoveredModels: [
            { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
            { label: 'OpenAI/GPT-5', rawId: 'openai/gpt-5' },
          ],
          visibleModels: [
            'anthropic/claude-sonnet-4',
            'openai/gpt-5',
          ],
        },
      },
    })).toBe('opencode:anthropic/claude-sonnet-4');
  });

  it('hides configured model ids that are missing from the discovered catalog', () => {
    expect(opencodeChatUIConfig.getModelOptions({
      providerConfigs: {
        opencode: {
          visibleModels: [
            'opencode/mimo-v2.6-flash-free',
          ],
        },
      },
    })).toEqual([]);
    expect(opencodeChatUIConfig.getDefaultModel!({
      providerConfigs: {
        opencode: {
          visibleModels: ['opencode/mimo-v2.6-flash-free'],
        },
      },
    })).toBeNull();
  });

  it('skips stale visible models when selecting the default discovered model', () => {
    const settings = {
      providerConfigs: {
        opencode: {
          discoveredModels: [
            { label: 'opencode-go/MiMo-V2.6-Flash', rawId: 'opencode-go/mimo-v2.6-flash' },
          ],
          visibleModels: [
            'opencode/mimo-v2.6-flash-free',
            'opencode-go/mimo-v2.6-flash',
          ],
        },
      },
    };

    expect(opencodeChatUIConfig.getModelOptions(settings)).toEqual([
      {
        description: 'ACP runtime',
        label: 'opencode-go/MiMo-V2.6-Flash',
        value: 'opencode:opencode-go/mimo-v2.6-flash',
      },
    ]);
    expect(opencodeChatUIConfig.getDefaultModel!(settings)).toBe('opencode:opencode-go/mimo-v2.6-flash');
  });

  it('has no model fallback when no models are enabled', () => {
    expect(opencodeChatUIConfig.getModelOptions({})).toEqual([]);
    expect(opencodeChatUIConfig.getDefaultModel!({})).toBeNull();
    expect(opencodeChatUIConfig.ownsModel('opencode:anthropic/claude-sonnet-4', {})).toBe(true);
  });

  it('formats native effort labels without changing values or custom display names', () => {
    const settings = { providerConfigs: { opencode: {
      thinkingOptionsByModel: { 'local/test': [
        { label: 'high', value: 'high' },
        { label: 'xhigh', value: 'xhigh' },
        { label: 'iOS profile', value: 'custom' },
      ] },
    } } };
    expect(opencodeChatUIConfig.getReasoningOptions('opencode:local/test', settings)).toEqual([
      { label: 'High', value: 'high' },
      { label: 'xHigh', value: 'xhigh' },
      { label: 'iOS profile', value: 'custom' },
    ]);
  });

  it('returns per-model thinking options from ACP thought-level discovery', () => {
    const settings = {
      model: 'opencode:anthropic/claude-sonnet-4',
      providerConfigs: {
        opencode: {
          discoveredModels: [
            { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
          ],
          preferredThinkingByModel: {
            'anthropic/claude-sonnet-4': 'max',
          },
          thinkingOptionsByModel: {
            'anthropic/claude-sonnet-4': [
              { label: 'Low', value: 'low' },
              { label: 'High', value: 'high' },
              { label: 'Max', value: 'max' },
            ],
          },
        },
      },
    };

    expect(opencodeChatUIConfig.getReasoningOptions(
      'opencode:anthropic/claude-sonnet-4',
      settings,
    )).toEqual([
      { label: 'Low', value: 'low' },
      { label: 'High', value: 'high' },
      { label: 'Max', value: 'max' },
    ]);
    expect(opencodeChatUIConfig.getDefaultReasoningValue(
      'opencode:anthropic/claude-sonnet-4',
      settings,
    )).toBe('max');
  });

  it('defaults ACP thought-level models to high without a saved preference', () => {
    const settings = {
      providerConfigs: {
        opencode: {
          discoveredModels: [
            { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
          ],
          preferredThinkingByModel: {},
          thinkingOptionsByModel: {
            'anthropic/claude-sonnet-4': [
              { label: 'Low', value: 'low' },
              { label: 'High', value: 'high' },
              { label: 'Max', value: 'max' },
            ],
          },
        },
      },
    };

    expect(opencodeChatUIConfig.getDefaultReasoningValue(
      'opencode:anthropic/claude-sonnet-4',
      settings,
    )).toBe('high');
  });
});

describe('OpenCode discovered model grouping', () => {
  it('splits provider and model labels for grouped picker rendering', () => {
    expect(splitOpencodeModelLabel('Google/Gemini 2.5 Flash')).toEqual({
      modelLabel: 'Gemini 2.5 Flash',
      providerLabel: 'Google',
    });
    expect(splitOpencodeModelLabel('standalone-model')).toEqual({
      modelLabel: 'standalone-model',
      providerLabel: 'Other',
    });
  });

  it('groups discovered models by provider label', () => {
    expect(groupOpencodeDiscoveredModels([
      { label: 'Google/Gemini 2.5 Flash', rawId: 'google/gemini-2.5-flash' },
      { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
      { label: 'Google/Gemini 2.5 Pro', rawId: 'google/gemini-2.5-pro' },
    ])).toEqual([
      {
        models: [
          { label: 'Anthropic/Claude Sonnet 4', rawId: 'anthropic/claude-sonnet-4' },
        ],
        providerKey: 'anthropic',
        providerLabel: 'Anthropic',
      },
      {
        models: [
          { label: 'Google/Gemini 2.5 Flash', rawId: 'google/gemini-2.5-flash' },
          { label: 'Google/Gemini 2.5 Pro', rawId: 'google/gemini-2.5-pro' },
        ],
        providerKey: 'google',
        providerLabel: 'Google',
      },
    ]);
  });
});
