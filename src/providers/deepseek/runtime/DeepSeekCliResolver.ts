import type { ProviderCliSettingsProjection } from '@/core/providers/cli/CachedProviderCliResolver';
import { CachedProviderCliResolver } from '@/core/providers/cli/CachedProviderCliResolver';

import { findDeepSeekDesktopCli, resolveDeepSeekCliPath } from './DeepSeekInstallation';

export class DeepSeekCliResolver {
  private readonly resolver = new CachedProviderCliResolver({
    providerId: 'deepseek', binaryName: 'dsh',
    resolve: (context, resolveDefault) => {
      const configured = context.hostnamePath || context.legacyCliPath;
      if (configured) return resolveDeepSeekCliPath(configured);
      const cli = resolveDefault();
      return cli ? resolveDeepSeekCliPath(cli) : findDeepSeekDesktopCli();
    },
    // Install, move and uninstall can change Auto resolution without a settings edit.
  });

  resolveFromInputs(inputs: ProviderCliSettingsProjection): string | null { this.resolver.reset(); return this.resolver.resolve(inputs); }
  reset(): void { this.resolver.reset(); }
}
