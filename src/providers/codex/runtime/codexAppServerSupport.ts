import type { ProviderLaunchHost } from '../../../core/providers/ProviderRuntimeHost';
import type {
  ProviderTransitionOwnerContext,
} from '../../../core/providers/types';
import { getEnhancedPath, parseEnvironmentVariables } from '../../../utils/env';
import type { InitializeResult } from './codexAppServerTypes';
import { resolveCodexExecutionTargetAsync } from './CodexExecutionTargetResolver';
import { buildCodexLaunchSpec } from './CodexLaunchSpecBuilder';
import type { CodexLaunchSpec } from './codexLaunchTypes';
import type { CodexRpcTransport } from './CodexRpcTransport';

const CODEX_APP_SERVER_CLIENT_INFO = Object.freeze({
  name: 'claudian',
  version: '1.0.0',
});

/**
 * Codex 0.124 added strict per-turn approval grants and `thread/approveGuardianDeniedAction`.
 * A CLI that does not advertise them would ignore the extra field, so the option is not offered.
 */
export function supportsCodexReviewGrants(userAgent: string | null | undefined): boolean {
  const version = /^\S+?\/(\d+)\.(\d+)\.\d+/.exec(userAgent ?? '');
  return !!version && (Number(version[1]) > 0 || Number(version[2]) >= 124);
}

export function buildCodexAppServerEnvironment(
  plugin: ProviderLaunchHost,
): Record<string, string> {
  const customEnv = parseEnvironmentVariables(plugin.environmentText);
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
  const enhancedPath = getEnhancedPath(customEnv.PATH);

  return {
    ...baseEnv,
    ...customEnv,
    PATH: enhancedPath,
  };
}

export async function resolveCodexAppServerLaunchSpec(
  plugin: ProviderLaunchHost,
  context?: ProviderTransitionOwnerContext,
): Promise<CodexLaunchSpec> {
  const hostVaultPath = plugin.workingDirectory;
  const executionTarget = await resolveCodexExecutionTargetAsync({
    config: plugin.config,
    hostVaultPath,
  });

  return buildCodexLaunchSpec({
    config: plugin.config,
    resolvedCliCommand: await plugin.resolveCliPath({
      ...context,
      executionTarget,
    }),
    hostVaultPath,
    env: buildCodexAppServerEnvironment(plugin),
    additionalArguments: plugin.additionalArguments,
    executionTarget,
  });
}

export async function initializeCodexAppServerTransport(
  transport: CodexRpcTransport,
): Promise<InitializeResult> {
  const result = await transport.request<InitializeResult>('initialize', {
    clientInfo: CODEX_APP_SERVER_CLIENT_INFO,
    capabilities: { experimentalApi: true },
  });

  transport.notify('initialized');
  return result;
}
