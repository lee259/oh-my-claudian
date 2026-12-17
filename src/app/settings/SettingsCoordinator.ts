export type SettingsMutation<T extends object> = (
  settings: T,
) => void | Promise<void>;

export type SettingsCommit<T extends object> = (
  settings: T,
) => void | Promise<void>;

export type ConditionalSettingsMutation<T extends object> = (
  settings: T,
) => boolean | Promise<boolean>;

export class SettingsPostCommitError extends Error {
  readonly committed = true;
  readonly phase = 'post-commit';

  constructor(readonly cause: unknown) {
    super('Settings were persisted, but post-commit publication failed.');
    this.name = 'SettingsPostCommitError';
  }
}

function publishSettings<T extends object>(settings: T, snapshot: T): void {
  const target = settings as Record<string, unknown>;
  const source = snapshot as Record<string, unknown>;
  for (const key of Object.keys(target)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      delete target[key];
    }
  }
  Object.assign(target, source);
}

export class SettingsCoordinator<T extends object> {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly settings: T,
    private readonly persist: (settings: T) => Promise<void>,
  ) {}

  mutate(
    mutation: SettingsMutation<T>,
    onCommitted?: SettingsCommit<T>,
  ): Promise<void> {
    return this.enqueueTransactional(async draft => {
      await mutation(draft);
      return true;
    }, onCommitted);
  }

  mutateConditionally(mutation: ConditionalSettingsMutation<T>): Promise<void> {
    return this.enqueueTransactional(mutation);
  }

  persistCurrent(): Promise<void> {
    return this.enqueueTransactional(() => true);
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  private enqueueTransactional(
    operation: ConditionalSettingsMutation<T>,
    onCommitted?: SettingsCommit<T>,
  ): Promise<void> {
    return this.enqueue(async () => {
      // Readers keep the same root object and see only the last successful write.
      const draft = structuredClone(this.settings);
      if (!await operation(draft)) return;
      await this.persist(draft);
      publishSettings(this.settings, draft);
      try {
        await onCommitted?.(this.settings);
      } catch (error) {
        throw new SettingsPostCommitError(error);
      }
    });
  }
}
