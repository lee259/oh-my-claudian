import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Conversation } from '@/core/types';
import { HermesConversationHistoryService } from '@/providers/hermes/history/HermesConversationHistoryService';
import * as historyStore from '@/providers/hermes/history/HermesHistoryStore';

describe('Hermes persisted history', () => {
  it('recovers an older conversation model from its native session metadata', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-model-recovery-'));
    const db = path.join(home, 'state.db');
    const setup = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
      db.exec(\`CREATE TABLE sessions(id TEXT, model TEXT, model_config TEXT); INSERT INTO sessions VALUES ('s', 'org/model', '{"provider":"openrouter"}')\`); db.close();
    `, db], { encoding: 'utf8' });
    expect(setup.status).toBe(0);
    const conversation: Conversation = { id: 'c', providerId: 'hermes', sessionId: 's', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
    try {
      const service = new HermesConversationHistoryService();
      expect(service.hasConversationModelRecoverySource(conversation)).toBe(true);
      await expect(service.recoverConversationModelSelection(conversation, null, { environment: { HERMES_HOME: home } }))
        .resolves.toBe('hermes:openrouter:org/model');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it('changes the native revision only when the selected session transcript changes', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-revision-'));
    const db = path.join(home, 'state.db');
    const sql = (statement: string) => spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]);
      db.exec(process.argv[2]); db.close();
    `, db, statement], { encoding: 'utf8' });
    expect(sql("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, reasoning TEXT, reasoning_content TEXT, active INTEGER); INSERT INTO messages VALUES (1, 's', 'user', 'original', NULL, NULL, NULL, 1, NULL, NULL, 1)").status).toBe(0);
    const conversation: Conversation = { id: 'c', providerId: 'hermes', sessionId: 's', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
    const service = new HermesConversationHistoryService();
    const context = { environment: { HERMES_HOME: home } };
    const read = jest.spyOn(historyStore, 'loadHermesSessionMessages');
    try {
      const before = await service.readNativeHistoryRevision(conversation, null, context);
      expect(before).not.toBeNull();
      expect(await service.readNativeHistoryRevision(conversation, null, context)).toBe(before);
      expect(read).toHaveBeenCalledTimes(1);
      expect(sql("INSERT INTO messages VALUES (2, 'other', 'user', 'unrelated', NULL, NULL, NULL, 2, NULL, NULL, 1)").status).toBe(0);
      expect(await service.readNativeHistoryRevision(conversation, null, context)).toBe(before);
      expect(sql("UPDATE messages SET content = 'changed' WHERE id = 1").status).toBe(0);
      expect(await service.readNativeHistoryRevision(conversation, null, context)).not.toBe(before);
    } finally { read.mockRestore(); fs.rmSync(home, { recursive: true, force: true }); }
  });
  it('restores compacted native history without modifying it', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-compacted-history-'));
    const db = path.join(home, 'state.db');
    const setup = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, reasoning TEXT, reasoning_content TEXT, active INTEGER, compacted INTEGER)");
      const add = db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp, active, compacted) VALUES (?, ?, ?, ?, ?, ?, ?)');
      add.run(1, 's', 'user', 'old', 1, 0, 1);
      add.run(2, 's', 'assistant', 'old answer', 2, 0, 1);
      add.run(4, 's', 'user', '[CONTEXT COMPACTION — REFERENCE ONLY] summary\\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---', 4, 1, 0);
      add.run(5, 's', 'assistant', 'old answer', 2, 1, 0);
      add.run(6, 's', 'user', 'new', 6, 1, 0);
      db.close();
    `, db], { encoding: 'utf8' });
    expect(setup.status).toBe(0);
    const before = fs.readFileSync(db);
    try {
      const conversation: Conversation = { id: 'c', providerId: 'hermes', sessionId: 's', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
      await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null, { environment: { HERMES_HOME: home } });
      expect(conversation.messages.map(message => message.content)).toEqual(['old', 'old answer', 'new']);
      expect(fs.readFileSync(db)).toEqual(before);
      const rewind = spawnSync(process.execPath, ['-e', `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec("INSERT INTO messages (id, session_id, role, content, timestamp, active, compacted) VALUES (7, 's', 'user', 'rewound', 7, 0, 0)");
        db.close();
      `, db], { encoding: 'utf8' });
      expect(rewind.status).toBe(0);
      const reopened: Conversation = { ...conversation, messages: [] };
      await new HermesConversationHistoryService().hydrateConversationHistory(reopened, null, { environment: { HERMES_HOME: home } });
      expect(reopened.messages.map(message => message.content)).toEqual(['old answer', 'new']);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it('includes committed WAL content while leaving a live Hermes database untouched', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-live-wal-'));
    const db = path.join(home, 'state.db');
    const writer = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, reasoning TEXT, reasoning_content TEXT, active INTEGER); INSERT INTO messages VALUES (1, 'session-1', 'user', 'In WAL', NULL, NULL, NULL, 100, NULL, NULL, 1)");
      process.stdout.write('ready'); setInterval(() => {}, 1000);
    `, db], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => {
        writer.stdout.once('data', () => resolve());
        writer.once('error', reject);
        writer.once('exit', code => reject(new Error(`SQLite fixture exited: ${code}`)));
      });
      const beforeDatabase = fs.readFileSync(db);
      const beforeWal = fs.readFileSync(`${db}-wal`);
      const conversation: Conversation = { id: 'c', providerId: 'hermes', sessionId: 'session-1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
      await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null, { environment: { HERMES_HOME: home, PATH: process.env.PATH } });
      expect(conversation.messages[0]?.content).toBe('In WAL');
      expect(fs.readFileSync(db)).toEqual(beforeDatabase);
      expect(fs.readFileSync(`${db}-wal`)).toEqual(beforeWal);
    } finally {
      writer.kill();
      await new Promise<void>(resolve => writer.once('exit', () => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
  it('reads a closed WAL database without writing sidecar files into Hermes home', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-wal-history-'));
    const db = path.join(home, 'state.db');
    const setup = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, reasoning TEXT, reasoning_content TEXT, active INTEGER); INSERT INTO messages VALUES (1, 'session-1', 'user', 'Persisted', NULL, NULL, NULL, 100, NULL, NULL, 1)");
      db.close();
    `, db], { encoding: 'utf8' });
    expect(setup.status).toBe(0);
    const before = fs.readFileSync(db);
    try {
      const conversation: Conversation = { id: 'c', providerId: 'hermes', sessionId: 'session-1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
      await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null, { environment: { HERMES_HOME: home, PATH: process.env.PATH } });
      expect(conversation.messages[0]?.content).toBe('Persisted');
      expect(fs.readFileSync(db)).toEqual(before);
      expect(fs.readdirSync(home)).toEqual(['state.db']);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
  it('reads only active messages from the matching native session without modifying the database', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-history-'));
    const db = path.join(home, 'state.db');
    const setup = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL, reasoning TEXT, reasoning_content TEXT, active INTEGER)");
      const add = db.prepare('INSERT INTO messages (id, session_id, role, content, timestamp, active) VALUES (?, ?, ?, ?, ?, ?)');
      add.run(1, 'session-1', 'user', 'First question', 100, 1);
      add.run(2, 'session-1', 'assistant', 'First answer', 101, 1);
      add.run(3, 'other', 'user', 'Unrelated', 102, 1);
      add.run(4, 'session-1', 'user', 'Deleted turn', 103, 0);
      db.close();
    `, db], { encoding: 'utf8' });
    expect(setup.status).toBe(0);
    const before = fs.readFileSync(db);
    const conversation: Conversation = { id: 'c1', providerId: 'hermes', sessionId: 'session-1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
    try {
      await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null, { environment: { HERMES_HOME: home } });
      expect(conversation.messages.map(message => [message.role, message.content, message.timestamp])).toEqual([
        ['user', 'First question', 100_000], ['assistant', 'First answer', 101_000],
      ]);
      expect(fs.readFileSync(db)).toEqual(before);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
