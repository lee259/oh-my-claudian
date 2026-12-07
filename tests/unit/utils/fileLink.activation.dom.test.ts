/** @jest-environment jsdom */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { fireEvent, waitFor } from '@testing-library/dom';
import { type App, type Component, Notice, TFile } from 'obsidian';

import { registerFileLinkHandler } from '@/utils/fileLink';

beforeEach(() => jest.mocked(Notice).mockClear());
afterEach(() => document.body.replaceChildren());

const component = {
  registerDomEvent: (el: HTMLElement, type: string, listener: EventListener) => el.addEventListener(type, listener),
} as unknown as Component;

it('opens an indexed vault file from a rendered file URL at the referenced line', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'claudian-file-link-'));
  try {
    const path = join(vault, 'A note.md');
    writeFileSync(path, '');
    const file = new TFile();
    file.path = 'A note.md';
    const openFile = jest.fn().mockResolvedValue(undefined);
    const app = { vault: {
      adapter: { basePath: vault },
      getAbstractFileByPath: (target: string) => target === file.path ? file : null,
    }, workspace: { getLeaf: () => ({ openFile }), getLeavesOfType: () => [] } } as unknown as App;
    const container = document.body.createDiv();
    const anchor = container.createEl('a', {
      cls: 'external-link', text: 'A note',
      attr: { href: `${pathToFileURL(path).href}#L10-L12` },
    });
    registerFileLinkHandler(app, container, component);

    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    expect(anchor.firstChild!.dispatchEvent(event)).toBe(false);
    await waitFor(() => expect(openFile).toHaveBeenCalledWith(file, { eState: { line: 9 } }));
  } finally {
    rmSync(vault, { recursive: true, force: true });
  }
});

it('leaves remote, unindexed and escaping file URLs to the host', () => {
  const parent = mkdtempSync(join(tmpdir(), 'claudian-file-link-'));
  try {
    const vault = join(parent, 'vault');
    const outside = join(parent, 'vault-other');
    mkdirSync(vault);
    mkdirSync(outside);
    const external = join(outside, 'note.md');
    const unindexed = join(vault, 'unindexed.md');
    const escaped = join(vault, 'escaped.md');
    writeFileSync(external, '');
    writeFileSync(unindexed, '');
    symlinkSync(external, escaped, 'file');
    const escapedFile = new TFile();
    escapedFile.path = 'escaped.md';
    const lookup = jest.fn((target: string) => target === escapedFile.path ? escapedFile : null);
    const getLeaf = jest.fn();
    const app = { vault: { adapter: { basePath: vault }, getAbstractFileByPath: lookup },
      workspace: { getLeaf } } as unknown as App;
    const container = document.body.createDiv();
    registerFileLinkHandler(app, container, component);
    const urls = ['file://elsewhere/note.md', ...[external, unindexed, escaped].map(p => pathToFileURL(p).href)];
    for (const href of urls) {
      const anchor = container.createEl('a', { cls: 'external-link', attr: { href } });
      const event = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
      expect(anchor.dispatchEvent(event)).toBe(true);
    }
    expect(lookup.mock.calls).toEqual([['unindexed.md']]);
    expect(getLeaf).not.toHaveBeenCalled();
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it.each(['file', 'folder'] as const)('reports a failed %s activation once and allows retry without leaking error details', async kind => {
  const activate = jest.fn().mockRejectedValueOnce(new Error('PRIVATE_PATH_AND_TOKEN'))
    .mockResolvedValue(undefined);
  const folder = { path: 'Projects' };
  const app = { vault: { getAbstractFileByPath: () => folder }, workspace: {
    openLinkText: activate, getLeavesOfType: () => [{ view: { revealInFolder: activate } }],
  } } as unknown as App;
  const container = document.body.createDiv();
  const anchor = container.createEl('a', { cls: 'claudian-file-link', text: 'Target',
    attr: { href: kind === 'file' ? 'Note#Heading' : 'Projects',
      ...(kind === 'folder' ? { 'data-claudian-folder-link': 'true' } : {}) } });
  registerFileLinkHandler(app, container, component);
  expect(fireEvent.click(anchor)).toBe(false);
  await waitFor(() => expect(Notice).toHaveBeenCalledTimes(1));
  const message = jest.mocked(Notice).mock.calls[0][0];
  expect(message).toBe(kind === 'file' ? 'Could not open file.' : 'Could not reveal file or folder.');
  expect(message).not.toContain('PRIVATE');
  fireEvent.click(anchor);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(activate).toHaveBeenCalledTimes(2);
  expect(Notice).toHaveBeenCalledTimes(1);
  expect(activate).toHaveBeenLastCalledWith(...(kind === 'file' ? ['Note#Heading', '', 'tab'] : [folder]));
});
