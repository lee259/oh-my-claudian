import type { ProviderLaunchHost } from '@/core/providers/ProviderRuntimeHost';

import type { ProviderModelCatalogRefreshResult } from '../../../core/providers/types';
import type { ClaudeDiscoveredModel } from '../modelCatalog';
import { probeClaudeModels } from './probeClaudeModels';

export interface ClaudeCatalogHost extends Pick<ProviderLaunchHost, 'vaultPath' | 'environmentText' | 'resolveCliPath'> {
  readonly enabled: boolean;
  readonly loadUserSettings: boolean;
  commit(models: ClaudeDiscoveredModel[], isCurrent: () => boolean): Promise<void>;
  notify(): void;
}

/** Explicit, cancellable SDK discovery for the Claude settings model list. */
export class ClaudeModelCatalog {
  private controller: AbortController | null = null;
  private flight: Promise<ProviderModelCatalogRefreshResult> | null = null;
  private disposed = false;

  constructor(private readonly host: ClaudeCatalogHost) {}

  async refresh(signal?: AbortSignal): Promise<ProviderModelCatalogRefreshResult> {
    if (signal?.aborted || this.disposed || !this.host.enabled) {
      return { changed: false };
    }
    if (this.flight) return this.flight;

    const controller = new AbortController();
    this.controller = controller;
    const abort = (): void => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    const flight = this.discover(controller).finally(() => {
      signal?.removeEventListener('abort', abort);
      if (this.flight === flight) {
        this.flight = null;
        this.controller = null;
      }
    });
    this.flight = flight;
    return flight;
  }

  private async discover(controller: AbortController): Promise<ProviderModelCatalogRefreshResult> {
    const isCurrent = (): boolean => !controller.signal.aborted
      && !this.disposed
      && this.host.enabled;
    try {
      const models = await probeClaudeModels(this.host, controller.signal);
      if (!isCurrent()) return { changed: false };
      await this.host.commit(models, isCurrent);
      if (!isCurrent()) return { changed: false };
      this.host.notify();
      return { changed: true, persistedSettingsChanged: true };
    } catch (error) {
      if (!isCurrent()) return { changed: false };
      return {
        changed: false,
        diagnostics: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async cancel(): Promise<void> {
    this.controller?.abort();
    await this.flight;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.cancel();
  }
}
