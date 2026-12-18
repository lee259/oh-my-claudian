import * as fs from 'fs';

import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import type { HostnameCliPaths } from '../../../core/types/settings';
import { getHostnameKey, parseEnvironmentVariables } from '../../../utils/env';
import { getEnhancedPath } from '../../../utils/env';
import { normalizeConfiguredCliPath } from '../../../utils/path';
import { findClaudeCLIPath } from '../cli/findClaudeCLIPath';

export class ClaudeCliResolver {
  private resolvedPath: string | null = null;
  private lastHostnamePath = '';
  private lastLegacyPath = '';
  private lastEnvText = '';
  private readonly cachedHostname = getHostnameKey();

  /**
   * Resolves CLI path with priority: device-specific -> legacy -> auto-detect.
   */
  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    const hostnameKey = this.cachedHostname;

    const hostnamePath = (inputs.cliPathsByHost?.[hostnameKey] ?? '').trim();
    const normalizedLegacy = (inputs.legacyCliPath ?? '').trim();
    const normalizedEnv = inputs.environmentText;

    if (
      this.resolvedPath &&
      hostnamePath === this.lastHostnamePath &&
      normalizedLegacy === this.lastLegacyPath &&
      normalizedEnv === this.lastEnvText
    ) {
      return this.resolvedPath;
    }

    this.lastHostnamePath = hostnamePath;
    this.lastLegacyPath = normalizedLegacy;
    this.lastEnvText = normalizedEnv;

    this.resolvedPath = resolveClaudeCliPath(hostnamePath, normalizedLegacy, normalizedEnv);
    return this.resolvedPath;
  }

  resolve(
    hostnamePaths: HostnameCliPaths | undefined,
    legacyPath: string | undefined,
    envText: string,
  ): string | null {
    return this.resolveFromInputs({
      environmentText: envText,
      legacyCliPath: legacyPath,
      cliPathsByHost: hostnamePaths,
    });
  }

  reset(): void {
    this.resolvedPath = null;
    this.lastHostnamePath = '';
    this.lastLegacyPath = '';
    this.lastEnvText = '';
  }
}

function resolveConfiguredPath(rawPath: string | undefined): string | null {
  try {
    const expanded = normalizeConfiguredCliPath(rawPath);
    if (!expanded) return null;
    if (fs.existsSync(expanded) && fs.statSync(expanded).isFile()) {
      return expanded;
    }
  } catch {
    // Fall through
  }
  return null;
}

export function resolveClaudeCliPath(
  hostnamePath: string | undefined,
  legacyPath: string | undefined,
  envText: string,
): string | null {
  const environmentPath = parseEnvironmentVariables(envText || '').PATH;
  return (
    resolveConfiguredPath(hostnamePath) ??
    resolveConfiguredPath(legacyPath) ??
    findClaudeCLIPath(environmentPath) ??
    // GUI launches may not inherit the shell's PATH, so retry with known
    // version-manager and package-manager locations after native installs.
    findClaudeCLIPath(getEnhancedPath(environmentPath))
  );
}
