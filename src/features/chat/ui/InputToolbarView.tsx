import { useEffect, useRef, useState } from 'preact/hooks';

import { t } from '../../../i18n/i18n';
import { ObsidianIcon } from '../../../shared/ui/ObsidianIcon';
import { AccountQuotaPanel, type QuotaPanelProps } from './AccountQuotaPanel';
import type { UsageControls } from './ContextUsageMeterView';
import type { ModelControls } from './ModelSelectorView';
import {
  type PermissionModeMenuOption,
  PermissionModeMenuView,
} from './PermissionModeMenuView';

export type InputToolbarSlot =
  | 'context-external'
  | 'model'
  | 'status'
  | 'provider-mode'
  | 'send';

export interface InputToolbarViewProps extends QuotaPanelProps {
  narrow: boolean;
  showUsageInMenu?: boolean;
  usageControls?: UsageControls | null;
  modelControls?: ModelControls | null;
  addContextLabel: string;
  menuId: string;
  menuOpen: boolean;
  modeMenuId: string;
  modeMenuLabel: string;
  modeMenuOpen: boolean;
  modeOptions: PermissionModeMenuOption[];
  selectedMode: string;
  modeMenuVisible: boolean;
  onAddContext: () => void;
  onAddPdf?: () => void;
  onMenuToggle: () => void;
  onModeMenuOpenChange: (open: boolean) => void;
  onPermissionModeChange: (mode: string) => void;
  onSlot: (slot: InputToolbarSlot, element: HTMLElement | null) => void;
}

function Slot({
  name,
  onSlot,
}: {
  name: InputToolbarSlot;
  onSlot: InputToolbarViewProps['onSlot'];
}) {
  return <div className="claudian-input-toolbar-slot" data-toolbar-slot={name} ref={(element) => onSlot(name, element)} />;
}

export function InputToolbarView({
  getQuotaSources,
  narrow,
  showUsageInMenu = narrow,
  usageControls,
  modelControls,
  addContextLabel,
  menuId,
  menuOpen,
  modeMenuId,
  modeMenuLabel,
  modeMenuOpen,
  modeOptions,
  selectedMode,
  modeMenuVisible,
  onAddContext,
  onAddPdf,
  onMenuToggle,
  onModeMenuOpenChange,
  onPermissionModeChange,
  onSlot,
}: InputToolbarViewProps) {
  const actionsRef = useRef<HTMLButtonElement>(null);
  const [quotaViewOpen, setQuotaViewOpen] = useState(false);
  useEffect(() => {
    if (!menuOpen && quotaViewOpen) setQuotaViewOpen(false);
  }, [menuOpen, quotaViewOpen]);
  const quotaSources = menuOpen ? getQuotaSources?.() : undefined;
  const hasQuotaSources = Boolean(quotaSources?.length);
  const showQuotaView = menuOpen && quotaViewOpen && hasQuotaSources;
  const showUsageRow = Boolean(showUsageInMenu && usageControls);
  const showSettingsRow = Boolean(narrow && modelControls);
  const clampedUsage = Math.min(100, Math.max(0, usageControls?.percentage ?? 0));
  return (
    <>
      <div data-overflow={narrow} className={`claudian-context-actions${menuOpen ? ' is-open' : ''}`}>
        <button
          ref={actionsRef}
          id={`${menuId}-trigger`}
          aria-controls={menuId}
          aria-expanded={menuOpen}
          aria-haspopup="true"
          aria-label={addContextLabel}
          data-tooltip-position="top"
          className={`claudian-context-actions-trigger${menuOpen ? ' is-open' : ''}`}
          type="button"
          onClick={onMenuToggle}
        >
          <ObsidianIcon icon="plus" />
        </button>
        <div
          aria-labelledby={`${menuId}-trigger`}
          className="claudian-context-actions-menu"
          data-view={showQuotaView ? 'quota' : 'actions'}
          hidden={!menuOpen}
          id={menuId}
          role="group"
          tabIndex={-1}
        >
          {showUsageRow && usageControls && (
            <button
              type="button"
              className={`claudian-context-action-button claudian-context-action-usage${usageControls.warning ? ' is-warning' : ''}`}
              aria-haspopup="dialog"
              hidden={showQuotaView}
              onClick={() => {
                onMenuToggle();
                if (actionsRef.current) usageControls.open(actionsRef.current);
              }}
            >
              <ObsidianIcon className="claudian-context-action-icon" icon="gauge" />
              <span className="claudian-context-action-usage-body">
                {usageControls.percentage === null ? usageControls.details : (
                  <>
                    <span className="claudian-context-action-usage-row">
                      <span>{t('chat.composer.contextUsage')}</span>
                      <span className="claudian-context-action-usage-meta">
                        {usageControls.percentage}%{usageControls.details ? ` · ${usageControls.details}` : ''}
                      </span>
                    </span>
                    <span className="claudian-context-action-usage-track" aria-hidden="true">
                      <span className="claudian-context-action-usage-fill" style={{ width: `${clampedUsage}%` }} />
                    </span>
                  </>
                )}
              </span>
            </button>
          )}
          {showSettingsRow && modelControls && (
            <button
              type="button"
              className="claudian-context-action-button claudian-context-action-settings"
              aria-haspopup="dialog"
              hidden={showQuotaView}
              onClick={() => {
                onMenuToggle();
                modelControls.open();
              }}
            >
              <ObsidianIcon className="claudian-context-action-icon" icon="sliders-horizontal" />
              <span>{modelControls.label}</span>
            </button>
          )}
          {(showUsageRow || showSettingsRow) && (
            <div className="claudian-context-action-divider" role="separator" hidden={showQuotaView} />
          )}
          <button
            className="claudian-context-action-button claudian-context-action-add-context"
            type="button"
            hidden={showQuotaView}
            onClick={onAddContext}
          >
            <ObsidianIcon className="claudian-context-action-icon" icon="file-plus" />
            <span>{addContextLabel}</span>
          </button>
          {onAddPdf && (
            <button
              className="claudian-context-action-button"
              type="button"
              hidden={showQuotaView}
              onClick={onAddPdf}
            >
              <ObsidianIcon className="claudian-context-action-icon" icon="file-text" />
              <span>{t('chat.composer.pdfInput')}</span>
            </button>
          )}
          <div
            className="claudian-context-action-section claudian-context-action-section--external"
            hidden={showQuotaView}
          >
            <Slot name="context-external" onSlot={onSlot} />
          </div>
          {hasQuotaSources && !showQuotaView && (
            <>
              <div className="claudian-context-action-divider" role="separator" />
              <button
                type="button"
                className="claudian-context-action-button claudian-quota-toggle"
                aria-expanded={false}
                onClick={() => setQuotaViewOpen(true)}
              >
                <ObsidianIcon className="claudian-context-action-icon" icon="gauge" />
                <span className="claudian-quota-toggle-label">{t('chat.composer.accountQuota')}</span>
                <ObsidianIcon className="claudian-quota-toggle-chevron" icon="chevron-right" />
              </button>
            </>
          )}
          {showQuotaView && (
            <AccountQuotaPanel
              getQuotaSources={getQuotaSources}
              defaultOpen
              hideToggle
              onBack={() => setQuotaViewOpen(false)}
            />
          )}
        </div>
      </div>
      <div className="claudian-input-toolbar-group claudian-input-toolbar-config-group">
        <Slot name="model" onSlot={onSlot} />
      </div>
      <div className="claudian-input-toolbar-group claudian-input-toolbar-status-group">
        <Slot name="status" onSlot={onSlot} />
      </div>
      <div className="claudian-input-toolbar-group claudian-input-toolbar-execution-group">
        <Slot name="provider-mode" onSlot={onSlot} />
        <PermissionModeMenuView
          id={modeMenuId}
          label={modeMenuLabel}
          options={modeOptions}
          selectedValue={selectedMode}
          open={modeMenuOpen}
          visible={modeMenuVisible}
          onOpenChange={onModeMenuOpenChange}
          onSelect={onPermissionModeChange}
        />
      </div>
      <Slot name="send" onSlot={onSlot} />
    </>
  );
}
