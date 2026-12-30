import { homedir } from 'node:os';
import { join } from 'node:path';

import { type AccountQuota, AccountQuotaService, quotaIdentity, quotaRecord, quotaWindow } from '@/core/providers/AccountQuota';
import type { ProviderLaunchHost } from '@/core/providers/ProviderRuntimeHost';

import { CodexAppServerProcess } from './CodexAppServerProcess';
import { initializeCodexAppServerTransport, resolveCodexAppServerLaunchSpec } from './codexAppServerSupport';
import { CodexRpcTransport } from './CodexRpcTransport';

export function decodeCodexQuota(value: unknown): AccountQuota {
  if (!quotaRecord(value)) throw Error();
  const byId = value.rateLimitsByLimitId;
  const groups = quotaRecord(byId) ? Object.values(byId).filter(quotaRecord) : [];
  if (!groups.length && quotaRecord(value.rateLimits)) groups.push(value.rateLimits);
  if (!groups.length) throw Error();
  const result: AccountQuota = { windows: [] };
  for (const group of groups) {
    for (const row of [group.primary, group.secondary]) {
      if (quotaRecord(row)) result.windows.push(quotaWindow(row.usedPercent, row.resetsAt, row.windowDurationMins, group.limitName ?? group.limitId));
    }
    const credits = group.credits;
    if (!quotaRecord(credits) || result.credits !== undefined) continue;
    if (credits.unlimited === true) result.credits = 'unlimited';
    else if (typeof credits.balance === 'string' && /^\d+(\.\d+)?$/.test(credits.balance)) result.credits = Number(credits.balance);
  }
  return result;
}

export function createCodexQuota(host: ProviderLaunchHost) {
  return new AccountQuotaService(async () => {
    const spec = await resolveCodexAppServerLaunchSpec(host);
    const home = spec.env.CODEX_HOME || join(spec.env.HOME || spec.env.USERPROFILE || homedir(), '.codex');
    return quotaIdentity([spec.command, spec.args, spec.target, host.environmentText], [
      spec.command, join(spec.pathMapper.toHostPath(home) ?? home, 'auth.json'),
    ], /^(?:OPENAI_|CODEX_|PATH$|HOME$|USERPROFILE$)/i);
  }, async signal => {
    const spec = await resolveCodexAppServerLaunchSpec(host);
    signal.throwIfAborted();
    const server = new CodexAppServerProcess(spec);
    const transport = new CodexRpcTransport(server);
    const cancel = () => transport.dispose();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      server.start();
      transport.start();
      await initializeCodexAppServerTransport(transport);
      return decodeCodexQuota(await transport.request('account/rateLimits/read', {}));
    } finally {
      signal.removeEventListener('abort', cancel);
      transport.dispose();
      await server.shutdown();
    }
  });
}
