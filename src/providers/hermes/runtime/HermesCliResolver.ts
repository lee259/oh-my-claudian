import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';

export class HermesCliResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'hermes',
    providerId: 'hermes',
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    return this.resolver.resolve(inputs);
  }

  reset(): void { this.resolver.reset(); }
}
