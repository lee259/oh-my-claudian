import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';

import type { HermesWorkspaceServices } from './HermesWorkspaceServices';

export function maybeGetHermesWorkspaceServices(): HermesWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getServices('hermes') as HermesWorkspaceServices | null;
}
