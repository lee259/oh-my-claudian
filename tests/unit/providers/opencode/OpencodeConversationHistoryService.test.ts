import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Conversation } from '../../../../src/core/types';
import { OpencodeConversationHistoryService } from '../../../../src/providers/opencode/history/OpencodeConversationHistoryService';

describe('OpencodeConversationHistoryService', () => {
  let tmpRoot: string;
  const originalPlatform = process.platform;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'claudian-opencode-conversation-history-'));
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    rmSync(tmpRoot, { force: true, recursive: true });
  });

  it('preserves an untrusted legacy locator without substituting the current home database', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const sessionId = 'session-windows-migration';
    const legacyDatabasePath = path.join(tmpRoot, 'AppData', 'Roaming', 'opencode', 'opencode.db');
    const currentDatabasePath = path.join(tmpRoot, '.local', 'share', 'opencode', 'opencode.db');
    seedDatabase(legacyDatabasePath, sessionId, 'Legacy prompt');
    seedDatabase(currentDatabasePath, sessionId, 'Current prompt');
    const conversation = createConversation(sessionId, legacyDatabasePath);
    conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };

    await new OpencodeConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      {
        environment: {
          APPDATA: path.join(tmpRoot, 'AppData', 'Roaming'),
          HOME: tmpRoot,
          LOCALAPPDATA: path.join(tmpRoot, 'AppData', 'Local'),
        },
      },
    );

    expect(conversation.messages[0].id).toContain('opencode-hydration-error');
    expect(conversation.messages[0].content).not.toContain('Current prompt');
    expect(conversation.providerState).toEqual({
      databasePath: legacyDatabasePath,
      futureResumeCursor: { token: 'cursor-1' },
    });
  });

  it('does not substitute another database when the recorded trusted database is missing', async () => {
    const recorded = path.join(tmpRoot, 'xdg', 'opencode', 'old.db');
    const current = path.join(tmpRoot, 'xdg', 'opencode', 'opencode.db');
    seedDatabase(current, 'same-id', 'Wrong database');
    const conversation = createConversation('same-id', recorded);
    const service = new OpencodeConversationHistoryService();
    const context = { environment: { XDG_DATA_HOME: path.join(tmpRoot, 'xdg'), OPENCODE_DB: current } };
    await service.hydrateConversationHistory(conversation, null, context);
    expect(conversation.providerState?.databasePath).toBe(recorded);
    expect(conversation.messages[0].id).toContain('opencode-hydration-error');
    expect(conversation.messages.map(message => message.content)).not.toContain('Wrong database');
    await expect(service.recoverConversationModelSelection(conversation, null, context)).resolves.toBeNull();
    seedDatabase(recorded, 'same-id', 'Recovered original');
    await service.hydrateConversationHistory(conversation, null, context);
    expect(conversation.messages.map(message => message.content)).toEqual(['Recovered original']);
  });

  it('round-trips retired sources, joins them before live history, and isolates their checkpoints', async () => {
    const oldPath = path.join(tmpRoot, 'old.db');
    const newPath = path.join(tmpRoot, 'new.db');
    seedDatabase(oldPath, 'same-id', 'Old question');
    seedDatabase(newPath, 'same-id', 'New question');
    for (const databasePath of [oldPath, newPath]) {
      const db = new DatabaseSync(databasePath);
      db.prepare('insert into message values (?, ?, ?, ?)').run('same-answer', 'same-id', 2000,
        JSON.stringify({ role: 'assistant', providerID: 'anthropic', modelID: 'claude' }));
      db.prepare('insert into part values (?, ?, ?, ?)').run('answer-part', 'same-id', 'same-answer',
        JSON.stringify({ type: 'text', text: databasePath === oldPath ? 'Old answer' : 'New answer' }));
      db.close();
    }
    const service = new OpencodeConversationHistoryService();
    const conversation = createConversation('same-id', newPath);
    conversation.providerState = {
      databasePath: newPath, future: 'keep',
      historySources: [{ sessionId: 'same-id', databasePath: oldPath }],
    };
    const persisted = service.buildPersistedProviderState(conversation);
    const reopened: Conversation = { ...conversation, providerState: JSON.parse(JSON.stringify(persisted)), messages: [] };
    await service.hydrateConversationHistory(reopened, null);
    expect(reopened.messages.map(message => message.content)).toEqual(['Old question', 'Old answer', 'New question', 'New answer']);
    expect(new Set(reopened.messages.map(message => message.id)).size).toBe(4);
    expect(reopened.messages[1].assistantMessageId).toBeUndefined();
    expect(reopened.messages[3].assistantMessageId).toBe('same-answer');
    expect(reopened.providerState?.future).toBe('keep');
    await expect(service.recoverConversationModelSelection(reopened, null)).resolves.toBe('opencode:anthropic/claude');
  });

  it('does not consume replay intent when only the retired prefix has messages', async () => {
    const oldPath = path.join(tmpRoot, 'old.db');
    const livePath = path.join(tmpRoot, 'new.db');
    seedDatabase(oldPath, 'old', 'Original question');
    seedDatabase(livePath, 'placeholder', 'Other session');
    const db = new DatabaseSync(livePath);
    db.exec("CREATE TABLE session (id text); INSERT INTO session VALUES ('fresh');");
    db.close();
    const conversation = createConversation('fresh', livePath);
    conversation.providerState = { databasePath: livePath, nativeConversationContextEstablished: false,
      historySources: [{ sessionId: 'old', databasePath: oldPath }] };
    await new OpencodeConversationHistoryService().hydrateConversationHistory(conversation, null);
    expect(conversation.messages.map(message => message.content)).toEqual(['Original question']);
    expect(conversation.providerState.nativeConversationContextEstablished).toBe(false);
  });

  it('preserves malformed recovery metadata and blocks a silently partial projection', async () => {
    const dbPath = path.join(tmpRoot, 'live.db');
    seedDatabase(dbPath, 'live', 'Live question');
    const conversation = createConversation('live', dbPath);
    const malformed = [{ sessionId: 42, databasePath: dbPath }];
    conversation.providerState!.historySources = malformed;
    const service = new OpencodeConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages[0].id).toContain('opencode-hydration-error');
    expect(service.buildPersistedProviderState(conversation)?.historySources).toEqual(malformed);
  });

  it('keeps retired-only history readable without re-establishing a live binding', async () => {
    const databasePath = path.join(tmpRoot, 'retired.db');
    seedDatabase(databasePath, 'old', 'Old question');
    const conversation = createConversation('old', databasePath);
    conversation.sessionId = null;
    conversation.providerState = { nativeConversationContextEstablished: false,
      historySources: [{ sessionId: 'old', databasePath }] };
    const service = new OpencodeConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages.map(message => message.content)).toEqual(['Old question']);
    expect(service.resolveSessionIdForConversation(conversation)).toBeNull();
    expect(conversation.providerState.nativeConversationContextEstablished).toBe(false);
    expect(service.hasConversationModelRecoverySource(conversation)).toBe(true);
  });

  it('does not apply an async hydration after the live identity changes', async () => {
    const dbPath = path.join(tmpRoot, 'old.db');
    seedDatabase(dbPath, 'old', 'Old question');
    const conversation = createConversation('old', dbPath);
    const pending = new OpencodeConversationHistoryService().hydrateConversationHistory(conversation, null);
    conversation.sessionId = 'replacement';
    conversation.providerState = { sessionId: 'replacement' };
    conversation.messages = [{ id: 'new', role: 'user', content: 'New question', timestamp: 3000 }];
    await pending;
    expect(conversation.messages.map(message => message.content)).toEqual(['New question']);
  });

  it('inherits retired history without replacing the native v1 fork identity', async () => {
    const nativeVersion = 1;
    const dbPath = path.join(tmpRoot, 'fork.db');
    seedDatabase(dbPath, 'source', 'Current prompt');
    const forkSession = jest.fn().mockResolvedValue('child');
    const service = new OpencodeConversationHistoryService(forkSession);
    const historySources = [{ sessionId: 'retired', databasePath: dbPath, nativeVersion }];
    const state = await service.buildForkProviderState('source', 'checkpoint', {
      sessionId: 'source', databasePath: dbPath, nativeVersion, historySources, future: 'keep',
    }, tmpRoot);
    expect(state).toMatchObject({ sessionId: 'child', databasePath: dbPath, nativeVersion,
      historySources, future: 'keep', nativeConversationContextEstablished: true });
    expect(forkSession).toHaveBeenCalledWith(expect.objectContaining({ sourceSessionId: 'source', nativeVersion }));
  });

  it('does not fork into a substituted store when the recorded database disappears', async () => {
    const missing = path.join(tmpRoot, 'missing.db');
    const forkSession = jest.fn();
    await expect(new OpencodeConversationHistoryService(forkSession).buildForkProviderState(
      'old', 'checkpoint', { databasePath: missing }, tmpRoot,
    )).rejects.toThrow();
    expect(forkSession).not.toHaveBeenCalled();
  });

  it('persists a v2 branch locally and reopens its source only through the selected reply', async () => {
    const dbPath = path.join(tmpRoot, 'fork.db');
    const sourceId = 'source-session';
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE session_v2 (id text, fork_session_id text); CREATE TABLE session_message (id text, session_id text, type text, time_created integer, data text, seq integer);');
    db.prepare('INSERT INTO session_v2 (id) VALUES (?)').run(sourceId);
    const insert = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('prompt', sourceId, 'user', 1000, JSON.stringify({ text: 'Keep the question' }), 1);
    insert.run('selected', sourceId, 'assistant', 2000, JSON.stringify({ content: [{ type: 'text', text: 'Keep the reply' }] }), 2);
    insert.run('later', sourceId, 'user', 3000, JSON.stringify({ text: 'Exclude this later prompt' }), 3);
    db.close();

    const forkSession = jest.fn().mockResolvedValue('child-session');
    const service = new OpencodeConversationHistoryService(forkSession);
    const context = { environment: { HOME: tmpRoot, OPENCODE_DB: dbPath }, settings: {}, vaultPath: tmpRoot };
    const providerState = await service.buildForkProviderState(
      sourceId, 'selected', { sessionId: sourceId, databasePath: dbPath, nativeVersion: 2 }, tmpRoot, context,
    );
    expect(forkSession).not.toHaveBeenCalled();
    expect(providerState).not.toHaveProperty('sessionId');
    expect(providerState).toMatchObject({ databasePath: dbPath, nativeVersion: 2, forkSource: { sessionId: sourceId, resumeAt: 'selected' } });

    const pending = createConversation(sourceId, dbPath);
    pending.sessionId = null;
    pending.providerState = providerState;
    pending.providerState = JSON.parse(JSON.stringify(service.buildPersistedProviderState(pending)));
    expect(service.isPendingForkConversation(pending)).toBe(true);
    expect(service.resolveSessionIdForConversation(pending)).toBeNull();
    expect(service.resolveForkSourceSessionId(pending)).toBe(sourceId);
    await service.hydrateConversationHistory(pending, tmpRoot, context);
    expect(pending.messages.map(message => message.content)).toEqual(['Keep the question', 'Keep the reply']);
    expect(pending.sessionId).toBeNull();
    expect(forkSession).not.toHaveBeenCalled();
  });

  it('resolves an inherited reply to its native copy and rejects a later replacement', async () => {
    const dbPath = path.join(tmpRoot, 'lineage.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE session_v2 (id text, fork_session_id text);
        CREATE TABLE session_message (id text, session_id text, type text, time_created integer, data text, seq integer);
        INSERT INTO session_v2 VALUES ('source', NULL), ('child', 'source'), ('grandchild', 'child');
        INSERT INTO session_message VALUES
          ('ancestor-reply', 'source', 'assistant', 2000, '{}', 1),
          ('copied-reply', 'child', 'assistant', 2000, '{}', 1),
          ('copied-again', 'grandchild', 'assistant', 2000, '{}', 1);
      `);
      const service = new OpencodeConversationHistoryService();
      const build = () => service.buildForkProviderState('grandchild', 'ancestor-reply', {
        databasePath: dbPath, nativeVersion: 2,
      }, tmpRoot);
      await expect(build()).resolves.toMatchObject({
        forkSource: { sessionId: 'grandchild', resumeAt: 'copied-again' },
      });
      db.exec("UPDATE session_message SET time_created = 3000 WHERE id = 'copied-again'");
      await expect(build()).rejects.toThrow('OpenCode fork checkpoint not found');
    } finally {
      db.close();
    }
  });

  it('retries after a session-level hydration diagnostic', async () => {
    const dbPath = path.join(tmpRoot, 'opencode.db');
    const sessionId = 'session-retry';
    const conversation = createConversation(sessionId, dbPath);
    const service = new OpencodeConversationHistoryService();

    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        create table message (
          id text primary key,
          session_id text not null,
          time_created integer not null,
          data text not null
        );
      `);
      db.prepare('insert into message (id, session_id, time_created, data) values (?, ?, ?, ?)').run(
        'msg-user',
        sessionId,
        1_000,
        JSON.stringify({
          role: 'user',
          time: { created: 1_000 },
        }),
      );
    } finally {
      db.close();
    }

    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toHaveLength(1);
    expect(conversation.messages[0]).toMatchObject({
      id: 'opencode-hydration-error-session-session-retry',
      role: 'assistant',
    });

    const repairedDb = new DatabaseSync(dbPath);
    try {
      repairedDb.exec(`
        create table part (
          id text primary key,
          session_id text not null,
          message_id text not null,
          data text not null
        );
      `);
      repairedDb.prepare('insert into part (id, session_id, message_id, data) values (?, ?, ?, ?)').run(
        'part-user',
        sessionId,
        'msg-user',
        JSON.stringify({ text: 'Recovered prompt', type: 'text' }),
      );
    } finally {
      repairedDb.close();
    }

    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toEqual([
      {
        assistantMessageId: undefined,
        content: 'Recovered prompt',
        id: 'msg-user',
        role: 'user',
        timestamp: 1_000,
        userMessageId: 'msg-user',
      },
    ]);
  });

  it('recovers the last OpenCode model from native message metadata', async () => {
    const dbPath = path.join(tmpRoot, 'model-history.db');
    const sessionId = 'session-model';
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        create table message (
          id text primary key,
          session_id text not null,
          time_created integer not null,
          data text not null
        );
        create table part (
          id text primary key,
          session_id text not null,
          message_id text not null,
          data text not null
        );
      `);
      db.prepare('insert into message (id, session_id, time_created, data) values (?, ?, ?, ?)').run(
        'assistant-1',
        sessionId,
        1_000,
        JSON.stringify({
          modelID: 'gemini-3.5-flash',
          providerID: 'google',
          role: 'assistant',
        }),
      );
    } finally {
      db.close();
    }
    const conversation = createConversation(sessionId, dbPath);

    await expect(new OpencodeConversationHistoryService()
      .recoverConversationModelSelection?.(conversation, null))
      .resolves.toBe('opencode:google/gemini-3.5-flash');
  });

  it('preserves an out-of-root locator and reports unavailable history', async () => {
    const sessionId = 'session-trusted-path';
    const xdgDataHome = path.join(tmpRoot, 'xdg');
    const trustedPath = path.join(xdgDataHome, 'opencode', 'opencode.db');
    const outsidePath = path.join(tmpRoot, 'synced-device', 'opencode.db');
    seedDatabase(trustedPath, sessionId, 'Trusted prompt');
    seedDatabase(outsidePath, sessionId, 'Outside prompt');
    const conversation = createConversation(sessionId, outsidePath);
    conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };

    await new OpencodeConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: tmpRoot, XDG_DATA_HOME: xdgDataHome } },
    );

    expect(conversation.messages[0].id).toContain('opencode-hydration-error');
    expect(conversation.messages[0].content).not.toContain('Trusted prompt');
    expect(conversation.providerState).toEqual({
      databasePath: outsidePath,
      futureResumeCursor: { token: 'cursor-1' },
    });
  });

  it('sanitizes known fields while preserving unknown provider state', () => {
    const conversation = createConversation('session-1', '/tmp/opencode.db');
    conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };

    expect(
      new OpencodeConversationHistoryService().buildPersistedProviderState(conversation),
    ).toEqual({
      databasePath: '/tmp/opencode.db',
      futureResumeCursor: { token: 'cursor-1' },
    });
  });

  describe('resolveMissingConversationSession', () => {
    it('clears a confirmed stale resume ID while preserving provider-owned state', async () => {
      const conversation = createConversation('missing-session', '/tmp/opencode.db');
      conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };
      const service = new OpencodeConversationHistoryService();

      await expect(service.resolveMissingConversationSession(
        conversation,
        null,
        'missing-session',
      )).resolves.toBe('reset');

      expect(conversation.sessionId).toBeNull();
      expect(conversation.providerState).toEqual({
        historySources: [{ sessionId: 'missing-session', databasePath: '/tmp/opencode.db' }],
        futureResumeCursor: { token: 'cursor-1' },
        nativeConversationContextEstablished: false,
      });
    });

    it('preserves a newer resume ID when the failure identifies another session', async () => {
      const conversation = createConversation('current-session', '/tmp/opencode.db');
      conversation.providerState!.futureResumeCursor = { token: 'cursor-1' };
      const service = new OpencodeConversationHistoryService();

      await expect(service.resolveMissingConversationSession(
        conversation,
        null,
        'stale-session',
      )).resolves.toBe('preserve');

      expect(conversation.sessionId).toBe('current-session');
      expect(conversation.providerState).toEqual({
        databasePath: '/tmp/opencode.db',
        futureResumeCursor: { token: 'cursor-1' },
      });
    });
  });

  it('marks native context established when read-only hydration proves history exists', async () => {
    const dbPath = path.join(tmpRoot, 'opencode.db');
    seedDatabase(dbPath, 'session-established', 'Accepted prompt');
    const conversation = createConversation('session-established', dbPath);
    conversation.providerState = {
      ...conversation.providerState,
      futureResumeCursor: { token: 'cursor-1' },
      nativeConversationContextEstablished: false,
    };

    await new OpencodeConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
    );

    expect(conversation.providerState).toEqual({
      databasePath: dbPath,
      futureResumeCursor: { token: 'cursor-1' },
      nativeConversationContextEstablished: true,
    });
  });

  it('accepts an explicitly configured local database path', async () => {
    const sessionId = 'session-configured-path';
    const configuredPath = path.join(tmpRoot, 'custom', 'opencode-custom.db');
    seedDatabase(configuredPath, sessionId, 'Configured prompt');
    const conversation = createConversation(sessionId, configuredPath);

    await new OpencodeConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: tmpRoot, OPENCODE_DB: configuredPath } },
    );

    expect(conversation.messages.map(message => message.content)).toEqual(['Configured prompt']);
  });

  it('sanitizes an unbound database path before a session is assigned', async () => {
    const xdgDataHome = path.join(tmpRoot, 'xdg');
    const trustedPath = path.join(xdgDataHome, 'opencode', 'opencode.db');
    const outsidePath = path.join(tmpRoot, 'synced-device', 'opencode.db');
    seedDatabase(trustedPath, 'local-session', 'Trusted prompt');
    seedDatabase(outsidePath, 'remote-session', 'Outside prompt');
    const conversation = createConversation('remote-session', outsidePath);
    conversation.sessionId = null;

    await new OpencodeConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: tmpRoot, XDG_DATA_HOME: xdgDataHome } },
    );

    expect(conversation.providerState).toEqual({ databasePath: trustedPath });
  });
});

function seedDatabase(databasePath: string, sessionId: string, text: string): void {
  mkdirSync(path.dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec(`
      create table message (
        id text primary key,
        session_id text not null,
        time_created integer not null,
        data text not null
      );
      create table part (
        id text primary key,
        session_id text not null,
        message_id text not null,
        data text not null
      );
    `);
    db.prepare('insert into message (id, session_id, time_created, data) values (?, ?, ?, ?)').run(
      `message-${sessionId}`,
      sessionId,
      1_000,
      JSON.stringify({ role: 'user', time: { created: 1_000 } }),
    );
    db.prepare('insert into part (id, session_id, message_id, data) values (?, ?, ?, ?)').run(
      `part-${sessionId}`,
      sessionId,
      `message-${sessionId}`,
      JSON.stringify({ text, type: 'text' }),
    );
  } finally {
    db.close();
  }
}

function createConversation(sessionId: string, databasePath: string): Conversation {
  return {
    createdAt: 1,
    id: 'conv-opencode',
    messages: [],
    providerId: 'opencode',
    providerState: { databasePath },
    sessionId,
    title: 'OpenCode conversation',
    lastActivityAt: 1,
  };
}
