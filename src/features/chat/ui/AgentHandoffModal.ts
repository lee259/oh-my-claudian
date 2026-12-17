import { type App, Modal, Notice } from 'obsidian';

import type { ProviderId, ProviderUIOption } from '@/core/providers/types';
import { t } from '@/i18n/i18n';

/** The user's edited preview is the only text passed to the receiving composer. */
export class AgentHandoffModal extends Modal {
  constructor(
    app: App,
    private readonly source: string,
    private readonly models: readonly ProviderUIOption[],
    private readonly draft: string,
    private readonly openDraft: (provider: ProviderId, model: string, text: string) => Promise<void>,
  ) {
    super(app);
  }

  onOpen(): void {
    this.setTitle(t('chat.handoff.action'));
    this.modalEl.addClass('claudian-agent-handoff');
    const layout = this.contentEl.createDiv({ cls: 'claudian-handoff-form' });
    const targets = layout.createDiv({ cls: 'claudian-handoff-targets' });
    const selector = (title: string) => {
      const label = targets.createEl('label');
      label.createSpan({ text: title });
      return label.createEl('select', { cls: 'dropdown' });
    };
    const agent = selector(t('chat.handoff.target'));
    const model = selector(t('chat.handoff.model'));
    const groups = new Map<ProviderId, string>();
    for (const option of this.models) {
      if (option.providerId) groups.set(option.providerId, option.group ?? option.providerId);
    }
    for (const [value, text] of groups) agent.createEl('option', { text, attr: { value } });
    const updateModels = () => {
      model.empty();
      for (const option of this.models) {
        if (option.providerId === agent.value) {
          model.createEl('option', { text: option.label, attr: { value: option.value } });
        }
      }
    };
    updateModels();

    const label = layout.createEl('label');
    label.createSpan({ text: t('chat.handoff.context', { source: this.source }) });
    const preview = label.createEl('textarea', { attr: { spellcheck: 'false' } });
    preview.value = this.draft;
    layout.createEl('p', { text: t('chat.handoff.hint') });
    const actions = layout.createDiv({ cls: 'claudian-handoff-actions' });
    const cancel = actions.createEl('button', { text: t('common.cancel'), attr: { type: 'button' } });
    const confirm = actions.createEl('button', {
      text: t('chat.handoff.openDraft'), cls: 'mod-cta', attr: { type: 'button' },
    });
    const sync = () => { confirm.disabled = !model.value || !preview.value.trim(); };
    const setPending = (value: boolean) => {
      for (const control of [confirm, cancel, agent, model, preview]) control.disabled = value;
    };
    agent.addEventListener('change', () => { updateModels(); sync(); });
    preview.addEventListener('input', sync);
    cancel.addEventListener('click', () => this.close());
    confirm.addEventListener('click', () => {
      if (confirm.disabled) return;
      const option = this.models.find(item => item.providerId === agent.value && item.value === model.value);
      if (!option?.providerId) return;
      setPending(true);
      void this.openDraft(option.providerId, option.value, preview.value).then(() => this.close()).catch(() => {
        new Notice(t('chat.handoff.openFailed'));
        setPending(false);
      });
    });
    sync();
    agent.focus();
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
