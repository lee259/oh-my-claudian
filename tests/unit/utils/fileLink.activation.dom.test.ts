/** @jest-environment jsdom */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { fireEvent, waitFor } from '@testing-library/dom';
import { type App, type Component, Keymap, Notice, TFile } from 'obsidian';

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

it('reuses only a matching editor for plain file URLs and respects explicit pane requests', async () => {
  const vault = mkdtempSync(join(tmpdir(), 'claudian-reuse-link-'));
  const intent = jest.spyOn(Keymap, 'isModEvent').mockReturnValue(false);
  try {
    const file = new TFile();
    file.path = 'Notes/Plan.md';
    mkdirSync(join(vault, 'Notes'));
    const path = join(vault, file.path);
    writeFileSync(path, '');
    const leftSplit = {};
    const leaf = (target: string, root = {}) => ({
      getRoot: () => root, getViewState: () => ({ state: { file: target } }), setEphemeralState: jest.fn(),
    });
    const editor = leaf(file.path);
    const duplicate = leaf(file.path);
    const sidebar = leaf(file.path, leftSplit);
    const other = leaf('Archive/Plan.md');
    const leaves = [sidebar, other, duplicate, editor];
    const revealLeaf = jest.fn().mockResolvedValue(undefined);
    const openFile = jest.fn().mockResolvedValue(undefined);
    const getLeaf = jest.fn(() => ({ openFile }));
    const app = {
      vault: { adapter: { basePath: vault }, getAbstractFileByPath: () => file },
      workspace: {
        leftSplit, rightSplit: {}, getLeaf, revealLeaf,
        getMostRecentLeaf: () => editor,
        getLeavesOfType: (type: string) => type === 'markdown' ? leaves : [],
      },
    } as unknown as App;
    const container = document.body.createDiv();
    const anchor = container.createEl('a', { attr: { href: pathToFileURL(path).href + '#L8-L11' } });
    registerFileLinkHandler(app, container, component);
    fireEvent.click(anchor);
    await Promise.resolve();
    expect(getLeaf).not.toHaveBeenCalled();
    expect(revealLeaf.mock.calls[0][0]).toBe(editor);
    expect(editor.setEphemeralState).toHaveBeenCalledWith({ focus: true, line: 7 });

    anchor.href = pathToFileURL(path).href;
    fireEvent.click(anchor);
    await Promise.resolve();
    expect(editor.setEphemeralState).toHaveBeenLastCalledWith({ focus: true });
    fireEvent(anchor, new MouseEvent('auxclick', { bubbles: true, button: 1, cancelable: true }));
    expect(getLeaf).toHaveBeenLastCalledWith('tab');
    intent.mockReturnValue('split');
    fireEvent.click(anchor);
    expect(getLeaf).toHaveBeenLastCalledWith('split');
    expect(openFile).toHaveBeenCalledTimes(2);
    intent.mockReturnValue(false);
    leaves.splice(2);
    fireEvent.click(anchor);
    expect(getLeaf).toHaveBeenLastCalledWith('tab');
    expect(revealLeaf).toHaveBeenCalledTimes(2);
  } finally {
    intent.mockRestore();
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

it.each([
  ['Plan', undefined],
  ['Plan#Milestone', '#Milestone'],
  ['Plan#^example', '#^example'],
  ['#Milestone', '#Milestone'],
] as const)('reuses the source-resolved Markdown editor for %s', async (target, subpath) => {
  const file = new TFile();
  file.path = 'Notes/Plan.md';
  const editor = {
    getRoot: () => ({}),
    getViewState: () => ({ state: { file: file.path } }),
    setEphemeralState: jest.fn(),
  };
  const other = { ...editor, getViewState: () => ({ state: { file: 'Archive/Plan.md' } }) };
  const getFirstLinkpathDest = jest.fn(() => file);
  const workspace = {
    getLeavesOfType: () => [other, editor],
    revealLeaf: jest.fn().mockResolvedValue(undefined),
    openLinkText: jest.fn().mockResolvedValue(undefined),
  };
  const app = {
    metadataCache: { getFirstLinkpathDest },
    vault: { getAbstractFileByPath: (name: string) => name === file.path ? file : null },
    workspace,
  } as unknown as App;
  const container = document.body.createDiv();
  const anchor = container.createEl('a', { cls: 'internal-link', attr: { 'data-href': target } });
  registerFileLinkHandler(app, container, component, file.path);
  fireEvent.click(anchor);
  await Promise.resolve();
  expect(workspace.openLinkText).not.toHaveBeenCalled();
  expect(getFirstLinkpathDest.mock.calls).toEqual(target.startsWith('#') ? [] : [['Plan', file.path]]);
  expect(workspace.revealLeaf).toHaveBeenCalledWith(editor);
  expect(editor.setEphemeralState).toHaveBeenCalledWith({ focus: true, ...(subpath ? { subpath } : {}) });
  fireEvent(anchor, new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  expect(workspace.openLinkText).toHaveBeenCalledWith(target, file.path, 'tab');
});
