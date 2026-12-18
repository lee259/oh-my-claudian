import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';

export class OmpCliResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'omp',
    providerId: 'omp',
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    return this.resolver.resolve(inputs);
  }

  reset(): void { this.resolver.reset(); }
}
