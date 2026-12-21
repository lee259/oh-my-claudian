/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { ComposerContextTray } from '@/features/chat/ui/ComposerContextTray';

jest.mock('obsidian', () => ({ setIcon: jest.fn() }));

it('keeps an existing focused chip when another context slot changes', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const tray = new ComposerContextTray(host);
  const onActivate = jest.fn();
  tray.setItems('files', [{ id: 'notes/file.md', kind: 'file', label: 'file.md', onActivate }]);
  const chip = host.querySelector<HTMLElement>('.claudian-context-chip-main')!;
  chip.focus();
  tray.setItems('editor-selection', [{ id: 'selection', kind: 'selection', label: '3 lines' }]);
  expect(host.querySelector('.claudian-context-chip-main')).toBe(chip);
  expect(document.activeElement).toBe(chip);
  chip.click();
  expect(onActivate).toHaveBeenCalledTimes(1);
  tray.destroy();
  host.remove();
});

it('opens the quoted source from its preview without removing or activating the quote', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const tray = new ComposerContextTray(host);
  const onOpenSource = jest.fn();
  const onDelete = jest.fn();
  tray.setItems('message-quotes', [{
    id: 'quote', kind: 'selection', label: 'Selected reply',
    preview: {
      heading: 'Quote', content: 'Selected reply', deleteLabel: 'Delete', onDelete,
      sourceAction: { label: 'Jump to source', onOpen: onOpenSource },
    },
  }]);
  const source = host.querySelector<HTMLButtonElement>('button[aria-label="Jump to source"]');
  expect(source).not.toBeNull();
  source?.click();
  expect(onOpenSource).toHaveBeenCalledTimes(1);
  expect(onDelete).not.toHaveBeenCalled();
  expect(host.textContent).toContain('Selected reply');
  tray.destroy();
  host.remove();
});

it('distinguishes explicit context from the automatic note without consulting chip visibility', () => {
  const tray = new ComposerContextTray(document.createElement('div'));
  try {
    tray.setItems('current-note', [{ id: 'note', kind: 'note', label: 'Current' }]);
    expect(tray.hasExplicitContext()).toBe(false);
    tray.setItems('images', [{ id: 'image', kind: 'image', label: 'Attached' }]);
    expect(tray.hasExplicitContext()).toBe(true);
    tray.clearItems('images');
    expect(tray.hasExplicitContext()).toBe(false);
  } finally { tray.destroy(); }
});
