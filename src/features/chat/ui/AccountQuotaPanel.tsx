import { useEffect, useState } from 'preact/hooks';

import type { AccountQuota, QuotaSource, QuotaWindow } from '@/core/providers/AccountQuota';
import { getLocale, t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

export interface QuotaPanelProps {
  getQuotaSources?: () => QuotaSource[];
}

function windowLabel({ minutes, label }: QuotaWindow): string {
  if (!minutes) return label ?? '';
  const [unit, value] = minutes % 1440 === 0 ? ['day', minutes / 1440] as const
    : minutes % 60 === 0 ? ['hour', minutes / 60] as const : ['minute', minutes] as const;
  return [label, new Intl.NumberFormat(getLocale(), { style: 'unit', unit }).format(value)].filter(Boolean).join(' · ');
}

function ProviderQuota({ source }: { source: QuotaSource }) {
  const [quota, setQuota] = useState<AccountQuota | null>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void source.read(revision > 0).then(value => {
      if (active) setQuota(value);
    }, () => {
      if (active) setQuota(null);
    });
    return () => { active = false; };
  }, [source, revision]);
  return (
    <section className="claudian-quota-provider">
      <div className="claudian-quota-heading">
        <strong>{source.label}</strong>
        <button type="button" className="clickable-icon claudian-quota-refresh"
          aria-label={`${t('common.refresh')} ${source.label}`} aria-disabled={quota === undefined}
          onClick={() => {
            if (quota === undefined) return;
            setQuota(undefined);
            setRevision(revision + 1);
          }}>
          <ObsidianIcon icon="refresh-cw" />
        </button>
      </div>
      <div aria-live="polite" aria-busy={quota === undefined}>
        {quota === undefined ? t('common.loading') : quota === null ? t('chat.composer.quotaFailed')
          : quota.noPlan ? t('chat.composer.quotaNoPlan')
          : !quota.windows.length && quota.credits === undefined ? t('chat.composer.quotaUnknown') : null}
        {quota?.windows.map((row, index) => (
          <div className="claudian-quota-window" key={index}>
            <div className="claudian-quota-heading">
              <span>{windowLabel(row)}</span>
              <span>{row.used === null ? t('chat.composer.quotaUnknown') :
                t('chat.composer.quotaUsed', { percent: Number(row.used.toFixed(1)) })}</span>
            </div>
            {row.used !== null && <progress max={100} value={row.used} aria-hidden="true" />}
            {row.resetAt && <div className="claudian-quota-reset">{t('chat.composer.quotaReset', {
              time: new Date(row.resetAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' }),
            })}</div>}
          </div>
        ))}
        {quota?.credits !== undefined && t('chat.composer.quotaCredits', {
          count: quota.credits === 'unlimited' ? '∞' : quota.credits.toLocaleString(getLocale()),
        })}
      </div>
    </section>
  );
}

export function AccountQuotaPanel({ getQuotaSources }: QuotaPanelProps) {
  const [opened, setOpened] = useState<QuotaSource[] | null>(null);
  const sources = getQuotaSources?.();
  if (!sources?.length) return null;
  return (
    <div className="claudian-quota">
      <button type="button" className="claudian-context-action-button claudian-quota-toggle"
        aria-expanded={!!opened} onClick={() => setOpened(opened ? null : sources)}>
        <ObsidianIcon icon="gauge" />
        <span>{t('chat.composer.accountQuota')}</span>
        <ObsidianIcon icon={opened ? 'chevron-up' : 'chevron-down'} />
      </button>
      {opened?.map(source => <ProviderQuota key={source.label} source={source} />)}
    </div>
  );
}
