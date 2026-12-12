import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { loadAntigravityHistory } from '@/providers/antigravity/history/AntigravityHistoryStore';

it('uses only a matching completed native planner step and falls back to JSONL', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-time-'));
  try {
    const logs = path.join(root, 'brain', 'session', '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    mkdirSync(path.join(root, 'conversations'));
    const transcript = [
      { type: 'USER_INPUT', step_index: 0, created_at: new Date(10000), content: 'Question' },
      { type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 1, created_at: new Date(11000), content: 'Answer' },
    ];
    writeFileSync(path.join(logs, 'transcript_full.jsonl'), transcript.map(step => JSON.stringify(step)).join('\n'));
    const read = async () => (await loadAntigravityHistory(root, 'session'))[1];
    expect(await read()).toMatchObject({ completedAt: 11000, durationSeconds: 1 });

    const db = new DatabaseSync(path.join(root, 'conversations', 'session.db'));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)');
      // Timestamp fields 1 and 8 encode the creation and completion times in seconds.
      const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES (1,15,3,?)');
      insert.run(Buffer.from([10, 2, 8, 11, 66, 2, 8, 19]));
      expect(await read()).toMatchObject({ completedAt: 19000, durationSeconds: 9 });
      insert.run(Buffer.from([10, 2, 8, 12, 66, 2, 8, 20]));
      expect(await read()).toMatchObject({ completedAt: 11000, durationSeconds: 1 });
      insert.run(Buffer.from([10, 2, 8, 11, 66, 5, 8]));
      expect(await read()).toMatchObject({ completedAt: 11000, durationSeconds: 1 });
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
