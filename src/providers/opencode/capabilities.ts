import type { ProviderCapabilities } from '../../core/providers/types';
import { getOpencodeState } from './types';

export const OPENCODE_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'opencode',
  supportsResponseThroughput: true,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsPlanMode: true,
  supportsRewind: false,
  supportsFork: true,
  supportsEphemeralFork: false,
  forkMode: 'full-session',
  supportsProviderCommands: true,
  supportsImageAttachments: true,
  supportsInstructionMode: true,
  supportsMcpTools: false,
  supportsTurnSteer: false,
  reasoningControl: 'effort',
});

const OPENCODE_V2_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  ...OPENCODE_PROVIDER_CAPABILITIES,
  supportsTurnSteer: true,
  supportsRewind: true,
  supportsUnansweredPromptWithdrawal: true,
  rewindConversationOnly: true,
  forkMode: 'checkpoint',
  supportsForkDuringTurn: true,
});

export function getOpencodeConversationCapabilities(
  providerState?: Record<string, unknown>,
): ProviderCapabilities {
  return getOpencodeState(providerState).nativeVersion === 2
    ? OPENCODE_V2_CAPABILITIES
    : OPENCODE_PROVIDER_CAPABILITIES;
}
