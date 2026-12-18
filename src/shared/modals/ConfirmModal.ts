import { type App, Modal, Setting } from 'obsidian';

import { t } from '../../i18n/i18n';

// setDestructive was added in 1.13.0; older supported hosts still use setWarning.
function styleDestructiveButton(button: { setDestructive?: () => unknown; setWarning: () => unknown }): void {
  if (button.setDestructive) button.setDestructive();
  else button.setWarning();
}

export type ConfirmVariant = 'primary' | 'destructive';

export function confirmDelete(app: App, message: string): Promise<boolean> {
  return new Promise(resolve => {
    new ConfirmModal(app, message, resolve, undefined, 'destructive').open();
  });
}

export function confirm(
  app: App,
  message: string,
  confirmText: string,
  variant: ConfirmVariant = 'primary',
): Promise<boolean> {
  return new Promise(resolve => {
    new ConfirmModal(app, message, resolve, confirmText, variant).open();
  });
}

class ConfirmModal extends Modal {
  private message: string;
  private resolve: (confirmed: boolean) => void;
  private resolved = false;
  private confirmText: string;
  private variant: ConfirmVariant;

  constructor(
    app: App,
    message: string,
    resolve: (confirmed: boolean) => void,
    confirmText?: string,
    variant: ConfirmVariant = 'destructive',
  ) {
    super(app);
    this.message = message;
    this.resolve = resolve;
    this.confirmText = confirmText ?? t('common.delete');
    this.variant = variant;
  }

  onOpen() {
    this.setTitle(t('common.confirm'));
    this.modalEl.addClass('claudian-confirm-modal');

    this.contentEl.createEl('p', { text: this.message });

    new Setting(this.contentEl)
      .addButton(btn =>
        btn
          .setButtonText(t('common.cancel'))
          .onClick(() => this.close())
      )
      .addButton(btn => {
        if (this.variant === 'destructive') styleDestructiveButton(btn);
        else btn.setCta?.();
        btn
          .setButtonText(this.confirmText)
          .onClick(() => {
            this.resolved = true;
            this.resolve(true);
            this.close();
          });
      });
  }

  onClose() {
    if (!this.resolved) {
      this.resolve(false);
    }
    this.contentEl.empty();
  }
}
