import { join } from 'node:path';

import { runProcessProbe } from '@/core/process/ProcessProbe';
import { type AccountQuota, AccountQuotaService, quotaIdentity, quotaRecord, quotaWindow } from '@/core/providers/AccountQuota';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';

import { supportsAntigravityUsageCommand } from '../capabilities';
import { resolveAntigravityStoreRoot } from '../history/AntigravityHistoryPaths';
import { resolveAntigravityLaunchSpec } from './AntigravityExecutionContext';

const GENERIC_LIMIT_BUCKET_NAME = /^(?:weekly|daily|monthly|hourly|five[- ]?hour|\d+\s*(?:h|hr|hour|hours|d|day|days|m|min|mins|minute|minutes))?\s*limit(?:\s+remaining)?$/i;

function parseAntigravityWindowMinutes(windowValue: unknown): number | undefined {
  if (typeof windowValue !== 'string') return undefined;
  const normalized = windowValue.trim().toLowerCase();
  if (normalized === 'weekly' || normalized === 'week' || normalized === '1w') return 7 * 1440;
  if (normalized === 'daily' || normalized === 'day' || normalized === '1d') return 1440;
  if (normalized === 'hourly' || normalized === 'hour' || normalized === '1h') return 60;
  const match = /^(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/.exec(normalized);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2][0];
  if (!Number.isSafeInteger(amount) || amount <= 0) return undefined;
  if (unit === 'w') return amount * 7 * 1440;
  if (unit === 'd') return amount * 1440;
  if (unit === 'h') return amount * 60;
  return amount;
}

function resolveAntigravityBucketLabel(groupName: unknown, bucketName: unknown, windowValue: unknown, minutes: number | undefined): string | undefined {
  const groupText = typeof groupName === 'string' ? groupName.trim() : '';
  const bucketText = typeof bucketName === 'string' ? bucketName.trim() : '';
  const cleanedBucket = bucketText && !GENERIC_LIMIT_BUCKET_NAME.test(bucketText) ? bucketText : '';
  const parts: string[] = [];
  if (groupText) parts.push(groupText);
  if (cleanedBucket && cleanedBucket.toLowerCase() !== groupText.toLowerCase()) parts.push(cleanedBucket);
  if (!minutes && typeof windowValue === 'string' && windowValue.trim()) {
    const windowText = windowValue.trim();
    if (!parts.some(part => part.toLowerCase().includes(windowText.toLowerCase()))) {
      parts.push(windowText);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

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
      const minutes = parseAntigravityWindowMinutes(bucket.window);
      const label = resolveAntigravityBucketLabel(group.name, bucket.name, bucket.window, minutes);
      result.windows.push(quotaWindow(used, bucket.reset_time, minutes, label));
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
