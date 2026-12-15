import type { ProviderCapabilities } from '../../core/providers/types';

export const OMP_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'omp',
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsPlanMode: false,
  supportsRewind: false,
  supportsFork: true,
  // ACP fork copies the full session. Live reply IDs do not identify OMP JSONL entries.
  supportsForkDuringTurn: false,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsInstructionMode: true,
  supportsMcpTools: false,
  supportsTurnSteer: false,
  reasoningControl: 'effort',
});
