import { setIcon } from 'obsidian';
import type { Ref } from 'preact';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'preact/hooks';

import type { UsageInfo } from '@/core/types';
import { t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

import { getFileBasename, getFileParentLabels } from '../utils/activityFilePath';
import { AccountQuotaPanel, type QuotaPanelProps } from './AccountQuotaPanel';
import type { WorkingContextFile } from './workingContextSummary';

const SIZE = 16;
const STROKE_WIDTH = 2;
const RADIUS = (SIZE - STROKE_WIDTH) / 2;
const CENTER = SIZE / 2;
const ARC_RADIANS = 240 * Math.PI / 180;
const CIRCUMFERENCE = RADIUS * ARC_RADIANS;
const start = 150 * Math.PI / 180;
const end = 390 * Math.PI / 180;
const path = `M ${CENTER + RADIUS * Math.cos(start)} ${CENTER + RADIUS * Math.sin(start)} A ${RADIUS} ${RADIUS} 0 1 1 ${CENTER + RADIUS * Math.cos(end)} ${CENTER + RADIUS * Math.sin(end)}`;

function formatTokens(tokens: number): string {
  return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

function formatFilesSummary(files: readonly WorkingContextFile[]): string {
  const editedCount = files.filter(file => file.kind === 'edited').length;
  const readCount = files.filter(file => file.kind === 'read').length;
  const parts: string[] = [];
  if (editedCount > 0) {
    parts.push(t(editedCount === 1 ? 'chat.activity.editedOne' : 'chat.activity.editedMany', { count: editedCount }));
  }
  if (readCount > 0) {
    parts.push(t(readCount === 1 ? 'chat.activity.readOne' : 'chat.activity.readMany', { count: readCount }));
  }
  return parts.join(' · ');
}

export interface UsageControls {
  percentage: number | null;
  details?: string;
  warning?: boolean;
  open: (returnTarget: HTMLButtonElement) => void;
}

export interface ContextUsageMeterViewProps extends QuotaPanelProps {
  controlsRef?: Ref<UsageControls | null>;
  usage: UsageInfo | null;
  visible: boolean;
  files?: readonly WorkingContextFile[];
  onOpenFile?: (filePath: string) => void;
  onCompact?: () => void;
  compactDisabled?: boolean;
}

export function ContextUsageMeterView({
  getQuotaSources,
  usage,
  controlsRef,
  visible,
  files = [],
  onOpenFile,
  onCompact,
  compactDisabled = false,
}: ContextUsageMeterViewProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [view, setView] = useState<'summary' | 'files' | 'quota'>('summary');
  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const returnTarget = useRef<HTMLButtonElement | null>(null);
  const pending = usage?.contextPendingAfterCompaction;
  const details = pending ? t('chat.composer.contextPendingAfterCompaction')
    : usage ? `${formatTokens(usage.contextTokens)} / ${formatTokens(usage.contextWindow)}` : undefined;
  useImperativeHandle(controlsRef ?? null, () => visible && usage ? {
    percentage: pending ? null : usage.percentage,
    details,
    warning: usage.percentage > 80,
    open: trigger => {
      returnTarget.current = trigger;
      setView('summary');
      setIsOpen(true);
    },
  } : null);
  useLayoutEffect(() => {
    if (isOpen && returnTarget.current) popoverRef.current?.focus();
    if (!isOpen) returnTarget.current = null;
  }, [isOpen]);

  useEffect(() => {
    if (!visible && isOpen) setIsOpen(false);
  }, [visible, isOpen]);

  useEffect(() => {
    if (!isOpen && view !== 'summary') setView('summary');
  }, [isOpen, view]);

  useEffect(() => {
    if (view === 'files' && files.length === 0) setView('summary');
  }, [view, files.length]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const ownerDocument = rootRef.current?.ownerDocument;
    if (!ownerDocument) return undefined;

    const handlePointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setIsOpen(false);
        (returnTarget.current ?? rootRef.current)?.focus();
      }
    };

    const ownerWindow = ownerDocument.defaultView;
    ownerDocument.addEventListener('pointerdown', handlePointerDown);
    // Obsidian can stop Escape at the window before it reaches the document.
    ownerWindow?.addEventListener('keydown', handleKeyDown, true);
    return () => {
      ownerDocument.removeEventListener('pointerdown', handlePointerDown);
      ownerWindow?.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen]);

  const percentage = usage?.percentage ?? 0;
  const clampedPercent = Math.min(100, Math.max(0, percentage));
  const warning = percentage > 80;
  const remainingTokens = usage ? Math.max(0, usage.contextWindow - usage.contextTokens) : 0;
  const inputTokens = usage?.inputTokens ?? 0;
  const cacheReadTokens = usage?.cacheReadInputTokens ?? 0;
  const cacheWriteTokens = usage?.cacheCreationInputTokens ?? 0;
  const totalMeasuredInput = inputTokens + cacheReadTokens + cacheWriteTokens;
  const hasBreakdown = totalMeasuredInput > 0;
  const cacheHitPercent = totalMeasuredInput > 0 && cacheReadTokens > 0
    ? Math.round((cacheReadTokens / totalMeasuredInput) * 100)
    : 0;
  const tooltip = warning ? `${details} (${t('chat.composer.contextUsageApproachingLimit')})` : details;
  const offset = CIRCUMFERENCE - (clampedPercent / 100) * CIRCUMFERENCE;

  const parents = isOpen && view === 'files' ? getFileParentLabels(files.map(file => file.path)) : null;
  const hasQuotaSources = Boolean(isOpen && getQuotaSources?.().length);
  const toggleOpen = () => {
    if (!usage) return;
    setIsOpen(open => !open);
  };

  return (
    <div
      ref={rootRef}
      className={`claudian-context-meter${visible ? '' : ' claudian-hidden'}${warning ? ' warning' : ''}${isOpen ? ' claudian-context-meter--open' : ''}`}
      role="progressbar"
      tabIndex={usage ? 0 : -1}
      aria-label={isOpen ? undefined : t('chat.composer.contextUsage')}
      aria-labelledby={isOpen ? 'claudian-context-popover-title' : undefined}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pending ? undefined : usage?.percentage}
      aria-valuetext={details}
      aria-expanded={isOpen}
      aria-haspopup="dialog"
      data-tooltip={tooltip}
      onClick={toggleOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          toggleOpen();
        }
      }}
    >
      <div className="claudian-context-meter-gauge">
        {pending ? <span aria-hidden="true">…</span> : <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`}>
          <path className="claudian-meter-bg" d={path} fill="none" stroke-width={STROKE_WIDTH} stroke-linecap="round" />
          <path className="claudian-meter-fill" d={path} fill="none" stroke-width={STROKE_WIDTH} stroke-linecap="round"
            stroke-dasharray={CIRCUMFERENCE} stroke-dashoffset={offset} />
        </svg>}
      </div>
      <span className="claudian-context-meter-percent">{usage && !pending ? `${usage.percentage}%` : ''}</span>
      {isOpen && usage && (
        <div
          ref={popoverRef}
          tabIndex={-1}
          className="claudian-context-popover"
          data-view={view}
          role="dialog"
          aria-labelledby="claudian-context-popover-title"
          onClick={(event) => event.stopPropagation()}
        >
          {view === 'summary' && (
            <>
              <div className="claudian-context-popover-header">
                <span id="claudian-context-popover-title" className="claudian-context-popover-title">{t('chat.composer.contextUsage')}</span>
                {!pending && <span className="claudian-context-popover-percent">{`${usage.percentage}%`}</span>}
              </div>
              {pending ? <div className="claudian-context-popover-tokens">{details}</div> : (
                <>
                  <div className="claudian-context-popover-bar" aria-hidden="true">
                    <div className="claudian-context-popover-bar-fill" style={{ width: `${clampedPercent}%` }} />
                  </div>
                  <div className="claudian-context-popover-tokens-row">
                    <span className="claudian-context-popover-tokens">{details}</span>
                    <span className="claudian-context-popover-remaining">
                      {t('chat.composer.contextRemaining', { tokens: formatTokens(remainingTokens) })}
                    </span>
                  </div>
                </>
              )}
              {!pending && hasBreakdown && (
                <div className="claudian-context-popover-breakdown">
                  <div className="claudian-context-popover-breakdown-row">
                    <span>{t('chat.composer.contextInputTokens')}</span>
                    <span className="claudian-context-popover-breakdown-value">{formatTokens(inputTokens)}</span>
                  </div>
                  {cacheReadTokens > 0 && (
                    <div className="claudian-context-popover-breakdown-row">
                      <span>{t('chat.composer.contextCacheRead')}</span>
                      <span className="claudian-context-popover-breakdown-value">
                        {formatTokens(cacheReadTokens)}
                        {cacheHitPercent > 0 ? ` (${cacheHitPercent}%)` : ''}
                      </span>
                    </div>
                  )}
                  {cacheWriteTokens > 0 && (
                    <div className="claudian-context-popover-breakdown-row">
                      <span>{t('chat.composer.contextCacheWrite')}</span>
                      <span className="claudian-context-popover-breakdown-value">
                        {formatTokens(cacheWriteTokens)}
                      </span>
                    </div>
                  )}
                </div>
              )}
              {warning && (
                <div className="claudian-context-popover-warning">
                  {t('chat.composer.contextUsageApproachingLimit')}
                </div>
              )}
              {onCompact && usage.contextTokens > 0 && (
                <button
                  type="button"
                  className={`claudian-context-popover-compact${warning ? ' is-warning' : ''}`}
                  disabled={compactDisabled}
                  onClick={() => {
                    setIsOpen(false);
                    onCompact();
                  }}
                >
                  <span
                    className="claudian-context-popover-compact-icon"
                    aria-hidden="true"
                    ref={element => {
                      if (element) setIcon(element, 'minimize-2');
                    }}
                  />
                  <span>{t('chat.composer.compactContext')}</span>
                </button>
              )}
              {(files.length > 0 || hasQuotaSources) && (
                <div className="claudian-context-popover-nav">
                  {files.length > 0 && (
                    <button
                      type="button"
                      className="claudian-context-popover-nav-row claudian-context-popover-files-trigger"
                      onClick={() => setView('files')}
                    >
                      <ObsidianIcon className="claudian-context-popover-nav-icon" icon="files" />
                      <span className="claudian-context-popover-nav-label">{formatFilesSummary(files)}</span>
                      <ObsidianIcon className="claudian-quota-toggle-chevron" icon="chevron-right" />
                    </button>
                  )}
                  {hasQuotaSources && (
                    <button
                      type="button"
                      className="claudian-context-popover-nav-row claudian-quota-toggle"
                      aria-expanded={false}
                      onClick={() => setView('quota')}
                    >
                      <ObsidianIcon className="claudian-context-popover-nav-icon" icon="gauge" />
                      <span className="claudian-context-popover-nav-label">{t('chat.composer.accountQuota')}</span>
                      <ObsidianIcon className="claudian-quota-toggle-chevron" icon="chevron-right" />
                    </button>
                  )}
                </div>
              )}
            </>
          )}
          {view === 'files' && (
            <div className="claudian-context-popover-subview">
              <button
                type="button"
                className="claudian-context-popover-back"
                onClick={() => setView('summary')}
              >
                <ObsidianIcon className="claudian-context-popover-nav-icon" icon="chevron-left" />
                <span id="claudian-context-popover-title">{formatFilesSummary(files)}</span>
              </button>
              <div className="claudian-context-popover-file-list">
                {files.map(file => {
                  const name = getFileBasename(file.path);
                  const parent = parents?.get(file.path);
                  return (
                    <button
                      key={file.path}
                      type="button"
                      className="claudian-context-popover-file"
                      aria-label={file.path}
                      data-tooltip-position="top"
                      onClick={() => {
                        onOpenFile?.(file.path);
                        setIsOpen(false);
                      }}
                    >
                      <span
                        className="claudian-context-popover-file-icon"
                        aria-hidden="true"
                        ref={element => {
                          if (element) setIcon(element, file.kind === 'edited' ? 'file-diff' : 'file-text');
                        }}
                      />
                      <span className="claudian-context-popover-file-name">
                        {name}
                      </span>
                      {parent && (
                        <span className="claudian-context-popover-file-parent">
                          {parent}
                        </span>
                      )}
                      {file.kind === 'edited' && file.hasDiffStats && (
                        <span className="claudian-context-popover-file-stats">
                          <span className="claudian-changed-files-added">{`+${file.added}`}</span>
                          <span className="claudian-changed-files-removed">{`-${file.removed}`}</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {view === 'quota' && (
            <AccountQuotaPanel
              getQuotaSources={getQuotaSources}
              defaultOpen
              hideToggle
              onBack={() => setView('summary')}
            />
          )}
        </div>
      )}
    </div>
  );
}
