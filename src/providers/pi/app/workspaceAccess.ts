import { ProviderWorkspaceRegistry } from '../../../core/providers/ProviderWorkspaceRegistry';
import type { PiWorkspaceServices } from './PiWorkspaceServices';

export function maybeGetPiWorkspaceServices(): PiWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getServices('pi') as PiWorkspaceServices | null;
}

export function getPiWorkspaceServices(): PiWorkspaceServices {
  return ProviderWorkspaceRegistry.requireServices('pi') as PiWorkspaceServices;
}
