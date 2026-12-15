import { getOpencodeConversationCapabilities, OPENCODE_PROVIDER_CAPABILITIES } from '@/providers/opencode/capabilities';

describe('OPENCODE_PROVIDER_CAPABILITIES', () => {
  it('should have opencode as providerId', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.providerId).toBe('opencode');
  });

  it('should support native history', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.supportsNativeHistory).toBe(true);
  });

  it('should support response throughput', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.supportsResponseThroughput).toBe(true);
  });

  it('should support plan mode', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.supportsPlanMode).toBe(true);
  });

  it('should not support rewind', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.supportsRewind).toBe(false);
  });

  it('should support native full-session fork', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES).toMatchObject({
      supportsFork: true,
      forkMode: 'full-session',
      supportsEphemeralFork: false,
    });
  });

  it('should support provider commands', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.supportsProviderCommands).toBe(true);
  });

  it('should use effort-based reasoning control', () => {
    expect(OPENCODE_PROVIDER_CAPABILITIES.reasoningControl).toBe('effort');
  });

  it('should be frozen', () => {
    expect(Object.isFrozen(OPENCODE_PROVIDER_CAPABILITIES)).toBe(true);
  });
});

it.each([undefined, 1, 2])('gates steering by confirmed native version %s', nativeVersion => {
  expect(getOpencodeConversationCapabilities({ nativeVersion }).supportsTurnSteer).toBe(nativeVersion === 2);
});

it.each([undefined, 1, 2])('exposes conversation-only rewind on native v2 (%s)', nativeVersion => {
  const capabilities = getOpencodeConversationCapabilities({ nativeVersion });
  expect(capabilities.supportsRewind).toBe(nativeVersion === 2);
  expect(Boolean(capabilities.rewindConversationOnly)).toBe(nativeVersion === 2);
  expect(Boolean(capabilities.supportsUnansweredPromptWithdrawal)).toBe(nativeVersion === 2);
});

it.each([undefined, 1, 2])('only allows a running fork for a verified opencode session (%s)', version => {
  const capabilities = getOpencodeConversationCapabilities({ nativeVersion: version });
  expect(Boolean(capabilities.supportsForkDuringTurn)).toBe(version === 2);
});
