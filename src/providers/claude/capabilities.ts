import type { ProviderCapabilities } from '../../core/providers/types';

export const CLAUDE_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'claude',
  supportsResponseThroughput: true,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsPlanMode: true,
  supportsRewind: true,
  supportsAccountQuota: true,
  supportsCompactCommand: true,
  supportsUnansweredPromptWithdrawal: true,
  supportsFork: true,
  forkMode: 'checkpoint',
  supportsForkDuringTurn: true,
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsInstructionMode: true,
  supportsMcpTools: true,
  supportsTurnSteer: true,
  reasoningControl: 'effort',
  planPathPrefix: '/.claude/plans/',
});
