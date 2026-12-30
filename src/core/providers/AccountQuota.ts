import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

export interface QuotaWindow {
  label?: string;
  minutes?: number;
  used: number | null;
  resetAt?: number;
}

export interface AccountQuota {
  windows: QuotaWindow[];
  noPlan?: boolean;
  credits?: number | 'unlimited';
}

export type QuotaSource = { label: string; read: (refresh?: boolean) => Promise<AccountQuota> };

// Only the digest survives a read. Observe file replacement without opening credential files.
export async function quotaIdentity(inputs: unknown, files: string[], inheritedKeys: RegExp): Promise<string> {
  // SDK initialization mutates unrelated process variables during the first control request.
  const inherited = Object.keys(process.env).filter(key => inheritedKeys.test(key))
    .sort().map(key => [key, process.env[key]]);
  const revisions = await Promise.all(files.map(async path => {
    const info = await stat(path).catch(() => null);
    return [path, info?.ino, info?.mtimeMs, info?.size];
  }));
  return createHash('sha256').update(JSON.stringify([inputs, inherited, revisions])).digest('hex');
}

export class AccountQuotaService {
  private cached?: { key: string; expires: number; value: AccountQuota };
  private pending?: { key: string; controller: AbortController; result: Promise<AccountQuota> };
  private generation = 0;
  private suspended = false;

  constructor(
    private readonly identity: () => string | Promise<string>,
    private readonly probe: (signal: AbortSignal) => Promise<AccountQuota>,
  ) {}

  suspend(): void {
    this.suspended = true;
    this.generation++;
    this.cached = undefined;
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  resume(): void {
    this.suspended = false;
  }

  async read(refresh = false): Promise<AccountQuota> {
    try {
      const generation = this.generation;
      if (this.suspended) throw Error();
      const key = await this.identity();
      if (generation !== this.generation) throw Error();
      if (this.pending?.key === key) return await this.pending.result;
      if (!refresh && this.cached?.key === key && this.cached.expires > Date.now()) return this.cached.value;
      this.cached = undefined;
      this.pending?.controller.abort();
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 20_000);
      const cancelled = new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(Error()), { once: true });
      });
      const result = Promise.race([this.probe(controller.signal), cancelled]).then(async value => {
        if (key !== await this.identity() || controller.signal.aborted) throw Error();
        const now = Date.now();
        const expires = Math.min(now + 60_000, ...value.windows.map(w => w.resetAt ?? Infinity));
        this.cached = { key, expires, value };
        return value;
      }).finally(() => {
        window.clearTimeout(timer);
        if (this.pending?.controller === controller) this.pending = undefined;
      });
      this.pending = { key, controller, result };
      return await result;
    } catch {
      throw new Error('Account quota unavailable');
    }
  }
}

export function quotaRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function quotaWindow(used: unknown, reset: unknown, minutes?: unknown, label?: unknown): QuotaWindow {
  const time = typeof reset === 'string' ? Date.parse(reset) : typeof reset === 'number' ? reset * 1000 : NaN;
  return {
    used: typeof used === 'number' && Number.isFinite(used) && used >= 0 ? Math.min(100, used) : null,
    resetAt: Number.isFinite(new Date(time).getTime()) && time > 0 ? time : undefined,
    minutes: typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : undefined,
    label: typeof label === 'string' && /^[\p{L}\p{N} .()_+/-]{1,60}$/u.test(label) ? label : undefined,
  };
}
