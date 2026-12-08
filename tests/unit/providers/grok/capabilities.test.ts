import { getGrokConversationCapabilities, GROK_PROVIDER_CAPABILITIES } from '@/providers/grok/capabilities';

describe('GROK_PROVIDER_CAPABILITIES', () => {
  it('enables unanswered prompt withdrawal only for a known Unified session', () => {
    expect(getGrokConversationCapabilities().supportsUnansweredPromptWithdrawal).toBeUndefined();
    expect(getGrokConversationCapabilities({ nativeBuild: 'legacy' }).supportsUnansweredPromptWithdrawal)
      .toBeUndefined();
    expect(getGrokConversationCapabilities({ nativeBuild: 'unified' }).supportsUnansweredPromptWithdrawal)
      .toBe(true);
  });

  it('exposes the locked Grok v1 capability contract', () => {
    expect(GROK_PROVIDER_CAPABILITIES).toEqual({
      providerId: 'grok',
      reasoningControl: 'effort',
      supportsEphemeralSessions: false,
      supportsFork: true,
      supportsImageAttachments: true,
      supportsInstructionMode: true,
      supportsMcpTools: false,
      supportsNativeHistory: true,
      supportsPlanMode: true,
      supportsProviderCommands: true,
      supportsRewind: true,
      supportsTurnSteer: true,
    });
  });
});
