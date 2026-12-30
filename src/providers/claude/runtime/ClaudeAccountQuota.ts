import { join } from 'node:path';

import { type AccountQuota, AccountQuotaService, quotaIdentity, quotaRecord, quotaWindow } from '@/core/providers/AccountQuota';

import type { ClaudeCatalogHost } from './ClaudeModelCatalog';
import { probeClaudeControl } from './probeClaudeModels';

export function decodeClaudeQuota(value: unknown): AccountQuota {
  if (!quotaRecord(value)) throw Error();
  if (value.rate_limits_available === false) return { windows: [], noPlan: true };
  const limits = value.rate_limits;
  if (!quotaRecord(limits)) throw Error();
  const result: AccountQuota = { windows: [] };
  for (const [key, label] of Object.entries({
    five_hour: undefined, seven_day: undefined, seven_day_opus: 'Opus', seven_day_sonnet: 'Sonnet', seven_day_oauth_apps: 'OAuth',
  })) {
    const row = limits[key];
    if (quotaRecord(row)) result.windows.push(quotaWindow(row.utilization, row.resets_at, key === 'five_hour' ? 300 : 10080, label));
  }
  if (Array.isArray(limits.model_scoped)) {
    for (const row of limits.model_scoped.filter(quotaRecord)) {
      result.windows.push(quotaWindow(row.utilization, row.resets_at, 10080, row.display_name));
    }
  }
  const extra = limits.extra_usage;
  if (quotaRecord(extra) && extra.is_enabled === true && typeof extra.monthly_limit === 'number' && typeof extra.used_credits === 'number') {
    result.credits = Math.max(0, extra.monthly_limit - extra.used_credits);
  }
  return result;
}

export function createClaudeQuota(host: ClaudeCatalogHost, configDir: () => string) {
  return new AccountQuotaService(async () => {
    const dir = configDir();
    const cli = await host.resolveCliPath();
    return quotaIdentity([cli, host.environmentText, host.loadUserSettings], [
      ...(cli ? [cli] : []), join(dir, '.credentials.json'), join(dir, '.claude.json'), join(dir, '..', '.claude.json'),
    ], /^(?:ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|PATH$|HOME$|USERPROFILE$|AWS_|GOOGLE_)/i);
  }, signal => probeClaudeControl(host, async query => decodeClaudeQuota(
    await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
  ), signal));
}
