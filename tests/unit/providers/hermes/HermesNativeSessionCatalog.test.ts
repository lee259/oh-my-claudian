import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { listHermesNativeSessions, loadHermesSessionModels, projectHermesSessionModels } from '@/providers/hermes/history/HermesNativeSessionCatalog';

describe('listHermesNativeSessions', () => {
  it('recovers model selections only when the stored provider and model are explicit', () => {
    const models = projectHermesSessionModels([
      { id: 'one', model: 'org/model', model_config: '{"provider":"openrouter"}' },
      { id: 'two', model: 'model', model_config: '{"cwd":"/vault"}' },
      { id: 'three', model: 'model', model_config: 'bad json' },
    ]);
    expect(models.get('one')).toBe('hermes:openrouter:org/model');
    expect(models.has('two')).toBe(false);
    expect(models.has('three')).toBe(false);
  });
  it('reads the selected models from a snapshot of the native database', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-session-model-test-'));
    try {
      const db = new DatabaseSync(path.join(home, 'state.db'));
      db.exec(`CREATE TABLE sessions(id TEXT, model TEXT, model_config TEXT); INSERT INTO sessions VALUES ('one', 'org/model', '{"provider":"openrouter"}');`);
      db.close();
      const models = await loadHermesSessionModels(['one', 'invalid\'id'], { environment: { ...process.env, HERMES_HOME: home } });
      expect([...models]).toEqual([['one', 'hermes:openrouter:org/model']]);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it('reads all pages, deduplicates sessions and disposes the connection', async () => {
    const kernel = {
      connect: jest.fn(), dispose: jest.fn(),
      listSessions: jest.fn()
        .mockResolvedValueOnce({ sessions: [{ sessionId: 'one', title: 'First', updatedAt: '2026-01-01T00:00:00Z' }], nextCursor: 'one' })
        .mockResolvedValueOnce({ sessions: [{ sessionId: 'one' }, { sessionId: 'two', title: 'Second' }], nextCursor: null }),
    };
    const result = await listHermesNativeSessions(kernel as never, '/vault');
    expect(result.map(item => item.sessionId)).toEqual(['one', 'two']);
    expect(kernel.listSessions).toHaveBeenNthCalledWith(2, { cwd: '/vault', cursor: 'one' });
    expect(kernel.dispose).toHaveBeenCalledTimes(1);
  });

  it('stops on an invalid cursor and closes the kernel on failure', async () => {
    const kernel = { connect: jest.fn(), dispose: jest.fn(), listSessions: jest.fn().mockResolvedValue({ sessions: [], nextCursor: 'same' }) };
    await expect(listHermesNativeSessions(kernel as never, '/vault')).rejects.toThrow();
    expect(kernel.dispose).toHaveBeenCalledTimes(1);
  });
  it('ignores malformed session entries without dropping valid sessions', async () => {
    const kernel = { connect: jest.fn(), dispose: jest.fn(), listSessions: jest.fn().mockResolvedValue({
      sessions: [null, 17, { sessionId: '../bad' }, { sessionId: 'good', title: 'Valid' }], nextCursor: null,
    }) };
    await expect(listHermesNativeSessions(kernel as never, '/vault')).resolves.toEqual([{ sessionId: 'good', title: 'Valid' }]);
  });
});
