import type { ProviderCapabilities } from '../../core/providers/types';

export const CODEX_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'codex',
  supportsResponseThroughput: true,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsPlanMode: true,
  supportsRewind: true,
  supportsUnansweredPromptWithdrawal: true,
  rewindConversationOnly: true,
  supportsFastCommand: true,
  supportsApprovalCommand: true,
  supportsCompactCommand: true,
  supportsFork: true,
  forkMode: 'checkpoint',
  supportsForkDuringTurn: true,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsInstructionMode: true,
  supportsMcpTools: false,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
});
