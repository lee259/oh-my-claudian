/** @jest-environment jsdom */

import '@/providers';

import { DEFAULT_CLAUDIAN_SETTINGS } from '@/app/settings/defaultSettings';
import { ClaudianSettingTab } from '@/features/settings/ClaudianSettings';
import { parseNavMappings } from '@/features/settings/keyboardNavigation';

HTMLElement.prototype.empty = function empty(): void {
  this.replaceChildren();
};
HTMLElement.prototype.setText = function setText(text: string): void {
  this.textContent = text;
};

it('provides a valid navigation example that can be pasted and saved', async () => {
  const settings = { ...DEFAULT_CLAUDIAN_SETTINGS };
  settings.keyboardNavigation = { scrollUpKey: 'u', scrollDownKey: 'd', focusInputKey: 'f' };
  const plugin = {
    settings,
    getActiveEnvironmentVariables: () => '',
    mutateSettings: jest.fn(async (mutate: (value: typeof settings) => void) => { mutate(settings); }),
    getAllViews: () => [],
    storage: { getAdapter: () => ({}) },
    providerHost: { settings, getEnvironmentVariablesForScope: () => '', applyEnvironmentVariables: jest.fn() },
  };
  const tab = new ClaudianSettingTab({} as any, plugin as any);
  tab.containerEl = document.createElement('div');
  tab.display();
  const skillsTab = tab.containerEl.querySelector<HTMLButtonElement>('#claudian-settings-tab-skills');
  const skillsPanel = tab.containerEl.querySelector<HTMLElement>('[aria-labelledby="claudian-settings-tab-skills"]');
  expect(skillsPanel?.hidden).toBe(true);
  skillsTab?.click();
  expect(skillsPanel?.hidden).toBe(false);
  expect(skillsPanel?.textContent).toContain('Manage shared skills in .agents/skills/');
  expect(skillsPanel?.querySelectorAll('.claudian-agent-skills-view')).toHaveLength(1);
  expect(skillsPanel?.firstElementChild?.querySelector('summary')?.textContent).toContain('Official Obsidian skills');
  expect(skillsPanel?.querySelectorAll('.claudian-agent-skills-manager')).toHaveLength(1);
  expect(skillsPanel?.querySelector('.claudian-official-skills select')).toBeNull();
  tab.containerEl.querySelector<HTMLButtonElement>('#claudian-settings-tab-general')?.click();
  skillsTab?.click();
  expect(skillsPanel?.querySelectorAll('.claudian-agent-skills-view')).toHaveLength(1);
  const textarea = tab.containerEl.querySelector<HTMLTextAreaElement>('.claudian-settings-nav-mappings-textarea');
  if (!textarea) throw new Error('Expected navigation mappings');

  expect(parseNavMappings(textarea.placeholder)).toEqual({
    settings: { scrollUp: 'u', scrollDown: 'd', focusInput: 'f' },
  });
  textarea.value = textarea.placeholder;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('blur'));
  await new Promise(resolve => window.setTimeout(resolve, 0));
  expect(plugin.mutateSettings).toHaveBeenCalledTimes(1);
  expect(settings.keyboardNavigation).toEqual({ scrollUpKey: 'u', scrollDownKey: 'd', focusInputKey: 'f' });
});

it('keeps the library mounted while opening either source and restores focus on Escape', async () => {
  const plugin = {
    settings: { ...DEFAULT_CLAUDIAN_SETTINGS },
    getActiveEnvironmentVariables: () => '',
    getAllViews: () => [],
    storage: { getAdapter: () => ({}) },
    providerHost: { settings: { ...DEFAULT_CLAUDIAN_SETTINGS }, getEnvironmentVariablesForScope: () => '', applyEnvironmentVariables: jest.fn() },
  };
  const tab = new ClaudianSettingTab({} as any, plugin as any);
  tab.containerEl = document.body.createDiv();
  try {
    tab.display();
    tab.containerEl.querySelector<HTMLButtonElement>('#claudian-settings-tab-skills')!.click();
    const sources = tab.containerEl.querySelectorAll<HTMLDetailsElement>('.claudian-skill-sources > div > details');
    expect(sources).toHaveLength(2);
    const library = tab.containerEl.querySelector<HTMLElement>('.claudian-agent-skills-manager')!;
    for (const source of sources) {
      const header = source.querySelector('summary')!;
      header.click();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(library.closest('[hidden]')).not.toBeNull();
      expect(library.isConnected).toBe(true);
      source.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape', cancelable: true }));
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(source.open).toBe(false);
      expect(library.closest('[hidden]')).toBeNull();
      expect(document.activeElement).toBe(header);
    }
  } finally { tab.hide(); tab.containerEl.remove(); }
});

it.each([true, false])('preserves legacy auto-scroll %s and saves a continuous follow choice', async enabled => {
  const settings = { ...DEFAULT_CLAUDIAN_SETTINGS };
  settings.enableAutoScroll = enabled;
  const plugin = {
    settings,
    getActiveEnvironmentVariables: () => '',
    mutateSettings: jest.fn(async (mutate: (value: typeof settings) => void) => { mutate(settings); }),
    getAllViews: () => [],
    storage: { getAdapter: () => ({}) },
    providerHost: { settings, getEnvironmentVariablesForScope: () => '', applyEnvironmentVariables: jest.fn() },
  };
  const tab = new ClaudianSettingTab({} as any, plugin as any);
  tab.containerEl = document.createElement('div');
  tab.display();
  try {
    const select = () => tab.containerEl.querySelector<HTMLSelectElement>('select[aria-label="Auto-scroll during streaming"]');
    expect(select()?.value).toBe(enabled ? 'prompt' : 'off');
    select()!.value = 'always';
    select()!.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    expect(settings.enableAutoScroll).toBe(true);
    tab.display();
    expect(select()?.value).toBe('always');
    select()!.value = 'off';
    select()!.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    expect(settings.enableAutoScroll).toBe(false);
  } finally { tab.hide(); }
});
