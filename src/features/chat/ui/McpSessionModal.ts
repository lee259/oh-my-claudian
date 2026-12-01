import { type App, Modal, Setting } from 'obsidian';

import type { McpServerManager } from '@/core/mcp/McpServerManager';
import { t } from '@/i18n/i18n';

export class McpSessionModal extends Modal {
  private openGeneration = 0;

  constructor(
    app: App,
    private readonly manager: McpServerManager,
    private readonly isCurrent: () => boolean,
    private readonly isSelected: (name: string) => boolean,
    private readonly setSelected: (name: string, selected: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    const generation = ++this.openGeneration;
    this.setTitle(t('chat.slashMenu.openMcp'));
    this.modalEl.addClass('claudian-mcp-session-modal');
    this.contentEl.createDiv({ text: t('common.loading'), attr: { role: 'status' } });
    void this.manager.ensureLoaded().then(() => {
      if (generation !== this.openGeneration || !this.isCurrent()) return;
      this.contentEl.empty();
      const servers = this.manager.getServers();
      if (!servers.length) this.contentEl.createDiv({ text: t('chat.slashMenu.mcpEmpty') });
      for (const server of servers) {
        const setting = new Setting(this.contentEl).setName(server.name);
        if (!server.enabled) setting.setDesc(t('chat.slashMenu.mcpDisabled'));
        else if (!server.contextSaving) setting.setDesc(t('chat.slashMenu.mcpAlwaysOn'));
        else {
          setting.addToggle(toggle => toggle.setValue(this.isSelected(server.name)).onChange(selected => {
            if (this.isCurrent()) this.setSelected(server.name, selected);
          }));
        }
      }
    }).catch(() => {
      if (generation !== this.openGeneration) return;
      this.contentEl.empty();
      this.contentEl.createDiv({ text: t('chat.slashMenu.mcpUnavailable'), attr: { role: 'status' } });
    });
  }

  onClose(): void {
    this.openGeneration++;
    this.contentEl.empty();
  }
}
