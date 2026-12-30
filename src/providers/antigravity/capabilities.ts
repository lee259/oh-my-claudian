import type { ProviderCapabilities } from '../../core/providers/types';

/**
 * agy stores every session, so Claudian deletes temporary ones it does not keep. agy 1.5.23+ can fork a whole session;
 * only native checkpoint sessions support conversation rewind.
 */
export const ANTIGRAVITY_PROVIDER_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  providerId: 'antigravity',
  supportsResponseThroughput: false,
  supportsNativeHistory: true,
  supportsEphemeralSessions: true,
  supportsRewind: false,
  supportsAccountQuota: true,
  supportsCompactCommand: true,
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

const CHECKPOINT_CAPABILITIES: Readonly<ProviderCapabilities> = Object.freeze({
  ...ANTIGRAVITY_PROVIDER_CAPABILITIES,
  forkMode: 'checkpoint',
  supportsRewind: true,
  rewindConversationOnly: true,
  supportsForkDuringTurn: true,
});

export function supportsAntigravityCheckpoints(version?: string | null): boolean {
  return supportsAgyRelease(version, 28);
}

export function supportsAntigravityUsageCommand(version?: string | null): boolean {
  return supportsAgyRelease(version, 31);
}

function supportsAgyRelease(version: string | null | undefined, minimumPatchIn15: number): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version?.trim() ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= minimumPatchIn15)));
}

export function getAntigravityConversationCapabilities(state?: Record<string, unknown>): ProviderCapabilities {
  return state?.checkpointForks === true ? CHECKPOINT_CAPABILITIES : ANTIGRAVITY_PROVIDER_CAPABILITIES;
}
