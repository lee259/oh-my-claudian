/**
 * Lazy, memoized initialization boundary for provider workspace services.
 *
 * Providers are initialized only on first use. Each provider owns a single
 * initialization promise so concurrent callers cannot repeat work.
 */

import type { ProviderHost } from './ProviderHost';
import type {
  ProviderId,
  ProviderWorkspaceRegistration,
  ProviderWorkspaceServices,
} from './types';

type Workspace =
  | { phase: 'initializing'; promise: Promise<ProviderWorkspaceServices> }
  | { phase: 'ready'; services: ProviderWorkspaceServices };

export class ProviderInitializationBoundary {
  private readonly registrations = new Map<ProviderId, ProviderWorkspaceRegistration>();
  private workspaces = new Map<ProviderId, Workspace>();
  private owner: ProviderHost | null = null;

  getRegisteredProviderIds(): ProviderId[] {
    return [...this.registrations.keys()];
  }

  setServices(
    providerId: ProviderId,
    services: ProviderWorkspaceServices | undefined,
  ): void {
    if (services) {
      this.workspaces.set(providerId, { phase: 'ready', services });
    } else {
      this.workspaces.delete(providerId);
    }
  }

  register(
    providerId: ProviderId,
    registration: ProviderWorkspaceRegistration,
  ): void {
    this.registrations.set(providerId, registration);
  }

  providesSessionArchive(providerId: ProviderId): boolean {
    return this.registrations.get(providerId)?.providesSessionArchive === true;
  }

  providesNativeSessionList(providerId: ProviderId): boolean {
    return this.registrations.get(providerId)?.providesNativeSessionList === true;
  }

  async ensureInitialized(
    plugin: ProviderHost,
    providerId: ProviderId,
    _reason: string,
  ): Promise<ProviderWorkspaceServices> {
    if (this.owner && this.owner !== plugin) {
      throw new Error('Provider workspace owner changed without disposal.');
    }
    this.owner = plugin;
    const workspaces = this.workspaces;
    const existing = workspaces.get(providerId);
    if (existing) return existing.phase === 'ready' ? existing.services : existing.promise;

    const promise = this.initialize(plugin, providerId, workspaces, () => workspaces.get(providerId) === attempt);
    const attempt: Workspace = { phase: 'initializing', promise };
    workspaces.set(providerId, attempt);
    try {
      return await promise;
    } finally {
      if (workspaces.get(providerId) === attempt) workspaces.delete(providerId);
    }
  }

  getIfInitialized(providerId: ProviderId, owner?: ProviderHost): ProviderWorkspaceServices | null {
    if (owner && this.owner && owner !== this.owner) return null;
    const entry = this.workspaces.get(providerId);
    return entry?.phase === 'ready' ? entry.services : null;
  }

  async disposeInitialized(owner?: ProviderHost): Promise<void> {
    if (owner && this.owner && owner !== this.owner) return;
    const previous = this.workspaces;
    this.workspaces = new Map();
    this.owner = null;
    await Promise.allSettled([...previous.values()].map(async entry => {
      if (entry.phase === 'ready') await entry.services.dispose?.();
    }));
  }

  private async initialize(
    plugin: ProviderHost,
    providerId: ProviderId,
    workspaces: Map<ProviderId, Workspace>,
    isCurrent: () => boolean,
  ): Promise<ProviderWorkspaceServices> {
    const registration = this.registrations.get(providerId);
    if (!registration) throw new Error(`Provider workspace "${providerId}" is not registered.`);
    let candidate: ProviderWorkspaceServices | undefined;
    try {
      const services = await plugin.runProviderExecutionTransition([providerId], async transitionScope => {
        const storage = plugin.storage;
        candidate = await registration.initialize({
          plugin, storage, vaultAdapter: storage.getAdapter(), transitionScope,
        });
        return candidate;
      });
      // Transition hooks may fail or retire the owner after initialize returned.
      if (workspaces !== this.workspaces || !isCurrent()) {
        throw new Error(`Provider workspace "${providerId}" initialization was superseded.`);
      }
      workspaces.set(providerId, { phase: 'ready', services });
      return services;
    } catch (error) {
      try {
        await candidate?.dispose?.();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Provider workspace initialization and cleanup failed.', { cause: cleanupError });
      }
      throw error;
    }
  }
}
