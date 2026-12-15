import { TFile, TFolder } from 'obsidian';

import { VaultFolderCache } from '@/shared/mention/VaultMentionCache';

function createFolder(path: string): TFolder {
  return new (TFolder as any)(path) as TFolder;
}

function createFile(path: string): TFile {
  return new (TFile as any)(path) as TFile;
}

describe('VaultFolderCache', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('excludes root and hidden folders', () => {
    const loadedFiles = [
      createFolder(''),
      createFolder('/'),
      createFolder('//'),
      createFolder('.obsidian'),
      createFolder('src/.private'),
      createFolder('src'),
      createFolder('src/components'),
      createFile('notes/example.md'),
    ];
    const app = {
      vault: {
        getAllLoadedFiles: jest.fn(() => loadedFiles),
      },
    } as any;
    const cache = new VaultFolderCache(app);

    const folders = cache.getFolders().map(folder => folder.path);

    expect(folders).toEqual(['src', 'src/components']);
  });

  it('returns cached folders until marked dirty', () => {
    let loadedFiles = [createFolder('src')];
    const getAllLoadedFiles = jest.fn(() => loadedFiles);
    const app = {
      vault: { getAllLoadedFiles },
    } as any;
    const cache = new VaultFolderCache(app);

    const initial = cache.getFolders().map(folder => folder.path);
    loadedFiles = [createFolder('docs')];
    const second = cache.getFolders().map(folder => folder.path);

    expect(initial).toEqual(['src']);
    expect(second).toEqual(['src']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
  });

  it('refreshes folder list after markDirty', () => {
    let loadedFiles = [createFolder('src')];
    const getAllLoadedFiles = jest.fn(() => loadedFiles);
    const app = {
      vault: { getAllLoadedFiles },
    } as any;
    const cache = new VaultFolderCache(app);

    cache.getFolders();
    loadedFiles = [createFolder('docs')];
    cache.markDirty();
    const refreshed = cache.getFolders().map(folder => folder.path);

    expect(refreshed).toEqual(['docs']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });

  it.each(['background', 'queued twice', 'foreground first'])('loads folders once with %s initialization', ordering => {
    jest.useFakeTimers();
    const getAllLoadedFiles = jest.fn(() => [createFolder('src')]);
    const app = {
      vault: { getAllLoadedFiles },
    } as any;
    const cache = new VaultFolderCache(app);

    cache.initializeInBackground();
    expect(getAllLoadedFiles).not.toHaveBeenCalled();
    if (ordering === 'queued twice') cache.initializeInBackground();
    if (ordering === 'foreground first') cache.getFolders();

    jest.runOnlyPendingTimers();
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);

    const folders = cache.getFolders().map(folder => folder.path);
    expect(folders).toEqual(['src']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
  });

  it('keeps folders dirty when a foreground read overtakes background initialization', () => {
    jest.useFakeTimers();
    const getAllLoadedFiles = jest.fn(() => [createFolder('src')]);
    const cache = new VaultFolderCache({ vault: { getAllLoadedFiles } } as any);
    cache.initializeInBackground();
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['src']);
    getAllLoadedFiles.mockReturnValue([createFolder('docs')]);
    cache.markDirty();
    jest.runOnlyPendingTimers();
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['docs']);
    expect(cache.getFolders().map(folder => folder.path)).toEqual(['docs']);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });

  it('excludes folders moved under hidden ancestors even when refreshing fails', () => {
    const visible = createFolder('notes');
    const moved = createFolder('projects/drafts');
    const added = createFolder('archive');
    const getAllLoadedFiles = jest.fn()
      .mockReturnValueOnce([visible, moved])
      .mockImplementationOnce(() => { throw new Error('Vault unavailable'); })
      .mockReturnValueOnce([visible, moved, added]);
    const cache = new VaultFolderCache({ vault: { getAllLoadedFiles } } as any);

    expect(cache.getFolders()).toEqual([visible, moved]);
    moved.path = 'projects/.private/drafts';
    cache.markDirty();
    expect(cache.getFolders()).toEqual([visible]);
    expect(cache.getFolders()).toEqual([visible, added]);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(3);
  });

  it('keeps the folder snapshot on failure and retries on the next read', () => {
    const getAllLoadedFiles = jest.fn()
      .mockReturnValueOnce([createFolder('src')])
      .mockImplementationOnce(() => { throw new Error('Vault error'); })
      .mockReturnValue([createFolder('docs')]);
    const cache = new VaultFolderCache({ vault: { getAllLoadedFiles } } as any);

    const initial = cache.getFolders();
    cache.markDirty();
    expect(cache.getFolders()).toBe(initial);
    const refreshed = cache.getFolders();
    expect(refreshed.map(folder => folder.path)).toEqual(['docs']);
    expect(cache.getFolders()).toBe(refreshed);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(3);
  });

  it('does not reload repeatedly when vault has no visible folders', () => {
    const getAllLoadedFiles = jest.fn(() => []);
    const app = {
      vault: { getAllLoadedFiles },
    } as any;
    const cache = new VaultFolderCache(app);

    expect(cache.getFolders()).toEqual([]);
    expect(cache.getFolders()).toEqual([]);

    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
  });

  it('marks background initialization as attempted after failure', () => {
    jest.useFakeTimers();
    const getAllLoadedFiles = jest.fn<TFolder[], []>(() => {
      throw new Error('Vault error');
    });
    const app = {
      vault: { getAllLoadedFiles },
    } as any;
    const cache = new VaultFolderCache(app);

    cache.initializeInBackground();
    cache.initializeInBackground();
    jest.runOnlyPendingTimers();
    cache.initializeInBackground();
    jest.runOnlyPendingTimers();

    expect(getAllLoadedFiles).toHaveBeenCalledTimes(1);
    getAllLoadedFiles.mockReturnValue([]);
    expect(cache.getFolders()).toEqual([]);
    expect(cache.getFolders()).toEqual([]);
    expect(getAllLoadedFiles).toHaveBeenCalledTimes(2);
  });
});
