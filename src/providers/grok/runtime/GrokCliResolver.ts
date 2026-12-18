import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';
import { findCliBinaryPath } from '../../../utils/cliBinaryLocator';

export class GrokCliResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'grok',
    providerId: 'grok',
    resolve: (context, resolveDefault) => resolveDefault()
      ?? findCliBinaryPath('agent-host', context.environmentVariables.PATH),
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    return this.resolver.resolve(inputs);
  }

  resolve(
    hostnamePaths: Record<string, string> | undefined,
    legacyPath: string,
    environmentText: string,
  ): string | null {
    return this.resolver.resolve({
      cliPathsByHost: hostnamePaths,
      environmentText,
      legacyCliPath: legacyPath,
    });
  }

  reset(): void {
    this.resolver.reset();
  }
}
