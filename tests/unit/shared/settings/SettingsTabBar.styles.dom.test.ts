/** @jest-environment jsdom */

import { readFileSync } from 'node:fs';

import { h, render } from 'preact';

import { SettingsTabBar } from '@/shared/settings/SettingsTabBar';

it('anchors the tab bar at the scroll edge without removing other settings pages’ padding', () => {
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = [
    '.vertical-tab-content { padding: 48px 32px 64px; }',
    ...['base', 'groups'].map(name => readFileSync(`src/style/settings/${name}.css`, 'utf8')),
  ].join('\n');
  const page = document.body.appendChild(document.createElement('div'));
  page.className = 'vertical-tab-content claudian-settings oh-my-claudian-settings';
  const bar = page.appendChild(document.createElement('div'));
  bar.className = 'claudian-settings-tabs';
  try {
    render(h(SettingsTabBar, {
      initialActiveTabId: 'general',
      tabs: [{ id: 'general', label: 'General', contentId: 'general-settings' }],
      onTabChange: () => {},
    }), bar);
    expect(getComputedStyle(page).paddingTop).toBe('0px');
    expect(getComputedStyle(page).paddingLeft).toBe('32px');
    expect(getComputedStyle(page).paddingBottom).toBe('64px');
    expect(getComputedStyle(bar).position).toBe('sticky');
    expect(getComputedStyle(bar).insetBlockStart).toBe('0');
    page.className = 'vertical-tab-content';
    expect(getComputedStyle(page).paddingTop).toBe('48px');
  } finally {
    render(null, bar);
    page.remove();
    style.remove();
  }
});
