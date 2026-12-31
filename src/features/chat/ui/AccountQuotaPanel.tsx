import { useEffect, useRef, useState } from 'preact/hooks';

import type { AccountQuota, QuotaSource } from '@/core/providers/AccountQuota';
import { getLocale, t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

export interface QuotaPanelProps {
  getQuotaSources?: () => QuotaSource[];
}

export interface AccountQuotaPanelProps extends QuotaPanelProps {
  defaultOpen?: boolean;
  hideToggle?: boolean;
  onBack?: () => void;
}

function formatWindowDuration(minutes?: number): string {
  if (!minutes) return '';
  const [unit, value] = minutes % 1440 === 0 ? ['day', minutes / 1440] as const
    : minutes % 60 === 0 ? ['hour', minutes / 60] as const : ['minute', minutes] as const;
  return new Intl.NumberFormat(getLocale(), { style: 'unit', unit }).format(value);
}

function ProviderQuota({ source }: { source: QuotaSource }) {
  const [quota, setQuota] = useState<AccountQuota | null | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(true);
  const [revision, setRevision] = useState(0);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  useEffect(() => {
    let active = true;
    setRefreshing(true);
    void sourceRef.current.read(revision > 0).then(value => {
      if (!active) return;
      setQuota(value);
      setRefreshing(false);
    }, () => {
      if (!active) return;
      setQuota(null);
      setRefreshing(false);
    });
    return () => { active = false; };
  }, [source.label, revision]);

  const initialLoading = quota === undefined && refreshing;
  const statusText = initialLoading ? t('common.loading')
    : quota === null ? t('chat.composer.quotaFailed')
    : quota?.noPlan ? t('chat.composer.quotaNoPlan')
    : quota && !quota.windows.length && quota.credits === undefined ? t('chat.composer.quotaUnknown')
    : null;

  return (
    <section className={`claudian-quota-provider${refreshing && !initialLoading ? ' is-refreshing' : ''}`}>
      <div className="claudian-quota-provider-header">
        <strong className="claudian-quota-provider-name">{source.label}</strong>
        <button
          type="button"
          className={`clickable-icon claudian-quota-refresh${refreshing ? ' claudian-quota-refresh--spinning' : ''}`}
          aria-label={`${t('common.refresh')} ${source.label}`}
          aria-disabled={refreshing}
          onClick={() => {
            if (refreshing) return;
            setRevision(value => value + 1);
          }}
        >
          <ObsidianIcon icon="refresh-cw" />
        </button>
      </div>
      <div className="claudian-quota-provider-body" aria-live="polite" aria-busy={refreshing}>
        {statusText && <div className="claudian-quota-status">{statusText}</div>}
        {quota?.windows.map((row, index) => {
          const duration = formatWindowDuration(row.minutes);
          const clampedUsed = row.used === null ? null : Math.min(100, Math.max(0, row.used));
          const toneClass = clampedUsed === null ? ''
            : clampedUsed >= 100 ? ' is-limit'
            : clampedUsed > 80 ? ' is-warning'
            : '';
          return (
            <div className="claudian-quota-window" key={index}>
              <div className="claudian-quota-heading">
                <span className="claudian-quota-window-label" title={[row.label, duration].filter(Boolean).join(' · ')}>
                  {row.label && <span className="claudian-quota-window-name">{row.label}</span>}
                  {row.label && duration && <span className="claudian-quota-window-sep" aria-hidden="true">·</span>}
                  {duration && <span className="claudian-quota-window-duration">{duration}</span>}
                </span>
                <span className={`claudian-quota-window-value${toneClass}`}>
                  {row.used === null ? t('chat.composer.quotaUnknown')
                    : t('chat.composer.quotaUsed', { percent: Number(row.used.toFixed(1)) })}
                </span>
              </div>
              {clampedUsed !== null && (
                <div className="claudian-quota-bar" aria-hidden="true">
                  <div className={`claudian-quota-bar-fill${toneClass}`} style={{ width: `${clampedUsed}%` }} />
                </div>
              )}
              {row.resetAt && (
                <div className="claudian-quota-reset">
                  {t('chat.composer.quotaReset', {
                    time: new Date(row.resetAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' }),
                  })}
                </div>
              )}
            </div>
          );
        })}
        {quota?.credits !== undefined && (
          <div className="claudian-quota-credits">
            {t('chat.composer.quotaCredits', {
              count: quota.credits === 'unlimited' ? '∞' : quota.credits.toLocaleString(getLocale()),
            })}
          </div>
        )}
      </div>
    </section>
  );
}

export function AccountQuotaPanel({ getQuotaSources, defaultOpen = false, hideToggle = false, onBack }: AccountQuotaPanelProps) {
  const [opened, setOpened] = useState<QuotaSource[] | null>(() => {
    if (!defaultOpen && !hideToggle) return null;
    const initial = getQuotaSources?.();
    return initial?.length ? initial : null;
  });
  const sources = opened ?? getQuotaSources?.();
  if (!sources?.length) return null;

  return (
    <div className={`claudian-quota${hideToggle ? ' claudian-quota--subview' : ''}`}>
      {hideToggle && onBack && (
        <button
          type="button"
          className="claudian-context-action-button claudian-quota-back"
          onClick={onBack}
        >
          <ObsidianIcon className="claudian-context-action-icon" icon="chevron-left" />
          <span>{t('chat.composer.accountQuota')}</span>
        </button>
      )}
      {!hideToggle && (
        <button
          type="button"
          className="claudian-context-action-button claudian-quota-toggle"
          aria-expanded={!!opened}
          onClick={() => setOpened(opened ? null : (getQuotaSources?.() ?? null))}
        >
          <ObsidianIcon className="claudian-context-action-icon" icon="gauge" />
          <span className="claudian-quota-toggle-label">{t('chat.composer.accountQuota')}</span>
          <ObsidianIcon className="claudian-quota-toggle-chevron" icon={opened ? 'chevron-up' : 'chevron-down'} />
        </button>
      )}
      {opened && (
        <div className="claudian-quota-list">
          {opened.map(source => <ProviderQuota key={source.label} source={source} />)}
        </div>
      )}
    </div>
  );
}
