import type { ProviderCapabilities } from '../../core/providers/types';
import { parseGrokProviderState } from './types';

export const GROK_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'grok',
  reasoningControl: 'effort',
  supportsEphemeralSessions: false,
  supportsFork: true,
  forkMode: 'checkpoint',
  supportsImageAttachments: true,
  supportsInstructionMode: true,
  supportsMcpTools: false,
  supportsNativeHistory: true,
  supportsPlanMode: true,
  supportsProviderCommands: true,
  supportsRewind: true,
  supportsTurnSteer: true,
});

const GROK_LEGACY_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  ...GROK_PROVIDER_CAPABILITIES,
  supportsForkDuringTurn: true,
});

const GROK_UNIFIED_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  ...GROK_PROVIDER_CAPABILITIES,
  supportsForkDuringTurn: true,
  supportsUnansweredPromptWithdrawal: true,
});

export function getGrokConversationCapabilities(
  providerState?: Record<string, unknown>,
): ProviderCapabilities {
  const build = parseGrokProviderState(providerState).nativeBuild;
  if (build === 'legacy') return GROK_LEGACY_CAPABILITIES;
  return build === 'unified' ? GROK_UNIFIED_CAPABILITIES : GROK_PROVIDER_CAPABILITIES;
}
