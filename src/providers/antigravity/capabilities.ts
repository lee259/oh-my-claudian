import type { ProviderCapabilities } from '../../core/providers/types';

/** agy 1.5.23+ can fork a whole session. Rewind and non-persistent sessions remain unavailable. */
export const ANTIGRAVITY_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'antigravity',
  supportsResponseThroughput: false,
  supportsNativeHistory: true,
  supportsEphemeralSessions: false,
  supportsRewind: false,
  supportsFork: true,
  forkMode: 'full-session',
  supportsPlanMode: false,
  supportsInstructionMode: true,
  supportsMcpTools: false,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
});
