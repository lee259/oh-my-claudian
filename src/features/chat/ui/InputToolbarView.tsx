import { useRef } from 'preact/hooks';

import { t } from '../../../i18n/i18n';
import { ObsidianIcon } from '../../../shared/ui/ObsidianIcon';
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

export interface InputToolbarViewProps {
  narrow: boolean;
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
  narrow,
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
  const actionsLabel = narrow ? t('chat.followUp.more') : addContextLabel;
  return (
    <>
      <div data-overflow={narrow} className={`claudian-context-actions${menuOpen ? ' is-open' : ''}`}>
        <button
          ref={actionsRef}
          aria-controls={menuId}
          aria-expanded={menuOpen}
          aria-haspopup="true"
          aria-label={actionsLabel}
          className={`claudian-context-actions-trigger${menuOpen ? ' is-open' : ''}`}
          type="button"
          onClick={onMenuToggle}
        >
          <ObsidianIcon icon={narrow ? 'ellipsis' : 'plus'} />
        </button>
        <div
          aria-label={actionsLabel}
          className="claudian-context-actions-menu"
          hidden={!menuOpen}
          id={menuId}
          role="group"
          tabIndex={-1}
        >
          <button
            aria-label={addContextLabel}
            className="claudian-context-action-button claudian-context-action-add-context"
            type="button"
            onClick={onAddContext}
          >
            <ObsidianIcon className="claudian-context-action-icon" icon="file-plus" />
            <span>{addContextLabel}</span>
          </button>
          {onAddPdf && (
            <button className="claudian-context-action-button" type="button" onClick={onAddPdf}>
              <ObsidianIcon className="claudian-context-action-icon" icon="file-text" />
              <span>{t('chat.composer.pdfInput')}</span>
            </button>
          )}
          {narrow && modelControls && (
            <button
              type="button"
              className="claudian-context-action-button claudian-context-action-settings"
              aria-haspopup="dialog"
              onClick={() => {
                onMenuToggle();
                modelControls.open();
              }}
            >
              <ObsidianIcon className="claudian-context-action-icon" icon="sliders-horizontal" />
              <span>{modelControls.label}</span>
            </button>
          )}
          {narrow && usageControls && (
            <button
              type="button"
              className="claudian-context-action-button claudian-context-action-usage"
              aria-haspopup="dialog"
              onClick={() => {
                onMenuToggle();
                if (actionsRef.current) usageControls.open(actionsRef.current);
              }}
            >
              <ObsidianIcon className="claudian-context-action-icon" icon="gauge" />
              <span>{t('chat.composer.contextUsage')} · {usageControls.percentage}%</span>
            </button>
          )}
          <div className="claudian-context-action-section claudian-context-action-section--external">
            <Slot name="context-external" onSlot={onSlot} />
          </div>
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
