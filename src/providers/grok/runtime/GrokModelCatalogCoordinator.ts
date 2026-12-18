import { CatalogRefreshCoordinator } from '@/core/providers/metadata/CatalogRefreshCoordinator';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';

import type {
  ProviderModelCatalogRefreshResult,
  ProviderTransitionOwnerContext,
} from '../../../core/providers/types';
import { toError } from '../../../utils/error';
import {
  clearGrokReasoningMetadata,
  type GrokDiscoveredModel,
  mergeGrokDiscoveredModels,
  normalizeGrokDiscoveredModels,
} from '../models';
import type { GrokCatalogSnapshot, GrokProviderSettings } from '../settings';
import type {
  GrokModelCatalogDiscoveryResult,
  GrokModelCatalogServiceLike,
} from './GrokModelCatalogService';

type GrokCatalogView = Pick<GrokProviderSettings, 'enabled' | 'visibleModels' | 'currentCatalog'>;

export interface GrokCatalogHost {
  readonly current: GrokCatalogView;
  readonly contextKey: string;
  notify(): void;
  commit(propose: (current: GrokCatalogView, contextKey: string) => GrokCatalogSnapshot | null): Promise<void>;
}

const CATALOG_TTL_MS = 5 * 60 * 1000;

export type GrokCatalogState = 'failed' | 'idle' | 'ready' | 'refreshing';

export interface GrokCatalogResult {
  catalog: GrokCatalogSnapshot | null;
  changed: boolean;
  diagnostics?: string;
  kind: 'completed' | 'skipped';
  persistedSettingsChanged: boolean;
}

export interface GrokCatalogEnsureResult extends GrokCatalogResult {
  backgroundRefresh?: Promise<GrokCatalogResult>;
}

export class GrokModelCatalogCoordinator {
  private readonly activeMetadataOperations = new Set<Promise<unknown>>();
  private disposed = false;
  private readonly refreshes = new CatalogRefreshCoordinator<GrokCatalogResult>(() => this.skippedResult());
  private liveContextKey: string | null = null;
  private liveDefaultModelId: string | null = null;
  private liveDefaultRevision = 0;
  private readonly liveModelsById = new Map<
    string,
    { model: GrokDiscoveredModel; revision: number }
  >();
  private liveRevision = 0;
  private readonly pendingLiveRevisions = new Set<number>();
  private state: GrokCatalogState = 'idle';
  private readonly transitionGate = new ProviderTransitionFence();

  constructor(
    private readonly host: GrokCatalogHost,
    private readonly service: GrokModelCatalogServiceLike,
  ) {}

  getCachedCatalog(): GrokCatalogSnapshot | null {
    return this.host.current.currentCatalog;
  }

  getState(): GrokCatalogState {
    return this.state;
  }

  getStatus(
    context?: ProviderTransitionOwnerContext,
  ): Promise<'fresh' | 'missing' | 'stale'> {
    if (this.disposed) {
      return Promise.resolve(this.getCachedCatalog() ? 'stale' : 'missing');
    }
    return this.runMetadataOperation(
      () => this.getStatusUnfenced(context),
      context?.providerTransitionOwner === true,
      () => this.getCachedCatalog() ? 'stale' : 'missing',
    );
  }

  private async getStatusUnfenced(
    context?: ProviderTransitionOwnerContext,
  ): Promise<'fresh' | 'missing' | 'stale'> {
    const catalog = this.getCachedCatalog();
    if (!catalog || catalog.models.length === 0 || !catalog.fingerprint) {
      return 'missing';
    }
    const fingerprint = await this.service.getCatalogFingerprint(undefined, context);
    if (fingerprint !== catalog.fingerprint) {
      return 'stale';
    }
    return Date.now() - catalog.refreshedAt > CATALOG_TTL_MS ? 'stale' : 'fresh';
  }

  ensureFresh(
    _reason: string,
    options: { force?: boolean } = {},
  ): Promise<GrokCatalogEnsureResult> {
    if (this.disposed || !this.host.current.enabled) {
      return Promise.resolve(this.skippedResult());
    }
    return this.runMetadataOperation(
      () => this.ensureFreshUnfenced(options),
      false,
      () => this.skippedResult(),
    );
  }

  private async ensureFreshUnfenced(
    options: { force?: boolean },
  ): Promise<GrokCatalogEnsureResult> {
    if (options.force) {
      return this.refreshUnfenced();
    }

    let status: 'fresh' | 'missing' | 'stale';
    try {
      status = await this.getStatusUnfenced();
    } catch {
      status = this.getCachedCatalog() ? 'stale' : 'missing';
    }
    if (status === 'fresh') {
      return this.completedResult();
    }
    if (status === 'missing') {
      return this.refreshUnfenced();
    }

    return {
      ...this.completedResult(),
      backgroundRefresh: this.refreshUnfenced(),
    };
  }

  refresh(context?: ProviderTransitionOwnerContext): Promise<GrokCatalogResult> {
    if (this.disposed || !this.host.current.enabled) {
      return Promise.resolve(this.skippedResult());
    }
    return this.runMetadataOperation(
      () => this.refreshUnfenced(context),
      context?.providerTransitionOwner === true,
      () => this.skippedResult(),
    );
  }

  private async refreshUnfenced(
    context?: ProviderTransitionOwnerContext,
  ): Promise<GrokCatalogResult> {
    if (
      this.transitionGate.isUnavailable()
      && context?.providerTransitionOwner !== true
    ) {
      return this.skippedResult();
    }
    const contextKey = this.getContextKey();
    this.prepareLiveContext(contextKey);
    return this.refreshes.run(contextKey, context, (generation, signal) =>
      this.runRefresh(generation, signal, contextKey, context));
  }

  async refreshModelCatalog(
    context?: ProviderTransitionOwnerContext,
  ): Promise<ProviderModelCatalogRefreshResult> {
    const result = await this.refresh(context);
    return {
      changed: result.changed,
      ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
      ...(result.persistedSettingsChanged
        ? { persistedSettingsChanged: true }
        : {}),
    };
  }

  mergeLiveModels(
    liveModels: GrokDiscoveredModel[],
    defaultModelId?: string,
    sourceContextKey?: string,
  ): Promise<ProviderModelCatalogRefreshResult> {
    if (this.disposed) {
      return Promise.resolve({ changed: false });
    }
    return this.runMetadataOperation(
      () => this.mergeLiveModelsUnfenced(
        liveModels,
        defaultModelId,
        sourceContextKey,
      ),
      false,
      () => ({ changed: false }),
    );
  }

  private async mergeLiveModelsUnfenced(
    liveModels: GrokDiscoveredModel[],
    defaultModelId?: string,
    sourceContextKey?: string,
  ): Promise<ProviderModelCatalogRefreshResult> {
    const contextKey = this.getContextKey();
    if (sourceContextKey && sourceContextKey !== contextKey) {
      return { changed: false };
    }
    this.prepareLiveContext(contextKey);
    const settings = this.host.current;
    const enabledModelIds = new Set(settings.visibleModels ?? []);
    const normalizedLiveModels = normalizeGrokDiscoveredModels(liveModels)
      .map(model => (
        settings.visibleModels === null || enabledModelIds.has(model.rawId)
          ? model
          : clearGrokReasoningMetadata(model)
      ));
    if (normalizedLiveModels.length === 0) {
      return { changed: false };
    }
    const revision = ++this.liveRevision;
    for (const model of normalizedLiveModels) {
      const currentLive = this.liveModelsById.get(model.rawId);
      this.liveModelsById.set(
        model.rawId,
        {
          model: currentLive
            ? mergeGrokDiscoveredModels([currentLive.model], [model])[0]
            : model,
          revision,
        },
      );
    }
    const normalizedDefaultModelId = defaultModelId?.trim() || null;
    if (normalizedDefaultModelId) {
      this.liveDefaultModelId = normalizedDefaultModelId;
      this.liveDefaultRevision = revision;
    }

    this.pendingLiveRevisions.add(revision);
    let persisted: ProviderModelCatalogRefreshResult;
    try {
      persisted = await this.persistLiveModels(
        normalizedLiveModels,
        revision,
        contextKey,
      );
    } finally {
      this.pendingLiveRevisions.delete(revision);
    }
    if (persisted.changed) {
      this.host.notify();
    }
    return persisted;
  }

  cancel(): void {
    this.refreshes.cancel();
    if (this.state === 'refreshing') this.state = 'idle';
  }

  beginEnvironmentTransition(): void {
    this.transitionGate.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitionGate.endTransition();
  }

  async quiesceForEnvironmentChange(): Promise<void> {
    const activeOperations = [...this.activeMetadataOperations];
    await this.refreshes.quiesce();
    await Promise.all(activeOperations.map(operation => operation.catch(() => undefined)));
    this.liveContextKey = null;
    this.liveDefaultModelId = null;
    this.liveDefaultRevision = 0;
    this.liveModelsById.clear();
    this.pendingLiveRevisions.clear();
    this.state = 'idle';
  }

  dispose(): void {
    this.disposed = true;
    this.transitionGate.dispose();
    this.cancel();
  }

  private runMetadataOperation<T>(
    operation: () => Promise<T>,
    transitionOwner: boolean,
    disposedResult: () => T,
  ): Promise<T> {
    if (this.disposed) return Promise.resolve(disposedResult());
    if (this.transitionGate.isUnavailable() && !transitionOwner) {
      return this.transitionGate.waitUntilAvailable().then(() =>
        this.runMetadataOperation(operation, transitionOwner, disposedResult));
    }

    let promise: Promise<T>;
    try {
      promise = operation();
    } catch (error) {
      promise = Promise.reject(toError(error, 'Grok Build metadata operation failed'));
    }
    this.activeMetadataOperations.add(promise);
    void promise.then(
      () => this.activeMetadataOperations.delete(promise),
      () => this.activeMetadataOperations.delete(promise),
    );
    return promise;
  }

  private async runRefresh(
    generation: number,
    signal: AbortSignal,
    contextKey: string,
    context?: ProviderTransitionOwnerContext,
  ): Promise<GrokCatalogResult> {
    this.state = 'refreshing';
    const refreshStartRevision = this.liveRevision;
    const pendingLiveRevisionsAtStart = new Set(this.pendingLiveRevisions);

    try {
      const discovery = await this.service.discoverCatalog(
        signal,
        context,
      );
      if (!this.isCurrentRefresh(generation)) {
        if (this.disposed) this.state = 'idle';
        return this.skippedResult();
      }
      if (contextKey !== this.getContextKey()) {
        this.state = 'idle';
        return this.skippedResult();
      }
      if (discovery.kind === 'skipped') {
        this.state = this.getCachedCatalog() ? 'ready' : 'idle';
        return this.skippedResult();
      }
      if (discovery.diagnostics || discovery.models.length === 0) {
        this.state = 'failed';
        return {
          ...this.completedResult(),
          diagnostics: discovery.diagnostics ?? 'Grok Build models returned no available models',
        };
      }

      const persisted = await this.persistDiscovery(
        discovery,
        refreshStartRevision,
        pendingLiveRevisionsAtStart,
        contextKey,
        generation,
      );
      if (!this.isCurrentRefresh(generation)) {
        if (this.disposed) this.state = 'idle';
        return this.skippedResult();
      }
      this.state = 'ready';
      if (persisted.changed) {
        this.host.notify();
      }
      return {
        catalog: this.getCachedCatalog(),
        kind: 'completed',
        ...persisted,
      };
    } catch {
      if (!this.isCurrentRefresh(generation)) {
        if (this.disposed) this.state = 'idle';
        return this.skippedResult();
      }
      this.state = 'failed';
      return {
        ...this.completedResult(),
        diagnostics: 'Grok Build model catalog refresh failed',
      };
    } finally {
      if (signal.aborted && this.state === 'refreshing' && !this.refreshes.refreshing) {
        this.state = 'idle';
      }
    }
  }

  private async persistDiscovery(
    discovery: Extract<GrokModelCatalogDiscoveryResult, { kind: 'completed' }>,
    refreshStartRevision: number,
    pendingLiveRevisionsAtStart: ReadonlySet<number>,
    expectedContextKey: string,
    expectedGeneration: number,
  ): Promise<{ changed: boolean; persistedSettingsChanged: boolean }> {
    return this.persistCatalog(expectedContextKey, (current) => {
      const isApplicableLiveRevision = (revision: number): boolean => (
        revision > refreshStartRevision
        || pendingLiveRevisionsAtStart.has(revision)
      );
      const liveModels = this.liveContextKey === expectedContextKey
        ? Array.from(this.liveModelsById.values())
          .filter(entry => isApplicableLiveRevision(entry.revision))
          .map(entry => entry.model)
        : [];
      const liveDefaultModelId = this.liveContextKey === expectedContextKey
        && isApplicableLiveRevision(this.liveDefaultRevision)
        ? this.liveDefaultModelId
        : null;
      return snapshotFromDiscovery(
        discovery,
        current,
        liveModels,
        liveDefaultModelId,
      );
    }, expectedGeneration);
  }

  private async persistLiveModels(
    liveModels: GrokDiscoveredModel[],
    revision: number,
    expectedContextKey: string,
  ): Promise<{ changed: boolean; persistedSettingsChanged: boolean }> {
    return this.persistCatalog(expectedContextKey, (current) => {
      const latestModels = liveModels.map((model) => {
        const latest = this.liveContextKey === expectedContextKey
          ? this.liveModelsById.get(model.rawId)
          : null;
        return latest && latest.revision >= revision ? latest.model : model;
      });
      const latestDefaultModelId = this.liveContextKey === expectedContextKey
        && this.liveDefaultRevision >= revision
        ? this.liveDefaultModelId
        : null;
      return {
        defaultModelId: latestDefaultModelId ?? current?.defaultModelId ?? null,
        fingerprint: current?.fingerprint ?? '',
        models: mergeGrokDiscoveredModels(current?.models ?? [], latestModels),
        refreshedAt: current?.refreshedAt ?? 0,
      };
    });
  }

  private async persistCatalog(
    expectedContextKey: string,
    buildSnapshot: (current: GrokCatalogSnapshot | null) => GrokCatalogSnapshot,
    expectedGeneration?: number,
  ): Promise<{ changed: boolean; persistedSettingsChanged: boolean }> {
    let result = { changed: false, persistedSettingsChanged: false };
    await this.host.commit((settings, contextKey) => {
      if (
        this.disposed
        || (
          expectedGeneration !== undefined
          && !this.isCurrentRefresh(expectedGeneration)
        )
        || contextKey !== expectedContextKey
      ) {
        return null;
      }
      const current = settings.currentCatalog;
      const builtSnapshot = buildSnapshot(current);
      const visibleModels = settings.visibleModels;
      const enabledModelIds = new Set(visibleModels ?? []);
      const snapshot = visibleModels === null
        ? builtSnapshot
        : {
          ...builtSnapshot,
          models: builtSnapshot.models.map(model => (
            enabledModelIds.has(model.rawId)
              ? model
              : clearGrokReasoningMetadata(model)
          )),
        };
      const changed = !sameCatalogContent(current, snapshot);
      const persistedSettingsChanged = !sameValue(current, snapshot);
      result = { changed, persistedSettingsChanged };
      return persistedSettingsChanged ? snapshot : null;
    });
    return result;
  }

  private getContextKey(): string {
    return this.host.contextKey;
  }

  private isCurrentRefresh(generation: number): boolean {
    return !this.disposed && generation === this.refreshes.generation;
  }

  private prepareLiveContext(contextKey: string): void {
    if (this.liveContextKey === contextKey) return;
    this.liveContextKey = contextKey;
    this.liveDefaultModelId = null;
    this.liveDefaultRevision = 0;
    this.liveModelsById.clear();
    this.pendingLiveRevisions.clear();
  }

  private completedResult(): GrokCatalogResult {
    return {
      catalog: this.getCachedCatalog(),
      changed: false,
      kind: 'completed',
      persistedSettingsChanged: false,
    };
  }

  private skippedResult(): GrokCatalogResult {
    return {
      catalog: this.getCachedCatalog(),
      changed: false,
      kind: 'skipped',
      persistedSettingsChanged: false,
    };
  }
}

function snapshotFromDiscovery(
  discovery: Extract<GrokModelCatalogDiscoveryResult, { kind: 'completed' }>,
  current: GrokCatalogSnapshot | null,
  liveModels: GrokDiscoveredModel[],
  liveDefaultModelId: string | null,
): GrokCatalogSnapshot {
  const currentModelsById = new Map(
    (current?.models ?? []).map(model => [model.rawId, model] as const),
  );
  return {
    defaultModelId: liveDefaultModelId ?? discovery.defaultModelId,
    fingerprint: discovery.fingerprint,
    models: mergeGrokDiscoveredModels(discovery.models.map((discoveredModel) => {
      const currentModel = currentModelsById.get(discoveredModel.rawId);
      return currentModel
        ? mergeGrokDiscoveredModels([currentModel], [discoveredModel])[0]
        : discoveredModel;
    }), liveModels),
    refreshedAt: Date.now(),
  };
}

function sameCatalogContent(
  current: GrokCatalogSnapshot | null,
  next: GrokCatalogSnapshot,
): boolean {
  return current !== null && sameValue(
    { defaultModelId: current.defaultModelId, models: current.models },
    { defaultModelId: next.defaultModelId, models: next.models },
  );
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
