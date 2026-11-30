import { buildPiUsageInfo } from '@/providers/pi/runtime/buildPiUsageInfo';

describe('buildPiUsageInfo', () => {
  it('normalizes fractional provider percentages to whole context-meter percentages', () => {
    const usage = buildPiUsageInfo({
      contextUsage: {
        contextTokens: 24_691,
        contextWindow: 200_000,
        inputTokens: 1200,
        percentage: 0.123456789,
      },
    }, 'pi:openai/gpt-5');

    expect(usage?.percentage).toBe(12);
  });

  it('preserves provider percentages that are already whole percent values', () => {
    const usage = buildPiUsageInfo({
      context_usage: {
        context_tokens: 50_000,
        context_window: 200_000,
        input_tokens: 1200,
        percentage: 25,
      },
    }, null);

    expect(usage?.percentage).toBe(25);
  });

  it('rounds provider percentage decimals when they are already percent values', () => {
    const usage = buildPiUsageInfo({
      contextUsage: {
        contextTokens: 24_691,
        contextWindow: 200_000,
        inputTokens: 1200,
        percentage: 12.3456789,
      },
    }, null);

    expect(usage?.percentage).toBe(12);
  });

  it('rounds derived percentages to match the shared context meter contract', () => {
    const usage = buildPiUsageInfo({
      contextUsage: {
        contextTokens: 11_830,
        contextWindow: 200_000,
        inputTokens: 38,
      },
    }, null);

    expect(usage?.percentage).toBe(6);
  });

  it('uses a fallback context window without marking it provider-authoritative', () => {
    const usage = buildPiUsageInfo({
      contextUsage: {
        contextTokens: 50_000,
        inputTokens: 1200,
      },
    }, 'pi:anthropic/claude-sonnet-4', 1_000_000);

    expect(usage).toMatchObject({
      contextWindow: 1_000_000,
      contextWindowIsAuthoritative: false,
      percentage: 5,
    });
  });

  it('fills the context meter from a compaction estimate while pi reports no tokens', () => {
    expect(buildPiUsageInfo({}, null, 200_000, 12_000)).toMatchObject({
      contextTokens: 12_000,
      percentage: 6,
    });
  });

  it('keeps provider-reported tokens over the compaction estimate', () => {
    expect(buildPiUsageInfo({ contextUsage: { contextTokens: 5_000 } }, null, 200_000, 12_000))
      .toMatchObject({ contextTokens: 5_000 });
  });
});
