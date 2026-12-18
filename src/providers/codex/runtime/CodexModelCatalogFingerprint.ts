/**
 * Cache fingerprint for the Codex model catalog.
 *
 * The fingerprint captures the inputs that affect which models the Codex
 * app-server will report. When any input changes, the cached catalog is
 * considered stale and will be refreshed.
 */
import { createHash } from 'node:crypto';

import type { ProviderLaunchHost } from '@/core/providers/ProviderRuntimeHost';

import type { ProviderTransitionOwnerContext } from '../../../core/providers/types';
import { computeCodexEnvHash } from '../env/CodexSettingsReconciler';
import { resolveCodexExecutionTargetAsync } from './CodexExecutionTargetResolver';

const CATALOG_FINGERPRINT_VERSION = '2';

export interface CodexCatalogFingerprintInputs {
  resolvedCliCommand: string | null;
  executionTargetKey: string;
  envHash: string;
}

export function buildCodexCatalogFingerprint(
  inputs: CodexCatalogFingerprintInputs,
): string {
  const parts = [
    CATALOG_FINGERPRINT_VERSION,
    inputs.resolvedCliCommand ?? '',
    inputs.executionTargetKey,
    inputs.envHash,
  ];
  return `${CATALOG_FINGERPRINT_VERSION}:${createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')}`;
}

export async function computeCodexCatalogFingerprint(
  plugin: Pick<ProviderLaunchHost, 'vaultPath' | 'config' | 'environmentText' | 'resolveCliPath'>,
  context?: ProviderTransitionOwnerContext,
): Promise<string> {
  const hostVaultPath = plugin.vaultPath;
  const executionTarget = await resolveCodexExecutionTargetAsync({
    config: plugin.config,
    hostVaultPath,
  });
  const resolvedCliCommand = await plugin.resolveCliPath({
    ...context,
    executionTarget,
  });
  const executionTargetKey = [
    executionTarget.method,
    executionTarget.platformFamily,
    executionTarget.platformOs,
    executionTarget.distroName ?? '',
  ].join(':');
  const envText = plugin.environmentText;
  const envHash = computeCodexEnvHash(envText);

  return buildCodexCatalogFingerprint({
    resolvedCliCommand,
    executionTargetKey,
    envHash,
  });
}
