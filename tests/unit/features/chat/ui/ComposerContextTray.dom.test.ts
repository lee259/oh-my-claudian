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
  expect(host.querySelector('[data-context-slot=files] .claudian-context-chip-main')).toBe(chip);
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

it('keeps the active note below the editor and out of the explicit context count', () => {
  const host = document.createElement('div');
  const noteHost = document.createElement('div');
  const tray = new ComposerContextTray(host, { noteHost });
  const onActivate = jest.fn();
  const onRemove = jest.fn();
  try {
    tray.setItems('current-note', [{ id: 'notes/Draft.md', kind: 'note', label: 'Draft.md', onActivate, onRemove }]);
    expect(host.children).toHaveLength(0);
    expect(noteHost.textContent).toContain('Draft');
    expect(noteHost.textContent).not.toContain('.md');
    const open = noteHost.querySelector<HTMLButtonElement>('button')!;
    open.click();
    tray.setItems('files', [{ id: 'a', kind: 'file', label: 'Attached.md' }]);
    expect(noteHost.querySelector('button')).toBe(open);
    expect(host.querySelectorAll('.claudian-context-chip')).toHaveLength(1);
    noteHost.querySelectorAll('button')[1].click();
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onRemove).toHaveBeenCalledTimes(1);
    tray.clearItems('current-note');
    expect(noteHost.children).toHaveLength(0);
    expect(host.textContent).toContain('Attached.md');
  } finally { tray.destroy(); }
});

it('reserves a row for thumbnails and keeps the line range separate from the truncatable name', () => {
  const host = document.createElement('div');
  const tray = new ComposerContextTray(host);
  try {
    tray.setItems('editor-selection', [{
      id: 's', kind: 'selection', label: 'Long note', detail: '5–8',
      preview: { heading: 'Folder/Long note.md', content: 'Selected', deleteLabel: 'Delete', onDelete: jest.fn() },
    }]);
    tray.setItems('images', [1, 2, 3].map(id => ({
      id: String(id), kind: 'image', label: 'Image ' + id,
      preview: { imageSrc: 'data:image/png;base64,AA==', heading: 'Photo', content: 'Photo', deleteLabel: 'Delete', onDelete: jest.fn() },
    })));
    const chips = host.querySelectorAll<HTMLElement>('.claudian-context-chip');
    [0, 30, 30, 84].forEach((value, i) => Object.defineProperty(chips[i], 'offsetTop', { value }));
    tray.refreshLayout();
    expect(host.querySelector('.claudian-context-chip-detail')?.textContent).toBe('5–8');
    expect(host.querySelector('.claudian-context-chip-preview-detail')?.textContent).toBe('5–8');
    expect(chips[0].parentElement).not.toBe(chips[1].parentElement);
    expect(chips[1].querySelector('.claudian-context-chip-label')).toBeNull();
    expect(host.querySelectorAll('.claudian-context-chip--overflow-hidden')).toHaveLength(1);
    expect(host.querySelector('.claudian-context-more')?.textContent).toBe('+1 more');
  } finally { tray.destroy(); }
});
