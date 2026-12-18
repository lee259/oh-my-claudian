import { CatalogRefreshCoordinator } from '@/core/providers/metadata/CatalogRefreshCoordinator';

function pending() {
  let complete!: (value: string) => void;
  const promise = new Promise<string>(resolve => { complete = resolve; });
  return { complete, promise };
}

it('shares a same-key operation and lets a waiting consumer abort independently', async () => {
  const catalog = new CatalogRefreshCoordinator(() => 'cancelled');
  const held = pending();
  const work = jest.fn(() => held.promise);
  const first = catalog.run('one', undefined, work);
  const follower = new AbortController();
  const second = catalog.run('one', { signal: follower.signal }, work);
  const third = catalog.run('one', undefined, work);
  follower.abort();
  await expect(second).resolves.toBe('cancelled');
  expect(work).toHaveBeenCalledTimes(1);
  held.complete('catalog');
  await expect(Promise.all([first, third])).resolves.toEqual(['catalog', 'catalog']);
});

it('supersedes old keys and ordinary refreshes and drains every outstanding probe', async () => {
  const catalog = new CatalogRefreshCoordinator(() => 'cancelled');
  const old = pending();
  const owner = pending();
  const stale = pending();
  const jobs: AbortSignal[] = [];
  const run = (key: string, held: ReturnType<typeof pending>, transition = false) =>
    catalog.run(key, { providerTransitionOwner: transition }, async (generation, signal) => {
      jobs.push(signal);
      const result = await held.promise;
      return generation === catalog.generation ? result : 'superseded';
    });
  const first = run('old', old);
  const second = run('new', stale);
  const third = run('new', owner, true);
  expect(jobs.map(signal => signal.aborted)).toEqual([true, true, false]);
  const drain = jest.fn();
  const closing = catalog.quiesce().then(drain);
  expect(jobs[2].aborted).toBe(true);
  owner.complete('late');
  await third;
  await new Promise(resolve => setImmediate(resolve));
  expect(drain).not.toHaveBeenCalled();
  old.complete('old');
  stale.complete('stale');
  await closing;
  expect(await Promise.all([first, second, third])).toEqual(Array(3).fill('superseded'));
});

it('invalidates publication on cancellation without waiting for a retry', async () => {
  const catalog = new CatalogRefreshCoordinator(() => 'cancelled');
  const old = pending();
  const publish = jest.fn();
  const operation = catalog.run('catalog', undefined, async generation => {
    const result = await old.promise;
    if (generation === catalog.generation) publish(result);
    return result;
  });
  catalog.cancel();
  old.complete('ignored abort');
  await operation;
  expect(publish).not.toHaveBeenCalled();
});

it('rejects stale publication even when discovery ignores cancellation, then permits retry', async () => {
  const catalog = new CatalogRefreshCoordinator(() => 'cancelled');
  const old = pending();
  const operation = catalog.run('catalog', undefined, async generation => {
    await old.promise;
    return generation === catalog.generation ? 'bad' : 'stale';
  });
  catalog.cancel();
  await expect(catalog.run('catalog', undefined, async () => 'new')).resolves.toBe('new');
  old.complete('ignored');
  await expect(operation).resolves.toBe('stale');
});

it('skips already aborted probes and recovers from failures', async () => {
  const catalog = new CatalogRefreshCoordinator(() => 'cancelled');
  const work = jest.fn(async () => { throw new Error('temporary'); });
  await expect(catalog.run('catalog', { signal: AbortSignal.abort() }, work)).resolves.toBe('cancelled');
  expect(work).not.toHaveBeenCalled();
  await expect(catalog.run('catalog', undefined, work)).rejects.toThrow('temporary');
  await expect(catalog.run('catalog', undefined, async () => 'ok')).resolves.toBe('ok');
});
