import type { ProviderCapabilities } from '@/core/providers/types';
export const HERMES_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'hermes', supportsNativeHistory: true, supportsEphemeralSessions: false,
  supportsPlanMode: false, supportsRewind: false, supportsCompactCommand: true, supportsFork: true, forkMode: 'full-session',
  supportsProviderCommands: true, supportsImageAttachments: true, supportsInstructionMode: false,
  supportsMcpTools: true, supportsTurnSteer: false, reasoningControl: 'none',
});
