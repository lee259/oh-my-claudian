import type { App, TFile } from 'obsidian';

import { VaultFileCache } from '@/shared/mention/VaultMentionCache';

describe('VaultFileCache', () => {
  let mockApp: App;
  let mockFiles: TFile[];

  beforeEach(() => {
    mockFiles = [
      { path: 'note1.md', name: 'note1.md' } as TFile,
      { path: 'note2.md', name: 'note2.md' } as TFile,
    ];

    mockApp = {
      vault: {
        getFiles: jest.fn().mockReturnValue(mockFiles),
      },
    } as any;
  });

  describe('getFiles', () => {
    it('reads each nested file timestamp once and ranks every ancestor by its newest descendant', () => {
      const times = [4, 12, 7, 15, 1];
      const readTime = jest.fn((index: number) => times[index]);
      const paths = ['A/a.md', 'A/B/C/one.md', 'A/B/C/two.md', 'A/D/E/other.md', 'A/B/note.md'];
      const files = paths.map((path, index) => ({
        path, stat: { get mtime() { return readTime(index); } },
      } as TFile));
      mockApp.vault.getFiles = jest.fn().mockReturnValue(files);
      const cache = new VaultFileCache(mockApp);
      expect(Object.fromEntries(cache.getFolderRecencies())).toEqual({
        A: 15, 'A/B': 12, 'A/B/C': 12, 'A/D': 15, 'A/D/E': 15,
      });
      expect(readTime).toHaveBeenCalledTimes(files.length);

      files.reverse();
      cache.markDirty();
      expect(Object.fromEntries(cache.getFolderRecencies())).toEqual({
        A: 15, 'A/B': 12, 'A/B/C': 12, 'A/D': 15, 'A/D/E': 15,
      });
    });

    it('reuses folder recency until invalidated and rebuilds from refreshed or stale files', () => {
      const file = { path: 'one/nested/a.md', stat: { mtime: 10 } } as TFile;
      mockApp.vault.getFiles = jest.fn().mockReturnValue([file]);
      const cache = new VaultFileCache(mockApp);
      const first = cache.getFolderRecencies();
      expect(first.get('one')).toBe(10);
      expect(first.get('one/nested')).toBe(10);
      expect(cache.getFolderRecencies()).toBe(first);
      file.path = 'two/a.md';
      file.stat.mtime = 20;
      cache.markDirty();
      const fail = () => { throw new Error('unavailable'); };
      const currentFile = { path: 'three/a.md', stat: { mtime: 30 } } as TFile;
      jest.mocked(mockApp.vault.getFiles)
        .mockImplementationOnce(fail)
        .mockImplementationOnce(fail)
        .mockReturnValue([currentFile]);
      const stale = cache.getFolderRecencies();
      expect(stale.get('one')).toBeUndefined();
      expect(stale.get('two')).toBe(20);
      expect(cache.getFolderRecencies()).toBe(stale);
      const refreshed = cache.getFolderRecencies();
      expect(refreshed.get('two')).toBeUndefined();
      expect(refreshed.get('three')).toBe(30);
      expect(refreshed).not.toBe(stale);
    });
    it('should return cached files on first call', () => {
      const cache = new VaultFileCache(mockApp);
      const files = cache.getFiles();

      expect(files).toEqual(mockFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });

    it('should return cached files on subsequent calls without re-fetching', () => {
      const cache = new VaultFileCache(mockApp);
      cache.getFiles();
      cache.getFiles();

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });

    it('should re-fetch when marked dirty', () => {
      const cache = new VaultFileCache(mockApp);
      cache.getFiles();
      cache.markDirty();
      cache.getFiles();

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(2);
    });

    it('should return the same array reference (no defensive copy)', () => {
      const cache = new VaultFileCache(mockApp);
      const files1 = cache.getFiles();
      const files2 = cache.getFiles();

      expect(files1).toBe(files2);
    });

    it('keeps the file snapshot on failure and retries on the next read', () => {
      const refreshedFiles = [{ path: 'renamed.md', name: 'renamed.md' } as TFile];
      const getFiles = jest.mocked(mockApp.vault.getFiles)
        .mockReturnValueOnce(mockFiles)
        .mockImplementationOnce(() => { throw new Error('Vault error'); })
        .mockReturnValue(refreshedFiles);
      const cache = new VaultFileCache(mockApp);

      const initial = cache.getFiles();
      cache.markDirty();
      expect(cache.getFiles()).toBe(initial);
      expect(cache.getFiles()).toBe(refreshedFiles);
      expect(cache.getFiles()).toBe(refreshedFiles);
      expect(getFiles).toHaveBeenCalledTimes(3);
    });

    it('should invoke onLoadError callback when getFiles fails', () => {
      const error = new Error('Vault error');
      mockApp.vault.getFiles = jest.fn(() => {
        throw error;
      });
      const onLoadError = jest.fn();

      const cache = new VaultFileCache(mockApp, { onLoadError });
      cache.getFiles();

      expect(onLoadError).toHaveBeenCalledWith(error);
    });

    it('should not reload repeatedly when vault has no files', () => {
      mockApp.vault.getFiles = jest.fn().mockReturnValue([]);
      const cache = new VaultFileCache(mockApp);

      expect(cache.getFiles()).toEqual([]);
      expect(cache.getFiles()).toEqual([]);

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });
  });

  describe('initializeInBackground', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each(['background', 'queued twice', 'foreground first'])('populates files once with %s initialization', ordering => {
      const cache = new VaultFileCache(mockApp);
      cache.initializeInBackground();

      expect(mockApp.vault.getFiles).not.toHaveBeenCalled();
      if (ordering === 'queued twice') cache.initializeInBackground();
      if (ordering === 'foreground first') cache.getFiles();

      jest.runAllTimers();

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });

    it('preserves a dirty foreground cache until the next read after queued initialization', () => {
      const cache = new VaultFileCache(mockApp);
      cache.initializeInBackground();
      expect(cache.getFiles()).toEqual(mockFiles);
      const changed = [{ path: 'new.md' } as TFile];
      jest.mocked(mockApp.vault.getFiles).mockReturnValue(changed);
      cache.markDirty();
      jest.runAllTimers();
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
      expect(cache.getFiles()).toEqual(changed);
      expect(cache.getFiles()).toEqual(changed);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(2);
    });

    it('should not re-initialize if already initialized', () => {
      const cache = new VaultFileCache(mockApp);
      cache.initializeInBackground();
      jest.runAllTimers();

      cache.initializeInBackground();
      jest.runAllTimers();

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });

    it('should handle errors gracefully', () => {
      mockApp.vault.getFiles = jest.fn(() => {
        throw new Error('Vault error');
      });

      const cache = new VaultFileCache(mockApp);
      cache.initializeInBackground();

      expect(() => jest.runAllTimers()).not.toThrow();
    });

    it('should invoke onLoadError callback when initialization fails', () => {
      const error = new Error('Vault error');
      mockApp.vault.getFiles = jest.fn(() => {
        throw error;
      });
      const onLoadError = jest.fn();

      const cache = new VaultFileCache(mockApp, { onLoadError });
      cache.initializeInBackground();
      jest.runAllTimers();

      expect(onLoadError).toHaveBeenCalledWith(error);
    });

    it('should mark initialization attempted even if loading fails', () => {
      mockApp.vault.getFiles = jest.fn(() => {
        throw new Error('Vault error');
      });

      const cache = new VaultFileCache(mockApp);
      cache.initializeInBackground();
      cache.initializeInBackground();
      jest.runOnlyPendingTimers();

      cache.initializeInBackground();
      jest.runOnlyPendingTimers();

      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
      jest.mocked(mockApp.vault.getFiles).mockReturnValue(mockFiles);
      expect(cache.getFiles()).toEqual(mockFiles);
      expect(cache.getFiles()).toEqual(mockFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(2);
    });

    it('should make cache available after initialization', () => {
      const cache = new VaultFileCache(mockApp);
      cache.initializeInBackground();
      jest.runAllTimers();

      const files = cache.getFiles();

      expect(files).toEqual(mockFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });
  });

  describe('markDirty', () => {
    it('should force re-fetch on next getFiles call', () => {
      const cache = new VaultFileCache(mockApp);
      cache.getFiles();

      const newFiles = [{ path: 'note3.md', name: 'note3.md' } as TFile];
      mockApp.vault.getFiles = jest.fn().mockReturnValue(newFiles);

      cache.markDirty();
      const files = cache.getFiles();

      expect(files).toEqual(newFiles);
      expect(mockApp.vault.getFiles).toHaveBeenCalledTimes(1);
    });
  });
});
