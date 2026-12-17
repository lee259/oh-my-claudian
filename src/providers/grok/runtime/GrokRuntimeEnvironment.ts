import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { getEnhancedPath, parseEnvironmentVariables } from '../../../utils/env';

export function buildGrokRuntimeEnv(
  settings: Record<string, unknown>,
  cliPath: string,
): NodeJS.ProcessEnv {
  return buildGrokLaunchEnvironment(getRuntimeEnvironmentText(settings, 'grok'), cliPath);
}

export function buildGrokLaunchEnvironment(
  environmentText: string,
  cliPath: string,
): NodeJS.ProcessEnv {
  const configuredEnvironment = parseEnvironmentVariables(environmentText);

  return {
    ...process.env,
    ...configuredEnvironment,
    PATH: getEnhancedPath(configuredEnvironment.PATH, cliPath || undefined),
    // Grok owns its permission mode even when Claude settings are present.
    _GROK_CLAUDE_MARKER_OVERRIDE: '1',
  };
}
