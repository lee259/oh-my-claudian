import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { readWorkflowOutput } from '@/providers/antigravity/history/AntigravityCommandOutput';
import { loadAntigravityHistory } from '@/providers/antigravity/history/AntigravityHistoryStore';

function bytes(field: number, value: string | Buffer): Buffer {
  const data = Buffer.from(value);
  const key = field * 8 + 2;
  return Buffer.concat([Buffer.from(key < 128 ? [key, data.length] : [(key & 127) | 128, key >> 7, data.length]), data]);
}

it('replays rewritten arguments only for the matching native call and keeps the notice on fallback', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-hook-'));
  try {
    const logs = path.join(root, 'brain', 'session', '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    mkdirSync(path.join(root, 'conversations'));
    const notice = 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: Path.\n\n';
    const steps = [
      { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', args: { Path: 'a.md' } }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: `${notice}BBB`, created_at: new Date(11000) },
    ];
    writeFileSync(path.join(logs, 'transcript_full.jsonl'), steps.map(step => JSON.stringify(step)).join('\n'));
    const read = async (end?: number) => (await loadAntigravityHistory(root, 'session', end))[0].toolCalls![0];
    const original = await read();
    expect(original).toMatchObject({ input: { file_path: 'a.md' }, result: `${notice}BBB` });
    const db = new DatabaseSync(path.join(root, 'conversations', 'session.db'));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
      const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?)');
      insert.run(1, 15, 3, null, bytes(20, bytes(7, bytes(1, 'a'))));
      const rewrite = (id: string, args: string) => insert.run(2, 132, 3, Buffer.concat([
        bytes(1, Buffer.from([8, 11])), bytes(4, Buffer.concat([bytes(1, id), bytes(2, 'read_file')])),
        bytes(29, bytes(3, args)),
      ]), null);
      rewrite('b', '{"Path":"b.md"}');
      expect(await read()).toEqual(original);
      rewrite('a', 'invalid');
      expect(await read()).toEqual(original);
      rewrite('a', '{"Path":"b.md"}');
      expect(await read(3)).toEqual(original);
      expect(await read()).toMatchObject({
        input: { Path: 'b.md', file_path: 'b.md' },
        providerPayload: { rawInput: { Path: 'b.md' } },
        result: 'BBB',
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['run_command', 'run_workflow'])('replays final %s output only for a matching call outside inherited history', async name => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-command-'));
  try {
    const logs = path.join(root, 'brain', 'session', '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    mkdirSync(path.join(root, 'conversations'));
    const launch = 'Tool is running as a background task';
    const steps = [
      { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }, { name }] },
      { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Read result' },
      { step_index: 3, type: 'GENERIC', status: 'RUNNING', content: launch, created_at: new Date(11000) },
    ];
    writeFileSync(path.join(logs, 'transcript_full.jsonl'), steps.map(step => JSON.stringify(step)).join('\n'));
    const read = async (end?: number) => (await loadAntigravityHistory(root, 'session', end))[0].toolCalls![1];
    const db = new DatabaseSync(path.join(root, 'conversations', 'session.db'));
    try {
      db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB)');
      const insert = db.prepare('INSERT OR REPLACE INTO steps VALUES (?,?,?,?,?)');
      insert.run(1, 15, 3, null, bytes(20, Buffer.concat([bytes(7, bytes(1, 'a')), bytes(7, bytes(1, 'b'))])));
      const settle = (id: string) => insert.run(3, 132, 3, Buffer.concat([
        bytes(1, Buffer.from([8, 11])), bytes(4, Buffer.concat([bytes(1, id), bytes(2, name)])),
      ]), bytes(140, bytes(2, bytes(1, name === 'run_workflow' ? 'Ready' : 'Command exited with code 0.\nCommand output:\nReady'))));
      settle('a');
      const original = await read();
      expect(original.result).not.toBe('Ready');
      settle('b');
      insert.run(0, 14, 3, null, null);
      expect(readWorkflowOutput(root, 'session', 'a')).toBeUndefined();
      expect(readWorkflowOutput(root, 'session', 'b')).toBe(name === 'run_workflow' ? 'Ready' : undefined);
      insert.run(4, 14, 3, null, null);
      expect(readWorkflowOutput(root, 'session', 'b')).toBeUndefined();
      expect(await read()).toMatchObject({ result: 'Ready', status: 'completed' });
      expect(await read(4)).toEqual(original);

      const repeated = [steps[0], steps[1], steps[1], steps[2]];
      writeFileSync(path.join(logs, 'transcript_full.jsonl'), repeated.map(step => JSON.stringify(step)).join('\n'));
      expect(await read()).toMatchObject({ result: 'Ready', status: 'completed' });
      expect(await read(4)).toEqual(original);

      const conflict = [steps[0], steps[1], { ...steps[1], content: 'Different result' }, steps[2]];
      writeFileSync(path.join(logs, 'transcript_full.jsonl'), conflict.map(step => JSON.stringify(step)).join('\n'));
      expect((await read()).result).not.toBe('Ready');

      const duplicate = [...steps, steps[2]];
      writeFileSync(path.join(logs, 'transcript_full.jsonl'), duplicate.map(step => JSON.stringify(step)).join('\n'));
      expect(await read()).toEqual(original);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
