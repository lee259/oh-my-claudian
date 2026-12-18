import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';

export class PiCliResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'pi',
    providerId: 'pi',
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    return this.resolver.resolve(inputs);
  }

  resolve(
    hostnamePaths: Record<string, string> | undefined,
    legacyPath: string,
    envText = '',
  ): string | null {
    return this.resolver.resolve({
      cliPathsByHost: hostnamePaths,
      environmentText: envText,
      legacyCliPath: legacyPath,
    });
  }

  reset(): void {
    this.resolver.reset();
  }
}
