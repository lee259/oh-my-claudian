import type { ProviderCapabilities } from '../../core/providers/types';
import { parseGrokProviderState } from './types';

export const GROK_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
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

const GROK_UNIFIED_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  ...GROK_PROVIDER_CAPABILITIES,
  supportsUnansweredPromptWithdrawal: true,
});

export function getGrokConversationCapabilities(
  providerState?: Record<string, unknown>,
): ProviderCapabilities {
  return parseGrokProviderState(providerState).nativeBuild === 'unified'
    ? GROK_UNIFIED_CAPABILITIES
    : GROK_PROVIDER_CAPABILITIES;
}
