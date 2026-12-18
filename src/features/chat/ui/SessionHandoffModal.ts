import { type App, Modal, Notice, Setting } from 'obsidian';

import { t } from '../../../i18n/i18n';

/** Previews the exact text that will be placed in the new session's composer. */
export class SessionHandoffModal extends Modal {
  private closed = false;

  constructor(app: App, private readonly draft: string, private readonly openDraft: () => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    this.closed = false;
    this.setTitle(t('chat.handoff.preview'));
    this.contentEl.createEl('p', { text: t('chat.handoff.description') });
    this.contentEl.createEl('pre', {
      cls: 'claudian-session-handoff-preview',
      text: this.draft,
      attr: { tabindex: '0' },
    });
    let cancelButton: { setDisabled(disabled: boolean): unknown } | null = null;
    new Setting(this.contentEl)
      .addButton(button => {
        cancelButton = button;
        button.setButtonText(t('common.cancel')).onClick(() => this.close());
      })
      .addButton(button => button.setButtonText(t('chat.handoff.openDraft')).setCta().onClick(() => {
        button.setDisabled(true);
        cancelButton?.setDisabled(true);
        void this.openDraft().then(() => {
          if (!this.closed) this.close();
        }).catch(() => {
          new Notice(t('chat.handoff.openFailed'));
          if (!this.closed) {
            button.setDisabled(false);
            cancelButton?.setDisabled(false);
          }
        });
      }));
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }
}
