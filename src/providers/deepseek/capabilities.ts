import type { ProviderCapabilities } from '@/core/providers/types';

export const DEEPSEEK_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'deepseek',
  supportsPlanMode: false,
  supportsInstructionMode: true,
  supportsMcpTools: false,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsEphemeralFork: true,
  supportsRewind: false,
  supportsCompactCommand: true,
  supportsFork: true,
  forkMode: 'checkpoint',
  // An unresolved fork retires the shared Host, which would end the source's running turn.

  supportsConversationBranches: false,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: true,
  supportsResponseThroughput: true,
  reasoningControl: 'effort',
});
