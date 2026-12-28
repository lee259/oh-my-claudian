/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import * as path from 'node:path';

import { createMockEl } from '@test/helpers/MockElement';
import { TFile, TFolder } from 'obsidian';

import { TurnSubmissionBuilder } from '@/features/chat/controllers/TurnSubmissionBuilder';
import type { FileContextCallbacks } from '@/features/chat/ui/FileContext';
import { FileContextManager } from '@/features/chat/ui/FileContext';
import { VaultFolderCache } from '@/shared/mention/VaultMentionCache';
import type { ExternalContextFile } from '@/utils/externalContextScanner';

jest.mock('obsidian', () => {
  const actual = jest.requireActual('obsidian');
  return {
    ...actual,
    setIcon: jest.fn(),
    Notice: jest.fn(),
  };
});

function createMockTFile(filePath: string): TFile {
  const file = new (TFile as any)(filePath) as TFile;
  (file as any).stat = { mtime: Date.now(), ctime: Date.now(), size: 0 };
  return file;
}

let mockVaultPath = '/vault';
jest.mock('@/utils/path', () => {
  const actual = jest.requireActual('@/utils/path');
  return {
    ...actual,
    getVaultPath: jest.fn(() => mockVaultPath),
    isPathWithinVault: jest.fn((candidatePath: string, vaultPath: string) => {
      if (!candidatePath) return false;
      if (!candidatePath.startsWith('/')) return true;
      return candidatePath.startsWith(vaultPath);
    }),
  };
});

const mockScanPaths = jest.fn<ExternalContextFile[], [string[]]>(() => []);
jest.mock('@/utils/externalContextScanner', () => ({
  externalContextScanner: {
    scanPaths: (paths: string[]) => mockScanPaths(paths),
  },
}));


function findByClass(root: HTMLElement, className: string): HTMLElement | undefined {
  return root.querySelector<HTMLElement>(`.${className}`) ?? undefined;
}

function findAllByClass(root: HTMLElement, className: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(`.${className}`));
}

function createMockApp(options: {
  files?: string[];
  folders?: string[];
  activeFilePath?: string | null;
  fileCacheByPath?: Map<string, any>;
} = {}) {
  const { files = [], folders = [], activeFilePath = null, fileCacheByPath = new Map() } = options;
  const fileMap = new Map<string, TFile | TFolder>();
  files.forEach((filePath) => {
    fileMap.set(filePath, createMockTFile(filePath));
  });
  folders.forEach((folderPath) => {
    const folder = new TFolder();
    (folder as any).path = folderPath;
    fileMap.set(folderPath, folder);
  });

  const revealInFolder = jest.fn();

  return {
    revealInFolder,
    vault: {
      on: jest.fn(() => ({ id: 'event-ref' })),
      offref: jest.fn(),
      getAbstractFileByPath: jest.fn((filePath: string) => fileMap.get(filePath) || null),
      getAllLoadedFiles: jest.fn(() => Array.from(fileMap.values())),
      getFiles: jest.fn(() => Array.from(fileMap.values())),
    },
    workspace: {
      getActiveFile: jest.fn(() => {
        if (!activeFilePath) return null;
        return fileMap.get(activeFilePath) || createMockTFile(activeFilePath);
      }),
      getLeaf: jest.fn(() => ({
        openFile: jest.fn().mockResolvedValue(undefined),
      })),
      getLeavesOfType: jest.fn(() => [{ view: { revealInFolder } }]),
    },
    metadataCache: {
      getFileCache: jest.fn((file: TFile) => fileCacheByPath.get(file.path) || null),
    },
  } as any;
}

function createMockCallbacks(options: {
  externalContexts?: string[];
  excludedTags?: string[];
  onCurrentNoteChanged?: (notePath: string | null) => void;
} = {}): FileContextCallbacks {
  const { externalContexts = [], excludedTags = [], onCurrentNoteChanged } = options;
  return {
    getExcludedTags: jest.fn(() => excludedTags),
    getExternalContexts: jest.fn(() => externalContexts),
    onCurrentNoteChanged,
  };
}

describe('FileContextManager', () => {
  let containerEl: HTMLElement;
  let inputEl: HTMLTextAreaElement;

  function submit(manager: FileContextManager, selected?: string) {
    const builder = new TurnSubmissionBuilder({
      getFileContextManager: () => manager,
      getExternalContextSelector: () => null,
      getMcpServerSelector: () => null,
      selectionController: { getContext: () => null },
      canvasSelectionController: { getContext: () => null },
    } as never);
    return builder.buildRequest({
      content: 'Summarize this note',
      editorContextOverride: selected ? { mode: 'selection', notePath: selected, selectedText: 'explicit' } : null,
    }).turnRequest;
  }

  it('refreshes an inactive conversation on focus and again at send, keeping manual files', () => {
    const app = createMockApp({ files: ['ref.md'], activeFilePath: 'second.md' });
    const input = containerEl.createEl('textarea');
    const manager = new FileContextManager(app, containerEl.createDiv(), input, createMockCallbacks());
    manager.resetForLoadedConversation(true);
    manager.setCurrentNote('first.md');
    manager.restoreAttachedVaultFiles(['ref.md']);
    input.dispatchEvent(new Event('focusin'));
    expect(manager.getCurrentNotePath()).toBe('second.md');
    app.workspace.getActiveFile.mockReturnValue(createMockTFile('third.md'));
    expect(submit(manager)).toMatchObject({ currentNotePath: 'third.md', contextFiles: ['ref.md', 'third.md'] });
    manager.markCurrentNoteSent();
    expect(submit(manager).currentNotePath).toBeUndefined();
    manager.destroy();
  });

  it('ignores a file opened in another Obsidian window', () => {
    const app = createMockApp({ activeFilePath: 'foreign.md' });
    const other = document.implementation.createHTMLDocument();
    app.workspace.getMostRecentLeaf = () => ({ view: { containerEl: other.body } });
    const manager = new FileContextManager(app, containerEl.createDiv(), containerEl.createEl('textarea'), createMockCallbacks());
    manager.setCurrentNote('local.md');
    manager.handleFileOpen(createMockTFile('foreign.md'));
    expect(submit(manager).currentNotePath).toBe('local.md');
    manager.destroy();
  });

  it('replays vault moves and deletes on the suspended draft when editing finishes', () => {
    const app = createMockApp({ files: ['ref.md', 'removed.md'] });
    const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
    manager.restoreAttachedVaultFiles(['ref.md', 'removed.md']);
    const restore = manager.beginPromptEdit(['other.md']);
    const handler = (name: string) => (app.vault.on as jest.Mock).mock.calls.find(call => call[0] === name)![1];
    handler('rename')(createMockTFile('moved.md'), 'ref.md');
    handler('delete')(createMockTFile('removed.md'));
    restore();
    expect(manager.getManualFiles()).toEqual(['moved.md']);
    manager.destroy();
  });

  it('isolates prompt attachments from focus changes and restores the draft', () => {
    const app = createMockApp({ files: ['ref.md', 'old.md'], activeFilePath: 'second.md' });
    const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
    manager.restoreAttachedVaultFiles(['ref.md']);
    const restore = manager.beginPromptEdit(['old.md']);
    manager.handleFileOpen(createMockTFile('second.md'));
    expect([...manager.getAttachedFiles()]).toEqual(['old.md']);
    restore();
    expect(manager.getManualFiles()).toEqual(['ref.md']);
    manager.destroy();
  });

  it('keeps manual references and skips unrelated focused files for explicit selections', () => {
    const app = createMockApp({ files: ['ref.md'], activeFilePath: 'second.md' });
    const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
    manager.autoAttachActiveFile();
    manager.restoreAttachedVaultFiles(['ref.md']);
    const request = submit(manager, 'first.md');
    expect(request.editorSelection?.notePath).toBe('first.md');
    expect(request.currentNotePath).toBeUndefined();
    expect(request.contextFiles).toEqual(['ref.md']);
    expect(submit(manager).currentNotePath).toBe('second.md');
    manager.destroy();
  });

  it('honors removal, exclusions, handoff drafts and disabled auto-attach during submission', () => {
    const app = createMockApp({ activeFilePath: 'active.md', fileCacheByPath: new Map([['active.md', {}], ['next.md', {}]]) });
    let enabled = true;
    const manager = new FileContextManager(app, containerEl, inputEl, {
      ...createMockCallbacks({ excludedTags: ['private'] }), getAutoAttachFocusedNote: () => enabled,
    });
    manager.autoAttachActiveFile();
    containerEl.querySelector<HTMLButtonElement>('.claudian-context-chip-remove')!.click();
    manager.handleActiveFileMetadataChanged(null);
    expect(submit(manager).currentNotePath).toBeUndefined();
    app.workspace.getActiveFile.mockReturnValue(createMockTFile('next.md'));
    expect(submit(manager).currentNotePath).toBe('next.md');
    app.workspace.getActiveFile.mockReturnValue(createMockTFile('uncached.md'));
    expect(submit(manager).contextFiles).toBeUndefined();
    manager.prepareHandoffDraft();
    app.workspace.getActiveFile.mockReturnValue(createMockTFile('active.md'));
    expect(submit(manager).currentNotePath).toBeUndefined();
    manager.resetForNewConversation();
    enabled = false;
    expect(submit(manager).currentNotePath).toBeUndefined();
    manager.destroy();
  });

  it('keeps unrelated focused notes out of a handoff until the next explicit file open', () => {
    const app = createMockApp({ files: ['active.md', 'other.md'], activeFilePath: 'active.md' });
    const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
    manager.autoAttachActiveFile();
    manager.prepareHandoffDraft();
    inputEl.value = 'Reviewed handoff';
    manager.handleActiveFileMetadataChanged(null);
    expect(manager.getCurrentNotePath()).toBeNull();
    // A blank tab runs welcome initialization again when reactivated.
    manager.resetForNewConversation();
    manager.autoAttachActiveFile();
    expect(manager.getCurrentNotePath()).toBeNull();
    expect([...manager.getAttachedFiles()]).toEqual([]);
    manager.handleFileOpen(createMockTFile('other.md'));
    expect(manager.getCurrentNotePath()).toBe('other.md');
    manager.destroy();
  });

  it('does not automatically attach or replace notes when disabled, while keeping manual files', () => {
    const app = createMockApp({ files: ['active.md', 'other.md'], activeFilePath: 'active.md' });
    const callbacks = { ...createMockCallbacks(), getAutoAttachFocusedNote: () => false };
    const manager = new FileContextManager(app, containerEl as any, inputEl, callbacks);
    manager.autoAttachActiveFile();
    manager.addExternalFiles(['/outside/manual.md']);
    manager.handleFileOpen(createMockTFile('other.md'));
    manager.handleActiveFileMetadataChanged(null);
    expect(manager.getCurrentNotePath()).toBeNull();
    expect([...manager.getAttachedFiles()]).toEqual([path.normalize('/outside/manual.md')]);
    manager.destroy();
  });

  it('clears the automatic note when disabled and follows the active file when enabled again', () => {
    let enabled = true;
    const app = createMockApp({ files: ['active.md'], activeFilePath: 'active.md' });
    const callbacks = { ...createMockCallbacks(), getAutoAttachFocusedNote: () => enabled };
    const manager = new FileContextManager(app, containerEl as any, inputEl, callbacks);
    manager.autoAttachActiveFile();
    manager.addExternalFiles(['/outside/manual.md']);
    enabled = false;
    manager.refreshAutoAttachSetting();
    expect(manager.getCurrentNotePath()).toBeNull();
    expect([...manager.getAttachedFiles()]).toEqual([path.normalize('/outside/manual.md')]);
    enabled = true;
    manager.refreshAutoAttachSetting();
    expect(manager.getCurrentNotePath()).toBe('active.md');
    manager.destroy();
  });

  it('merges existing vault attachments from a rewound message without selecting missing or excluded files', () => {
    const app = createMockApp({
      files: ['Active.md', 'Notes/Reference.md', 'Private.md', 'Pending.md'],
      fileCacheByPath: new Map([
        ['Active.md', {}],
        ['Notes/Reference.md', {}],
        ['Private.md', { tags: [{ tag: '#excluded' }] }],
      ]),
      folders: ['Notes'],
    });
    const onUserChipsChanged = jest.fn();
    const callbacks = { ...createMockCallbacks({ excludedTags: ['excluded'] }), onUserChipsChanged };
    const manager = new FileContextManager(app, containerEl, inputEl, callbacks);
    manager.setCurrentNote('Active.md');
    manager.addExternalFiles(['/outside/already-attached.md']);
    onUserChipsChanged.mockClear();

    expect(manager.resolveRestorableFile('Notes/Reference.md')).toBe('Notes/Reference.md');
    expect(manager.resolveRestorableFile('Private.md')).toBeNull();
    expect(manager.resolveRestorableFile('../old.md')).toBeNull();
    expect(manager.getManualFiles()).toEqual([]);

    manager.restoreAttachedVaultFiles([
      'Notes/Reference.md', 'Notes/Reference.md', 'Notes', 'Missing.md',
      'Private.md', 'Pending.md', '/outside/old.md', '../old.md', 'C:/old.md',
    ]);

    expect([...manager.getAttachedFiles()]).toEqual([
      'Active.md', path.normalize('/outside/already-attached.md'), 'Notes/Reference.md',
    ]);
    expect(manager.getManualFiles()).toEqual(['Notes/Reference.md']);
    expect(manager.getCurrentNotePath()).toBe('Active.md');
    expect(onUserChipsChanged).toHaveBeenCalledTimes(1);
    expect(containerEl.querySelector('[data-context-id="Notes/Reference.md"]')).not.toBeNull();
    manager.destroy();
  });

  it('does not restore an automatic note into a retained session when disabled', () => {
    const app = createMockApp({ files: ['old.md'] });
    const callbacks = { ...createMockCallbacks(), getAutoAttachFocusedNote: () => false };
    const manager = new FileContextManager(app, containerEl as any, inputEl, callbacks);
    manager.setCurrentNote('old.md');
    manager.restoreSessionContext({
      files: ['old.md', 'manual.md'], manualFiles: ['manual.md'], currentNoteSent: false, sessionStarted: true,
    }, 'old.md');
    expect(manager.getCurrentNotePath()).toBeNull();
    expect([...manager.getAttachedFiles()]).toEqual(['manual.md']);
    manager.destroy();
  });

  it('retains an explicitly attached file even if it was also the automatic note', () => {
    const app = createMockApp({ files: ['same.md'] });
    const callbacks = { ...createMockCallbacks(), getAutoAttachFocusedNote: () => false };
    const manager = new FileContextManager(app, containerEl as any, inputEl, callbacks);
    manager.restoreSessionContext({
      files: ['same.md'], manualFiles: ['same.md'], currentNoteSent: false, sessionStarted: false,
    }, 'same.md');
    expect([...manager.getAttachedFiles()]).toEqual(['same.md']);
    manager.destroy();
  });

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockVaultPath = '/vault';
    mockScanPaths.mockReturnValue([]);
    containerEl = document.createElement('div');
    document.body.append(containerEl);
    inputEl = {
      ...createMockEl('textarea'),
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      setRangeText: jest.fn(function (
        replacement: string,
        start: number,
        end: number,
        selectMode: 'select' | 'start' | 'end' | 'preserve',
      ) {
        inputEl.value = `${inputEl.value.slice(0, start)}${replacement}${inputEl.value.slice(end)}`;
        const cursor = start + replacement.length;
        inputEl.selectionStart = selectMode === 'select' ? start : cursor;
        inputEl.selectionEnd = selectMode === 'select' ? cursor : cursor;
      }),
      focus: jest.fn(),
      dispatchEvent: jest.fn(),
    } as unknown as HTMLTextAreaElement;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('retires pending PDF pickers on replacement, cancel, conversation change and teardown', () => {
    const input = containerEl.createEl('textarea');
    const manager = new FileContextManager(createMockApp({ files: [] }), containerEl, input, createMockCallbacks());
    const selector = 'input[type="file"][accept*="pdf"]';
    try {
      manager.openPdfPicker();
      const first = document.querySelector(selector)!;
      expect(first.isConnected).toBe(true);
      manager.openPdfPicker();
      expect(first.isConnected).toBe(false);
      document.querySelector(selector)!.dispatchEvent(new Event('cancel'));
      expect(document.querySelector(selector)).toBeNull();
      manager.openPdfPicker();
      manager.resetForNewConversation();
      expect(document.querySelector(selector)).toBeNull();
      manager.openPdfPicker();
    } finally {
      manager.destroy();
    }
    expect(document.querySelector(selector)).toBeNull();
  });

  it('starts the existing @ mention flow at the current selection', () => {
    const manager = new FileContextManager(
      createMockApp({ files: ['notes/alpha.md'] }),
      containerEl as any,
      inputEl,
      createMockCallbacks(),
    );
    inputEl.value = 'Hello world';
    inputEl.selectionStart = 6;
    inputEl.selectionEnd = 6;

    manager.openMentionPicker();

    expect(inputEl.setRangeText).toHaveBeenCalledWith('@', 6, 6, 'end');
    expect(inputEl.value).toBe('Hello @world');
    expect(inputEl.selectionStart).toBe(7);
    expect(inputEl.selectionEnd).toBe(7);
    expect(inputEl.focus).toHaveBeenCalledTimes(1);
    const inputEvent = (inputEl.dispatchEvent as jest.Mock).mock.calls[0][0] as Event;
    expect(inputEvent.type).toBe('input');
    expect(inputEvent.bubbles).toBe(true);

    manager.destroy();
  });

  it('shows selected external files in the shared attachment tray and includes them in turn context', () => {
    const manager = new FileContextManager(
      createMockApp(),
      containerEl as any,
      inputEl,
      createMockCallbacks(),
    );

    manager.addExternalFiles(['/outside/brief.md']);

    expect(manager.getAttachedFiles()).toEqual(new Set([path.normalize('/outside/brief.md')]));
    const chip = findByClass(containerEl, 'claudian-context-chip');
    expect(chip).toBeDefined();
    expect(findByClass(containerEl, 'claudian-context-chip-label')?.textContent).toBe('brief.md');
    expect(findByClass(containerEl, 'claudian-context-chip-main')?.tagName).toBe('BUTTON');

    manager.destroy();
  });

  it('tracks current note send state per session', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks()
    );

    manager.setCurrentNote('notes/alpha.md');
    expect(manager.shouldSendCurrentNote()).toBe(true);
    manager.markCurrentNoteSent();
    expect(manager.shouldSendCurrentNote()).toBe(false);

    manager.resetForLoadedConversation(true);
    manager.setCurrentNote('notes/alpha.md');
    expect(manager.shouldSendCurrentNote()).toBe(false);

    manager.resetForLoadedConversation(false);
    manager.setCurrentNote('notes/beta.md');
    expect(manager.shouldSendCurrentNote()).toBe(true);

    manager.destroy();
  });

  it('should NOT resend current note when loading conversation with existing messages', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks()
    );

    // When loading a conversation that already has messages, the current note
    // should be marked as already sent to avoid re-sending context
    manager.resetForLoadedConversation(true);
    manager.setCurrentNote('notes/restored.md');
    expect(manager.shouldSendCurrentNote()).toBe(false);

    manager.destroy();
  });

  it('should send current note when loading empty conversation', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks()
    );

    // When loading a conversation with no messages, the current note
    // should be sent with the first message
    manager.resetForLoadedConversation(false);
    manager.setCurrentNote('notes/new.md');
    expect(manager.shouldSendCurrentNote()).toBe(true);

    manager.destroy();
  });

  it('renders current note chip and removes on click', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks()
    );

    manager.setCurrentNote('notes/chip.md');

    const chip = findByClass(containerEl, 'claudian-context-chip--note');
    expect(chip).toBeDefined();
    expect(containerEl.hasClass('has-content')).toBe(true);

    const removeEl = findByClass(containerEl, 'claudian-context-chip-remove');
    expect(removeEl).toBeDefined();

    removeEl!.click();

    expect(manager.getCurrentNotePath()).toBeNull();
    expect(containerEl.hasClass('has-content')).toBe(false);

    manager.destroy();
  });

  it.each(['Private', '#PRIVATE', 'private'])('excludes matching tag %s without case sensitivity', tag => {
    const app = createMockApp({ files: ['notes/secret.md'], activeFilePath: 'notes/secret.md',
      fileCacheByPath: new Map([['notes/secret.md', { frontmatter: { tags: [tag] } }]]) });
    const manager = new FileContextManager(app, containerEl as any, inputEl,
      createMockCallbacks({ excludedTags: ['private'] }));
    try { manager.autoAttachActiveFile(); expect(manager.getCurrentNotePath()).toBeNull(); }
    finally { manager.destroy(); }
  });

  it.each([
    { frontmatter: { tags: 'PrIvAtE' } },
    { tags: [{ tag: '#PrIvAtE' }] },
  ])('excludes mixed-case string and inline tags: %j', cache => {
    const app = createMockApp({ files: ['notes/secret.md'], activeFilePath: 'notes/secret.md',
      fileCacheByPath: new Map([['notes/secret.md', cache]]) });
    const manager = new FileContextManager(app, containerEl as any, inputEl,
      createMockCallbacks({ excludedTags: ['#PRIVATE'] }));
    try { manager.autoAttachActiveFile(); expect(manager.getCurrentNotePath()).toBeNull(); }
    finally { manager.destroy(); }
  });

  it('auto-attaches active file unless excluded by tag', () => {
    const fileCacheByPath = new Map<string, any>([
      ['notes/private.md', { frontmatter: { tags: ['private'] } }],
      ['notes/public.md', { tags: [] }],
    ]);
    const app = createMockApp({
      files: ['notes/private.md', 'notes/public.md'],
      activeFilePath: 'notes/private.md',
      fileCacheByPath,
    });

    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks({ excludedTags: ['private'] })
    );

    manager.autoAttachActiveFile();
    expect(manager.getCurrentNotePath()).toBeNull();

    app.workspace.getActiveFile = jest.fn(() => createMockTFile('notes/public.md'));
    manager.autoAttachActiveFile();
    expect(manager.getCurrentNotePath()).toBe('notes/public.md');

    manager.destroy();
  });

  it('defers both vault scans until the first mention and reuses them while typing', () => {
    const app = createMockApp({ files: ['notes/Draft.md'] });
    const manager = new FileContextManager(app, containerEl as any, inputEl, createMockCallbacks());
    const type = (text: string) => {
      inputEl.value = text;
      inputEl.selectionStart = inputEl.selectionEnd = text.length;
      manager.handleInputChange();
      jest.advanceTimersByTime(200);
    };
    try {
      type('Review this draft');
      expect(app.vault.getFiles).not.toHaveBeenCalled();
      expect(app.vault.getAllLoadedFiles).not.toHaveBeenCalled();
      type('@dra');
      type('@draft');
      expect(findByClass(containerEl, 'claudian-mention-name')?.textContent).toBe('@Draft.md');
      expect(app.vault.getFiles).toHaveBeenCalledTimes(1);
      expect(app.vault.getAllLoadedFiles).toHaveBeenCalledTimes(1);
      manager.markFileCacheDirty();
      manager.markFolderCacheDirty();
      type('@draft.');
      expect(app.vault.getFiles).toHaveBeenCalledTimes(2);
      expect(app.vault.getAllLoadedFiles).toHaveBeenCalledTimes(2);
    } finally {
      manager.destroy();
    }
  });

  it('keeps a literal XML entity in a selected vault filename', () => {
    const app = createMockApp({ files: ['notes/R&D.md', 'notes/R&amp;D.md'] });
    const manager = new FileContextManager(app, containerEl as any, inputEl, createMockCallbacks());
    try {
      inputEl.value = '@amp';
      inputEl.selectionStart = inputEl.selectionEnd = inputEl.value.length;
      manager.handleInputChange();
      jest.advanceTimersByTime(200);
      manager.handleMentionKeydown({ key: 'Enter', preventDefault: jest.fn() } as any);
      expect(inputEl.value).toBe('@notes/R&amp;D.md ');
    } finally {
      manager.destroy();
    }
  });

  it('shows the filename and directory in @ suggestions and inserts the full path on selection', () => {
    const app = createMockApp({
      files: ['clipping/file.md'],
    });
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks()
    );

    inputEl.value = '@file';
    inputEl.selectionStart = 5;
    inputEl.selectionEnd = 5;
    manager.handleInputChange();
    jest.advanceTimersByTime(200);

    expect(findByClass(containerEl, 'claudian-mention-name')?.textContent).toBe('@file.md');
    expect(findByClass(containerEl, 'claudian-mention-desc')?.textContent).toBe('clipping/');

    manager.handleMentionKeydown({ key: 'Enter', preventDefault: jest.fn() } as any);

    expect(inputEl.value).toBe('@clipping/file.md ');
    expect(manager.getAttachedFiles()).toEqual(new Set());

    manager.destroy();
  });

  it('wires getCachedVaultFolders through VaultFolderCache.getFolders', () => {
    const folder = { name: 'src', path: 'src' } as any;
    const getFoldersSpy = jest
      .spyOn(VaultFolderCache.prototype, 'getFolders')
      .mockReturnValue([folder]);
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks()
    );

    inputEl.value = '@src';
    inputEl.selectionStart = 4;
    inputEl.selectionEnd = 4;
    manager.handleInputChange();
    jest.advanceTimersByTime(200);

    expect(getFoldersSpy).toHaveBeenCalled();
    const folderLabel = findByClass(containerEl, 'claudian-mention-name-folder');
    expect(folderLabel?.textContent).toBe('@src/');

    manager.destroy();
    getFoldersSpy.mockRestore();
  });

  it('filters external context files and resolves their mention on send', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks({ externalContexts: ['/external'] })
    );

    const contextFiles: ExternalContextFile[] = [
      {
        path: '/external/src/app.md',
        name: 'app.md',
        relativePath: 'src/app.md',
        contextRoot: '/external',
        mtime: 1000,
      },
    ];
    mockScanPaths.mockReturnValue(contextFiles);

    inputEl.value = '@external/app';
    inputEl.selectionStart = 13;
    inputEl.selectionEnd = 13;
    manager.handleInputChange();
    jest.advanceTimersByTime(200);

    const nameEls = findAllByClass(containerEl, 'claudian-mention-name-context');
    expect(nameEls[0]?.textContent).toBe('@app.md');
    expect(findByClass(containerEl, 'claudian-mention-desc')?.textContent).toBe('external/src/');

    manager.handleMentionKeydown({ key: 'Enter', preventDefault: jest.fn() } as any);

    expect(inputEl.value).toBe('@external/src/app.md ');
    expect(manager.getAttachedFiles()).toEqual(new Set());
    // Check transformation works
    const transformed = manager.transformContextMentions('@external/src/app.md');
    expect(transformed).toBe('/external/src/app.md');

    manager.destroy();
  });

  it('transforms pasted external context mention to absolute path without dropdown selection', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks({ externalContexts: ['/external'] })
    );

    const contextFiles: ExternalContextFile[] = [
      {
        path: '/external/src/app.md',
        name: 'app.md',
        relativePath: 'src/app.md',
        contextRoot: '/external',
        mtime: 1000,
      },
    ];
    mockScanPaths.mockReturnValue(contextFiles);

    const transformed = manager.transformContextMentions('Please review @external/src/app.md before merging.');
    expect(transformed).toBe('Please review /external/src/app.md before merging.');

    manager.destroy();
  });

  it('transforms pasted external context mention with spaces in path', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks({ externalContexts: ['/external'] })
    );

    const contextFiles: ExternalContextFile[] = [
      {
        path: '/external/src/my file.md',
        name: 'my file.md',
        relativePath: 'src/my file.md',
        contextRoot: '/external',
        mtime: 1000,
      },
    ];
    mockScanPaths.mockReturnValue(contextFiles);

    const transformed = manager.transformContextMentions('Please review @external/src/my file.md before merging.');
    expect(transformed).toBe('Please review /external/src/my file.md before merging.');

    manager.destroy();
  });

  it('keeps trailing punctuation when transforming pasted external context mention', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks({ externalContexts: ['/external'] })
    );

    const contextFiles: ExternalContextFile[] = [
      {
        path: '/external/src/app.md',
        name: 'app.md',
        relativePath: 'src/app.md',
        contextRoot: '/external',
        mtime: 1000,
      },
    ];
    mockScanPaths.mockReturnValue(contextFiles);

    const transformed = manager.transformContextMentions('Check @external/src/app.md, then continue.');
    expect(transformed).toBe('Check /external/src/app.md, then continue.');

    manager.destroy();
  });

  it('resolves pasted mention using disambiguated external context display name', () => {
    const app = createMockApp();
    const manager = new FileContextManager(
      app,
      containerEl as any,
      inputEl,
      createMockCallbacks({
        externalContexts: ['/work/a/external', '/work/b/external'],
      })
    );

    mockScanPaths.mockImplementation((paths: string[]) => {
      const contextRoot = paths[0];
      if (contextRoot === '/work/a/external') {
        return [
          {
            path: '/work/a/external/src/app.md',
            name: 'app.md',
            relativePath: 'src/app.md',
            contextRoot: '/work/a/external',
            mtime: 1000,
          },
        ];
      }

      if (contextRoot === '/work/b/external') {
        return [
          {
            path: '/work/b/external/src/app.md',
            name: 'app.md',
            relativePath: 'src/app.md',
            contextRoot: '/work/b/external',
            mtime: 1000,
          },
        ];
      }

      return [];
    });

    const transformed = manager.transformContextMentions('Use @a/external/src/app.md from workspace A');
    expect(transformed).toBe('Use /work/a/external/src/app.md from workspace A');

    manager.destroy();
  });

  describe('session lifecycle', () => {
    it('should report session not started initially', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(manager.isSessionStarted()).toBe(false);
      manager.destroy();
    });

    it('should report session started after startSession', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      manager.startSession();
      expect(manager.isSessionStarted()).toBe(true);
      manager.destroy();
    });

    it('should reset state for new conversation', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      manager.setCurrentNote('notes/test.md');
      manager.startSession();

      manager.resetForNewConversation();
      expect(manager.getCurrentNotePath()).toBeNull();
      expect(manager.isSessionStarted()).toBe(false);
      manager.destroy();
    });
  });

  describe('handleFileOpen', () => {
    it('should update current note when session not started', () => {
      const app = createMockApp({ files: ['notes/new.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      const file = createMockTFile('notes/new.md');
      manager.handleFileOpen(file);
      expect(manager.getCurrentNotePath()).toBe('notes/new.md');
      manager.destroy();
    });

    it('replaces the automatic note and keeps manual attachments before the first turn', () => {
      const app = createMockApp({ files: ['notes/a.md', 'notes/b.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/a.md');
      manager.addExternalFiles(['/outside/ref.md']);
      const fileB = createMockTFile('notes/b.md');
      manager.handleFileOpen(fileB);
      expect([...manager.getAttachedFiles()]).toEqual([path.normalize('/outside/ref.md'), 'notes/b.md']);
      expect(manager.getCurrentNotePath()).toBe('notes/b.md');
      manager.destroy();
    });

    it('should associate a newly opened note with the started session', () => {
      const app = createMockApp({ files: ['notes/a.md'] });
      const onCurrentNoteChanged = jest.fn();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks({ onCurrentNoteChanged })
      );

      manager.setCurrentNote('notes/a.md');
      manager.startSession();

      const fileB = createMockTFile('notes/b.md');
      manager.handleFileOpen(fileB);
      expect(manager.getCurrentNotePath()).toBe('notes/b.md');
      expect(manager.shouldSendCurrentNote()).toBe(true);
      expect(onCurrentNoteChanged).toHaveBeenLastCalledWith('notes/b.md');
      manager.destroy();
    });

    it('should not attach file with excluded tag', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/secret.md', { frontmatter: { tags: ['private'] } }],
      ]);
      const app = createMockApp({ files: ['notes/secret.md'], fileCacheByPath });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      const file = createMockTFile('notes/secret.md');
      manager.handleFileOpen(file);
      expect(manager.getCurrentNotePath()).toBeNull();
      manager.destroy();
    });
  });

  describe('literal vault paths', () => {
    const literal = 'notes/R&amp;D.md';
    const sibling = 'notes/R&D.md';

    it('attaches the actual focused file on startup and subsequent file opens', () => {
      const app = createMockApp({ activeFilePath: literal, files: [literal, sibling] });
      const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
      try {
        manager.autoAttachActiveFile();
        expect(manager.getCurrentNotePath()).toBe(literal);
        manager.handleFileOpen(createMockTFile(sibling));
        expect(manager.getCurrentNotePath()).toBe(sibling);
        manager.handleFileOpen(createMockTFile(literal));
        expect([...manager.getAttachedFiles()]).toEqual([literal]);
      } finally {
        manager.destroy();
      }
    });

    it('restores and reveals the same file even when its decoded sibling exists', () => {
      const app = createMockApp({ files: [literal, sibling] });
      const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
      try {
        manager.restoreAttachedVaultFiles([literal]);
        expect(manager.getManualFiles()).toEqual([literal]);
        manager.activateContextPath(literal);
        expect(app.revealInFolder).toHaveBeenCalledWith(app.vault.getAbstractFileByPath(literal));
      } finally {
        manager.destroy();
      }
    });

    it('renames and deletes only the file identified by the vault event', () => {
      const app = createMockApp({ files: [literal, sibling] });
      const manager = new FileContextManager(app, containerEl, inputEl, createMockCallbacks());
      try {
        manager.restoreSessionContext({
          files: [literal, sibling], manualFiles: [literal, sibling], currentNoteSent: false, sessionStarted: false,
        });
        const handler = (name: string) => (app.vault.on as jest.Mock).mock.calls.find(([event]) => event === name)![1];
        const moved = 'notes/Research&amp;Design.md';
        handler('rename')(createMockTFile(moved), literal);
        expect(manager.getAttachedFiles()).toEqual(new Set([sibling, moved]));
        expect(new Set(manager.getManualFiles())).toEqual(new Set([sibling, moved]));
        handler('delete')(createMockTFile(moved));
        expect(manager.getAttachedFiles()).toEqual(new Set([sibling]));
        expect(manager.getManualFiles()).toEqual([sibling]);
      } finally {
        manager.destroy();
      }
    });
  });

  describe('file rename handling', () => {
    it('should update current note path when file is renamed', () => {
      const app = createMockApp({ files: ['notes/old.md', 'notes/new.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/old.md');
      expect(manager.getCurrentNotePath()).toBe('notes/old.md');

      // Simulate vault rename event
      const renameHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'rename')?.[1];
      expect(renameHandler).toBeDefined();

      renameHandler(createMockTFile('notes/new.md'), 'notes/old.md');
      expect(manager.getCurrentNotePath()).toBe('notes/new.md');
      manager.destroy();
    });

    it('should update attached files when renamed', () => {
      const app = createMockApp({ files: ['notes/old.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/old.md');

      const renameHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'rename')?.[1];

      renameHandler(createMockTFile('notes/new.md'), 'notes/old.md');
      expect(manager.getAttachedFiles().has('notes/new.md')).toBe(true);
      expect(manager.getAttachedFiles().has('notes/old.md')).toBe(false);
      manager.destroy();
    });

    it('should update current and attached note paths when a folder is renamed', () => {
      const app = createMockApp({ files: ['projects/old/plan.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('projects/old/plan.md');
      const renameHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'rename')?.[1];

      renameHandler(new (TFolder as any)('projects/new'), 'projects/old');

      expect(manager.getCurrentNotePath()).toBe('projects/new/plan.md');
      expect(manager.getAttachedFiles().has('projects/new/plan.md')).toBe(true);
      expect(manager.getAttachedFiles().has('projects/old/plan.md')).toBe(false);
      manager.destroy();
    });

    it('retains folder markers in attached and manual context after a folder rename', () => {
      const app = createMockApp();
      const manager = new FileContextManager(app, containerEl as any, inputEl, createMockCallbacks());
      manager.restoreSessionContext({
        files: ['projects/old/', 'projects/old/child/', 'projects/old/note.md', 'projects/older/'],
        manualFiles: ['projects/old/', 'projects/old/child/', 'projects/old/note.md', 'projects/older/'],
        currentNoteSent: false, sessionStarted: false,
      });
      const renameHandler = (app.vault.on as jest.Mock).mock.calls.find((c: any[]) => c[0] === 'rename')?.[1];
      renameHandler(new (TFolder as any)('projects/new'), 'projects/old');
      expect([...manager.getAttachedFiles()]).toEqual(['projects/older/', 'projects/new/', 'projects/new/child/', 'projects/new/note.md']);
      expect(manager.getManualFiles()).toEqual(['projects/older/', 'projects/new/', 'projects/new/child/', 'projects/new/note.md']);
      manager.destroy();
    });

    it('should not update if renamed file is not attached', () => {
      const app = createMockApp({ files: ['notes/a.md', 'notes/unrelated.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/a.md');

      const renameHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'rename')?.[1];

      renameHandler(createMockTFile('notes/renamed.md'), 'notes/unrelated.md');
      // Current note should remain unchanged
      expect(manager.getCurrentNotePath()).toBe('notes/a.md');
      manager.destroy();
    });
  });

  describe('file delete handling', () => {
    it('should clear current note when file is deleted', () => {
      const app = createMockApp({ files: ['notes/doomed.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/doomed.md');

      const deleteHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'delete')?.[1];
      expect(deleteHandler).toBeDefined();

      deleteHandler(createMockTFile('notes/doomed.md'));
      expect(manager.getCurrentNotePath()).toBeNull();
      manager.destroy();
    });

    it('should remove deleted file from attached files', () => {
      const app = createMockApp({ files: ['notes/a.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/a.md');
      expect(manager.getAttachedFiles().has('notes/a.md')).toBe(true);

      const deleteHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'delete')?.[1];

      deleteHandler(createMockTFile('notes/a.md'));
      expect(manager.getAttachedFiles().has('notes/a.md')).toBe(false);
      manager.destroy();
    });

    it('removes deleted folder context and descendants without touching similar or external paths', () => {
      const app = createMockApp({ files: ['projects/old/plan.md'] });
      const onCurrentNoteChanged = jest.fn();
      const onScopeChanged = jest.fn();
      const manager = new FileContextManager(app, containerEl as any, inputEl, {
        ...createMockCallbacks({ onCurrentNoteChanged }), onScopeChanged,
      });
      manager.setCurrentNote('projects/old/plan.md');
      manager.restoreSessionContext({
        files: ['projects/old/', 'projects/old/plan.md', 'projects/older/keep.md', '/outside/projects/old/keep.md'],
        manualFiles: ['projects/old/', 'projects/old/plan.md', 'projects/older/keep.md', '/outside/projects/old/keep.md'],
        currentNoteSent: false,
        sessionStarted: false,
      });
      const deleteHandler = (app.vault.on as jest.Mock).mock.calls.find((c: any[]) => c[0] === 'delete')?.[1];

      deleteHandler(new (TFolder as any)('projects/old'));

      expect(manager.getCurrentNotePath()).toBeNull();
      expect(onCurrentNoteChanged).toHaveBeenCalledWith(null);
      expect(onScopeChanged).toHaveBeenLastCalledWith(null);
      expect([...manager.getAttachedFiles()]).toEqual(['projects/older/keep.md', '/outside/projects/old/keep.md']);
      expect(manager.getManualFiles()).toEqual(['projects/older/keep.md', '/outside/projects/old/keep.md']);
      manager.destroy();
    });

    it('should not update if deleted file is not attached', () => {
      const app = createMockApp({ files: ['notes/a.md', 'notes/other.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.setCurrentNote('notes/a.md');

      const deleteHandler = (app.vault.on as jest.Mock).mock.calls
        .find((c: any[]) => c[0] === 'delete')?.[1];

      deleteHandler(createMockTFile('notes/other.md'));
      expect(manager.getCurrentNotePath()).toBe('notes/a.md');
      manager.destroy();
    });
  });

  describe('hasExcludedTag edge cases', () => {
    it('should exclude file with inline tags (not just frontmatter)', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/tagged.md', {
          tags: [{ tag: '#system', position: { start: { line: 5, col: 0 }, end: { line: 5, col: 7 } } }],
        }],
      ]);
      const app = createMockApp({
        files: ['notes/tagged.md'],
        activeFilePath: 'notes/tagged.md',
        fileCacheByPath,
      });

      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['system'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBeNull();
      manager.destroy();
    });

    it('should exclude file with string frontmatter tag (not array)', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/single-tag.md', { frontmatter: { tags: 'private' } }],
      ]);
      const app = createMockApp({
        files: ['notes/single-tag.md'],
        activeFilePath: 'notes/single-tag.md',
        fileCacheByPath,
      });

      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBeNull();
      manager.destroy();
    });

    it('should handle tags with # prefix in cache', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/hash-tag.md', { frontmatter: { tags: ['#draft'] } }],
      ]);
      const app = createMockApp({
        files: ['notes/hash-tag.md'],
        activeFilePath: 'notes/hash-tag.md',
        fileCacheByPath,
      });

      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['draft'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBeNull();
      manager.destroy();
    });
  });

  describe('metadata-driven current note refresh', () => {
    it.each(['pdf', 'canvas', 'base', 'png'])('auto-attaches a %s active file when metadata is unavailable', (extension) => {
        const filePath = `slides/lecture.${extension}`;
        const app = createMockApp({
          files: [filePath],
          activeFilePath: filePath,
        });
        const manager = new FileContextManager(
          app, containerEl as any, inputEl,
          createMockCallbacks({ excludedTags: ['private'] })
        );

        manager.autoAttachActiveFile();

        expect(manager.getCurrentNotePath()).toBe(filePath);
        manager.destroy();
      });

    it('delays auto-attach until the active note metadata resolves', () => {
      const fileCacheByPath = new Map<string, any>();
      const app = createMockApp({
        files: ['notes/startup.md'],
        activeFilePath: 'notes/startup.md',
        fileCacheByPath,
      });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBeNull();

      fileCacheByPath.set('notes/startup.md', { tags: [] });
      manager.handleActiveFileMetadataChanged(createMockTFile('notes/startup.md'));
      expect(manager.getCurrentNotePath()).toBe('notes/startup.md');

      manager.destroy();
    });

    it('does not link the active note on open while its metadata is unresolved', () => {
      const fileCacheByPath = new Map<string, any>();
      const app = createMockApp({
        files: ['notes/startup.md'],
        activeFilePath: 'notes/startup.md',
        fileCacheByPath,
      });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      manager.handleFileOpen(createMockTFile('notes/startup.md'));
      expect(manager.getCurrentNotePath()).toBeNull();

      fileCacheByPath.set('notes/startup.md', { tags: [] });
      manager.handleActiveFileMetadataChanged(createMockTFile('notes/startup.md'));
      expect(manager.getCurrentNotePath()).toBe('notes/startup.md');

      manager.destroy();
    });

    it('unloads the auto-linked current note when its metadata gains an excluded tag', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/public.md', { tags: [] }],
      ]);
      const app = createMockApp({
        files: ['notes/public.md'],
        activeFilePath: 'notes/public.md',
        fileCacheByPath,
      });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBe('notes/public.md');

      fileCacheByPath.set('notes/public.md', { tags: [{ tag: '#private' }] });
      manager.handleActiveFileMetadataChanged(createMockTFile('notes/public.md'));
      expect(manager.getCurrentNotePath()).toBeNull();

      manager.destroy();
    });

    it('unloads the linked current note mid-session when its metadata gains an excluded tag', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/public.md', { tags: [] }],
      ]);
      const app = createMockApp({
        files: ['notes/public.md'],
        activeFilePath: 'notes/public.md',
        fileCacheByPath,
      });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      manager.autoAttachActiveFile();
      manager.startSession();
      manager.markCurrentNoteSent();
      expect(manager.getAttachedFiles().has('notes/public.md')).toBe(true);

      fileCacheByPath.set('notes/public.md', { tags: [{ tag: '#private' }] });
      manager.handleActiveFileMetadataChanged(createMockTFile('notes/public.md'));
      expect(manager.getCurrentNotePath()).toBeNull();
      expect(manager.getAttachedFiles().has('notes/public.md')).toBe(false);

      manager.destroy();
    });

    it('ignores metadata changes for files that are not the active note', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/public.md', { tags: [] }],
        ['notes/other.md', { tags: [{ tag: '#private' }] }],
      ]);
      const app = createMockApp({
        files: ['notes/public.md', 'notes/other.md'],
        activeFilePath: 'notes/public.md',
        fileCacheByPath,
      });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['private'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBe('notes/public.md');

      manager.handleActiveFileMetadataChanged(createMockTFile('notes/other.md'));
      expect(manager.getCurrentNotePath()).toBe('notes/public.md');

      manager.destroy();
    });

    it('matches excluded tag settings values with a # prefix', () => {
      const fileCacheByPath = new Map<string, any>([
        ['notes/tagged.md', { frontmatter: { tags: ['private'] } }],
      ]);
      const app = createMockApp({
        files: ['notes/tagged.md'],
        activeFilePath: 'notes/tagged.md',
        fileCacheByPath,
      });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl,
        createMockCallbacks({ excludedTags: ['#private'] })
      );

      manager.autoAttachActiveFile();
      expect(manager.getCurrentNotePath()).toBeNull();

      manager.destroy();
    });
  });

  describe('cache dirty marking', () => {
    it('should not throw when marking file cache dirty', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(() => manager.markFileCacheDirty()).not.toThrow();
      manager.destroy();
    });

    it('should not throw when marking folder cache dirty', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(() => manager.markFolderCacheDirty()).not.toThrow();
      manager.destroy();
    });
  });

  describe('MCP and agent support', () => {
    it('should expose getMentionedMcpServers', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      const servers = manager.getMentionedMcpServers();
      expect(servers).toBeInstanceOf(Set);
      expect(servers.size).toBe(0);
      manager.destroy();
    });

    it('should clear MCP mentions', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      // Should not throw
      manager.clearMcpMentions();
      expect(manager.getMentionedMcpServers().size).toBe(0);
      manager.destroy();
    });

    it('should set onMcpMentionChange callback without error', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      const callback = jest.fn();
      expect(() => manager.setOnMcpMentionChange(callback)).not.toThrow();
      manager.destroy();
    });

    it('should setMcpManager without error', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(() => manager.setMcpManager(null)).not.toThrow();
      manager.destroy();
    });

    it('should setAgentService without error', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(() => manager.setAgentService(null)).not.toThrow();
      manager.destroy();
    });

    it('should preScanExternalContexts without error', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(() => manager.preScanExternalContexts()).not.toThrow();
      manager.destroy();
    });
  });

  describe('mention dropdown delegation', () => {
    it('should report isMentionDropdownVisible as false initially', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(manager.isMentionDropdownVisible()).toBe(false);
      manager.destroy();
    });

    it('should hideMentionDropdown without error', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      expect(() => manager.hideMentionDropdown()).not.toThrow();
      manager.destroy();
    });

    it('should containsElement return false for unrelated node', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );
      const unrelatedNode = createMockEl() as unknown as Node;
      expect(manager.containsElement(unrelatedNode)).toBe(false);
      manager.destroy();
    });
  });

  describe('destroy', () => {
    it('should clean up event listeners', () => {
      const app = createMockApp();
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.destroy();
      expect(app.vault.offref).toHaveBeenCalledTimes(2);
    });
  });

  describe('context path activation', () => {
    it('reveals an attached vault file in the file explorer', () => {
      const app = createMockApp({ files: ['notes/guide.md'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.addExternalFiles(['/vault/notes/guide.md']);
      containerEl.querySelector<HTMLElement>('.claudian-context-chip-main')?.click();

      expect(app.revealInFolder).toHaveBeenCalledWith(app.vault.getAbstractFileByPath('notes/guide.md'));
      expect(app.workspace.getLeaf).not.toHaveBeenCalled();
      manager.destroy();
    });

    it('reports a failed context reveal without removing the attachment and allows retry', async () => {
      const { Notice: NoticeMock } = jest.requireMock('obsidian');
      const app = createMockApp({ files: ['notes/guide.md'] });
      app.revealInFolder.mockRejectedValueOnce(new Error('PRIVATE_SENTINEL')).mockResolvedValue(undefined);
      const manager = new FileContextManager(app, containerEl as any, inputEl, createMockCallbacks());
      try {
        manager.addExternalFiles(['/vault/notes/guide.md']);
        manager.activateContextPath('/vault/notes/guide.md');
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
        expect(NoticeMock).toHaveBeenCalledWith('Could not reveal file or folder.');
        expect(manager.getAttachedFiles().has(path.normalize('/vault/notes/guide.md'))).toBe(true);
        manager.activateContextPath('/vault/notes/guide.md');
        await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
        expect(app.revealInFolder).toHaveBeenCalledTimes(2);
        expect(NoticeMock).toHaveBeenCalledTimes(1);
      } finally { manager.destroy(); }
    });

    it('reveals a vault folder and shows a notice for paths outside the vault', () => {
      const { Notice: NoticeMock } = jest.requireMock('obsidian');
      const app = createMockApp({ folders: ['projects'] });
      const manager = new FileContextManager(
        app, containerEl as any, inputEl, createMockCallbacks()
      );

      manager.activateContextPath('/vault/projects');
      expect(app.revealInFolder).toHaveBeenCalledWith(app.vault.getAbstractFileByPath('projects'));

      manager.activateContextPath('/outside/brief.md');
      expect(NoticeMock).toHaveBeenCalledWith(expect.any(String));
      expect(app.revealInFolder).toHaveBeenCalledTimes(1);
      manager.destroy();
    });
  });
});

it('revalidates historical external attachments against current roots or a fresh explicit pick', () => {
  const roots = [__dirname];
  const manager = new FileContextManager(createMockApp({}), createMockEl() as never,
    document.createElement('textarea'), createMockCallbacks({ externalContexts: roots }));
  const restore = manager.beginPromptEdit([__filename]);
  expect(manager.canSendPromptFile(__filename)).toBe(true);
  roots.length = 0;
  expect(manager.canSendPromptFile(__filename)).toBe(false);
  manager.addExternalFiles([__filename]);
  expect(manager.canSendPromptFile(__filename)).toBe(true);
  expect(manager.canSendPromptFile(__filename + '.missing')).toBe(false);
  restore();
  expect(manager.canSendPromptFile(__filename)).toBe(false);
  manager.destroy();
});
