import {
  SettingsCoordinator,
  SettingsPostCommitError,
} from '@/app/settings/SettingsCoordinator';

describe('SettingsCoordinator', () => {
  it.each([true, false])('isolates nested changes until persistence settles (success: %s)', async success => {
    const settings = { model: { id: 'old' }, obsolete: true as boolean | undefined };
    const original = settings.model;
    let finish!: () => void;
    let started!: () => void;
    const writing = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const coordinator = new SettingsCoordinator(settings, async draft => {
      started();
      await gate;
      if (!success) throw new Error('disk failure');
      draft.model.id = 'normalized';
    });
    const pending = coordinator.mutate(draft => {
      draft.model.id = 'pending';
      Reflect.deleteProperty(draft, 'obsolete');
    });
    await writing;
    expect(settings).toEqual({ model: { id: 'old' }, obsolete: true });
    finish();
    const result = await pending.then(() => 'saved', (error: Error) => error.message);
    expect(result).toBe(success ? 'saved' : 'disk failure');
    expect(settings).toEqual(success
      ? { model: { id: 'normalized' } }
      : { model: { id: 'old' }, obsolete: true });
    expect(settings.model === original).toBe(!success);
  });

  it('keeps conditional edits private even while the decision is pending', async () => {
    const settings = { enabled: true };
    const coordinator = new SettingsCoordinator(settings, jest.fn());
    await coordinator.mutateConditionally(async draft => {
      draft.enabled = false;
      await Promise.resolve();
      expect(settings.enabled).toBe(true);
      return false;
    });
    expect(settings.enabled).toBe(true);
  });

  it('serializes mutation closures over the latest in-memory settings', async () => {
    const settings: Record<string, unknown> = { alpha: 0, beta: 0 };
    const persisted: Array<Record<string, unknown>> = [];
    const coordinator = new SettingsCoordinator(settings, async (current) => {
      persisted.push({ ...current });
    });

    const first = coordinator.mutate((current) => {
      current.alpha = 1;
    });
    const second = coordinator.mutate((current) => {
      expect(current.alpha).toBe(1);
      current.beta = 2;
    });
    await Promise.all([first, second]);

    expect(settings).toEqual({ alpha: 1, beta: 2 });
    expect(persisted).toEqual([
      { alpha: 1, beta: 0 },
      { alpha: 1, beta: 2 },
    ]);
  });

  it('publishes committed side effects before the next queued mutation starts', async () => {
    const settings: Record<string, unknown> = { value: 0 };
    const events: string[] = [];
    const coordinator = new SettingsCoordinator(settings, async () => {
      events.push('persist');
    });

    const first = coordinator.mutate(
      current => { current.value = 1; },
      () => { events.push('commit'); },
    );
    const second = coordinator.mutate(current => {
      events.push(`next:${current.value}`);
    });
    await Promise.all([first, second]);

    expect(events).toEqual(['persist', 'commit', 'next:1', 'persist']);
  });

  it('rolls back a failed save before running later queued mutations', async () => {
    const settings: Record<string, unknown> = {
      nested: { committed: true },
    };
    const persist = jest.fn()
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValueOnce(undefined);
    const coordinator = new SettingsCoordinator(settings, persist);

    const first = coordinator.mutate(current => {
      current.first = true;
      current.nested = { committed: false };
    });
    const second = coordinator.mutate(current => {
      expect(current).toEqual({ nested: { committed: true } });
      current.second = true;
    });

    await expect(first).rejects.toThrow('write failed');
    await expect(second).resolves.toBeUndefined();

    expect(settings).toEqual({ nested: { committed: true }, second: true });
    expect(persist).toHaveBeenCalledTimes(2);
  });

  it('restores the snapshot when the mutation itself rejects', async () => {
    const originalError = new Error('mutation failed');
    const settings: Record<string, unknown> = { value: 'committed' };
    const persist = jest.fn().mockResolvedValue(undefined);
    const coordinator = new SettingsCoordinator(settings, persist);

    await expect(coordinator.mutate(async current => {
      current.value = 'partial';
      throw originalError;
    })).rejects.toBe(originalError);

    expect(settings).toEqual({ value: 'committed' });
    expect(persist).not.toHaveBeenCalled();
  });

  it('does not publish committed side effects when persistence rejects', async () => {
    const writeError = new Error('write failed');
    const settings: Record<string, unknown> = { value: 'old' };
    const coordinator = new SettingsCoordinator(
      settings,
      jest.fn().mockRejectedValue(writeError),
    );
    const commit = jest.fn();

    await expect(coordinator.mutate(
      current => { current.value = 'new'; },
      commit,
    )).rejects.toBe(writeError);

    expect(commit).not.toHaveBeenCalled();
    expect(settings).toEqual({ value: 'old' });
  });

  it('reports post-commit publication separately and keeps the durable state for queued work', async () => {
    const publicationError = new Error('publication failed');
    const settings: Record<string, unknown> = { value: 'old' };
    const persisted: string[] = [];
    const coordinator = new SettingsCoordinator(settings, async current => {
      persisted.push(String(current.value));
    });

    const first = coordinator.mutate(
      current => { current.value = 'durable'; },
      () => { throw publicationError; },
    );
    const second = coordinator.mutate(current => {
      expect(current.value).toBe('durable');
      current.value = 'next';
    });

    await expect(first).rejects.toMatchObject({
      cause: publicationError,
      committed: true,
      phase: 'post-commit',
    });
    await expect(first).rejects.toBeInstanceOf(SettingsPostCommitError);
    await expect(second).resolves.toBeUndefined();

    expect(settings).toEqual({ value: 'next' });
    expect(persisted).toEqual(['durable', 'next']);
  });

  it('serializes compatibility saves with mutations', async () => {
    const settings: Record<string, unknown> = { value: 1 };
    const persisted: number[] = [];
    const coordinator = new SettingsCoordinator(settings, async current => {
      persisted.push(current.value as number);
    });

    await Promise.all([
      coordinator.persistCurrent(),
      coordinator.mutate(current => { current.value = 2; }),
    ]);

    expect(persisted).toEqual([1, 2]);
  });

  it.each([false, true])('discards rejected conditional changes before the next mutation (async: %s)', async (asynchronous) => {
    const settings: Record<string, unknown> = {
      transient: 0, persisted: 0, retained: true,
      providers: { claude: { enabled: true }, codex: { enabled: false } },
    };
    const persisted: Array<Record<string, unknown>> = [];
    const coordinator = new SettingsCoordinator(settings, async current => {
      persisted.push({ ...current });
    });

    const rejected = coordinator.mutateConditionally(current => {
      current.transient = 1;
      delete current.retained;
      current.added = true;
      (current.providers as Record<string, unknown>).claude = { enabled: false };
      return asynchronous ? Promise.resolve(false) : false;
    });
    const accepted = coordinator.mutateConditionally(current => {
      expect(current).toEqual({
        transient: 0, persisted: 0, retained: true,
        providers: { claude: { enabled: true }, codex: { enabled: false } },
      });
      current.persisted = 2;
      return true;
    });
    await Promise.all([rejected, accepted]);

    const expected = {
      transient: 0, persisted: 2, retained: true,
      providers: { claude: { enabled: true }, codex: { enabled: false } },
    };
    expect(settings).toEqual(expected);
    expect(persisted).toEqual([expected]);
  });
});
