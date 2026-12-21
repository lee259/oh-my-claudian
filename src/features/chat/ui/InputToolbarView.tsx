import { t } from '../../../i18n/i18n';
import { ObsidianIcon } from '../../../shared/ui/ObsidianIcon';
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
  return (
    <>
      <div className={`claudian-context-actions${menuOpen ? ' is-open' : ''}`}>
        <button
          aria-controls={menuId}
          aria-expanded={menuOpen}
          aria-haspopup="true"
          aria-label={addContextLabel}
          className={`claudian-context-actions-trigger${menuOpen ? ' is-open' : ''}`}
          type="button"
          onClick={onMenuToggle}
        >
          <ObsidianIcon icon="plus" />
        </button>
        <div
          aria-label={addContextLabel}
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
