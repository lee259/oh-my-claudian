import { type App, Modal, Notice, Setting } from 'obsidian';

import { t } from '../../../i18n/i18n';

/** Previews the exact text that will be placed in the new session's composer. */
export class SessionHandoffModal extends Modal {
  constructor(app: App, private readonly draft: string, private readonly openDraft: () => Promise<void>) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(t('chat.handoff.preview'));
    this.contentEl.createEl('p', { text: t('chat.handoff.description') });
    this.contentEl.createEl('pre', {
      cls: 'claudian-session-handoff-preview',
      text: this.draft,
      attr: { tabindex: '0' },
    });
    new Setting(this.contentEl)
      .addButton(button => button.setButtonText(t('common.cancel')).onClick(() => this.close()))
      .addButton(button => button.setButtonText(t('chat.handoff.openDraft')).setCta().onClick(() => {
        button.setDisabled(true);
        this.close();
        void this.openDraft().catch(() => { new Notice(t('chat.handoff.openFailed')); });
      }));
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
