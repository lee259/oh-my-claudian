import { join } from 'node:path';

import { runProcessProbe } from '@/core/process/ProcessProbe';
import { type AccountQuota, AccountQuotaService, quotaIdentity, quotaRecord, quotaWindow } from '@/core/providers/AccountQuota';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { supportsAntigravityUsageCommand } from '../capabilities';
import { resolveAntigravityStoreRoot } from '../history/AntigravityHistoryPaths';
import { resolveAntigravityLaunchSpec } from './AntigravityExecutionContext';

export function decodeAntigravityQuota(value: unknown): AccountQuota {
  if (!quotaRecord(value) || value.status === 'error' || !quotaRecord(value.command)) throw Error();
  const data = value.command.data;
  if (!quotaRecord(data) || !Array.isArray(data.groups)) throw Error();
  const result: AccountQuota = { windows: [] };
  for (const group of data.groups.filter(quotaRecord)) {
    if (!Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets.filter(quotaRecord)) {
      const remaining = bucket.remaining_fraction;
      const used = typeof remaining === 'number' && remaining >= 0 && remaining <= 1 ? (1 - remaining) * 100 : null;
      const label = [bucket.name ?? group.name, bucket.window].filter(Boolean).join(' ');
      result.windows.push(quotaWindow(used, bucket.reset_time, undefined, label));
    }
  }
  return result;
}

export function createAntigravityQuota(host: ProviderRuntimeHost) {
  const launch = () => resolveAntigravityLaunchSpec(host, ['usage', '--json']);
  return new AccountQuotaService(async () => {
    const spec = await launch();
    const root = resolveAntigravityStoreRoot(spec.env);
    return quotaIdentity([spec.command, host.environmentText], [
      spec.command, ...(root ? [join(root, 'settings.json')] : []),
    ], /^(?:AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|PATH$|HOME$|USERPROFILE$)/i);
  }, async signal => {
    const spec = await launch();
    const version = await runProcessProbe({ ...spec, args: ['--version'], signal });
    if (!supportsAntigravityUsageCommand(version)) throw Error();
    const output = await runProcessProbe({ ...spec, signal });
    if (!output) throw Error();
    return decodeAntigravityQuota(JSON.parse(output));
  });
}
