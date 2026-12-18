import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';

import { CachedProviderCliResolver } from '../../../core/providers/cli/CachedProviderCliResolver';
import { findCliBinaryPath } from '../../../utils/cliBinaryLocator';

export class CursorCliResolver {
  private readonly resolver = new CachedProviderCliResolver({
    binaryName: 'cursor-agent',
    providerId: 'cursor',
    resolve: (context, resolveDefault) => (
      resolveDefault()
      ?? findCliBinaryPath('agent', context.environmentVariables.PATH)
    ),
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null {
    return this.resolver.resolve(inputs);
  }

  reset(): void { this.resolver.reset(); }
}
