import type { ProviderTransitionOwnerContext } from '../types';

interface Refresh<T> {
  key: string;
  owner: boolean;
  controller: AbortController;
  promise: Promise<T>;
}

/** One publishable refresh at a time. Superseded work remains owned until it settles. */
export class CatalogRefreshCoordinator<T> {
  private active?: Refresh<T>;
  private readonly pending = new Set<Promise<T>>();
  private revision = 0;

  constructor(private readonly cancelled: () => T) {}

  get generation(): number { return this.revision; }
  get refreshing(): boolean { return !!this.active; }

  run(
    key: string,
    context: ProviderTransitionOwnerContext | undefined,
    discover: (generation: number, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const signal = context?.signal;
    if (signal?.aborted) return Promise.resolve(this.cancelled());
    const owner = context?.providerTransitionOwner === true;
    const previous = this.active;
    if (previous?.key === key && (!owner || previous.owner)) return this.join(previous.promise, signal);

    const generation = ++this.revision;
    const controller = new AbortController();
    // Publish the reservation before abort or discovery callbacks can re-enter.
    let resolve!: (result: Promise<T>) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
    const refresh = { key, owner, controller, promise };
    this.active = refresh;
    this.pending.add(promise);
    const abort = () => { if (this.active === refresh) this.cancel(); };
    const finish = () => {
      signal?.removeEventListener('abort', abort);
      this.pending.delete(promise);
      if (this.active === refresh) this.active = undefined;
    };
    void promise.then(finish, finish);
    signal?.addEventListener('abort', abort, { once: true });
    previous?.controller.abort();
    try {
      resolve(controller.signal.aborted ? Promise.resolve(this.cancelled()) : discover(generation, controller.signal));
    } catch (error) {
      reject(error);
    }
    return promise;
  }

  cancel(): void {
    const previous = this.active;
    this.active = undefined;
    this.revision++;
    previous?.controller.abort();
  }

  async quiesce(): Promise<void> {
    const pending = [...this.pending];
    this.cancel();
    await Promise.allSettled(pending);
  }

  private join(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    return new Promise<T>((resolve, reject) => {
      const abort = () => resolve(this.cancelled());
      signal.addEventListener('abort', abort, { once: true });
      const cleanup = () => signal.removeEventListener('abort', abort);
      void promise.then(value => { cleanup(); resolve(value); }, error => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }
}
