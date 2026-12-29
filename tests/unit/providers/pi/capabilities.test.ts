import { PI_PROVIDER_CAPABILITIES } from '@/providers/pi/capabilities';

describe('PI_PROVIDER_CAPABILITIES', () => {
  it('exposes the Pi capability contract', () => {
    expect(PI_PROVIDER_CAPABILITIES).toEqual({
      providerId: 'pi',
      supportsEphemeralSessions: true,
      supportsNativeHistory: true,
      supportsPlanMode: false,
      supportsRewind: false,
      supportsCompactCommand: true,
      supportsFork: true,
      forkMode: 'checkpoint',
      supportsForkDuringTurn: true,
      supportsConversationBranches: true,
      supportsProviderCommands: true,
      supportsImageAttachments: true,
      supportsInstructionMode: true,
      supportsMcpTools: false,
      supportsResponseThroughput: true,
      supportsTurnSteer: true,
      reasoningControl: 'effort',
    });
  });
});
