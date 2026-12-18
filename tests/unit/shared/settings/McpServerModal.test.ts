/** @jest-environment jsdom */

import type * as Controls from '@test/helpers/ObsidianSettingsDOM';
import { waitFor } from '@testing-library/dom';
import type { App } from 'obsidian';

import type { ManagedMcpServer } from '@/core/types';
import { McpServerModal } from '@/shared/settings/McpServerModal';

jest.mock('obsidian', () => {
  const controls = jest.requireActual<typeof Controls>('@test/helpers/ObsidianSettingsDOM');
  class Setting extends controls.Setting {
    addToggle(configure: (toggle: { setValue(value: boolean): void; onChange(listener: (value: boolean) => void): void }) => void) {
      const input = this.controlEl.createEl('input', { attr: { type: 'checkbox' } });
      configure({
        setValue: value => { input.checked = value; },
        onChange: listener => input.addEventListener('change', () => listener(input.checked)),
      });
      return this;
    }
  }
  return { ...controls, Setting };
});

describe('McpServerModal', () => {
  function open(onSave: (server: ManagedMcpServer) => Promise<boolean>) {
    const path = '/Users/alice/Library/Mobile Documents/iCloud~md~obsidian/Documents/My Vault/server.js';
    const existing: ManagedMcpServer = {
      name: 'docs',
      description: 'Search project docs',
      config: { command: 'node', args: [path, '--verbose'] },
      enabled: true,
      contextSaving: false,
    };
    const modal = new McpServerModal({} as App, existing, onSave);
    modal.open();
    const save = modal.contentEl.querySelector<HTMLButtonElement>('.claudian-save-btn')!;
    return { modal, save, existing, path };
  }

  afterEach(() => document.body.replaceChildren());

  it('preserves the description and quoted iCloud arguments when updating a server', async () => {
    const onSave = jest.fn().mockResolvedValue(true);
    const { modal, save, existing, path } = open(onSave);
    expect(modal.contentEl.querySelector<HTMLTextAreaElement>('.claudian-mcp-cmd-textarea')!.value)
      .toContain(`"${path}"`);
    save.click();
    await waitFor(() => expect(modal.modalEl.isConnected).toBe(false));
    expect(onSave).toHaveBeenCalledWith(existing);
  });

  it('prevents duplicate submissions and allows retry after a rejected save', async () => {
    let finish!: (success: boolean) => void;
    const onSave = jest.fn().mockReturnValueOnce(new Promise<boolean>(resolve => { finish = resolve; }))
      .mockResolvedValue(true);
    const { modal, save } = open(onSave);
    save.click();
    expect(save.disabled).toBe(true);
    modal.contentEl.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(onSave).toHaveBeenCalledTimes(1);
    finish(false);
    await waitFor(() => expect(save.disabled).toBe(false));
    expect(modal.modalEl.isConnected).toBe(true);
    save.click();
    await waitFor(() => expect(modal.modalEl.isConnected).toBe(false));
    expect(onSave).toHaveBeenCalledTimes(2);
  });
});
