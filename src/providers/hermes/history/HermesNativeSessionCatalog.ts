import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { ManagedCommandRunner } from '@/core/process/ManagedCommandRunner';
import type { ProviderHistoryPathContext } from '@/core/providers/types';
import type { AcpListSessionsResponse } from '@/providers/acp/types';

import { encodeHermesModelId } from '../models';
import { copyStableDatabase, resolveHermesHome } from './HermesHistoryStore';

export interface HermesNativeSession {
  sessionId: string;
  selectedModel?: string;
  title?: string;
  updatedAt?: string;
}

export function projectHermesSessionModels(rows: readonly Record<string, unknown>[]): Map<string, string> {
  const models = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.id !== 'string' || typeof row.model !== 'string' || !row.model.trim() || typeof row.model_config !== 'string') continue;
    try {
      const config: unknown = JSON.parse(row.model_config);
      if (!config || typeof config !== 'object' || !('provider' in config) || typeof config.provider !== 'string' || !config.provider.trim()) continue;
      models.set(row.id, encodeHermesModelId(`${config.provider.trim().toLowerCase()}:${row.model.trim()}`));
    } catch { /* Old or malformed session metadata cannot reliably identify the provider. */ }
  }
  return models;
}

export async function loadHermesSessionModels(ids: readonly string[], context: ProviderHistoryPathContext, signal?: AbortSignal): Promise<Map<string, string>> {
  const valid = [...new Set(ids.filter(id => /^[A-Za-z0-9_-]+$/u.test(id)))];
  if (!valid.length) return new Map();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-hermes-model-history-'));
  try {
    signal?.throwIfAborted();
    const snapshot = path.join(directory, 'state.db');
    await copyStableDatabase(path.join(resolveHermesHome(context), 'state.db'), snapshot);
    signal?.throwIfAborted();
    const query = `SELECT id, model, model_config FROM sessions WHERE id IN (${valid.map(id => `'${id}'`).join(',')})`;
    let rows: unknown;
    try {
      const sqlite = typeof module.require === 'function' ? module.require('node:sqlite') as {
        DatabaseSync: new (file: string, options: { readOnly: boolean }) => {
          prepare(sql: string): { all(): unknown[] }; close(): void;
        };
      } : null;
      if (sqlite?.DatabaseSync) {
        const db = new sqlite.DatabaseSync(snapshot, { readOnly: false });
        try { rows = db.prepare(query).all(); } finally { db.close(); }
      }
    } catch { /* Fall back to the system sqlite3 reader. */ }
    if (!rows) {
      const runner = new ManagedCommandRunner();
      const result = await runner.run({ command: 'sqlite3', args: ['-json', snapshot, query], cwd: context.vaultPath || process.cwd(),
        env: context.environment, signal, timeoutMs: 10000, stdoutLimitBytes: 10 * 1024 * 1024 });
      signal?.throwIfAborted();
      if (result.exitCode !== 0 || result.termination) throw new Error('Could not read Hermes session models');
      rows = result.stdout.trim() ? JSON.parse(result.stdout) : [];
    }
    if (!Array.isArray(rows)) throw new Error('Invalid Hermes session model metadata');
    return projectHermesSessionModels(rows.filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && !Array.isArray(row)));
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

interface SessionListKernel {
  connect(): Promise<void>;
  dispose(): Promise<void>;
  listSessions(request: { cwd: string; cursor?: string }): Promise<AcpListSessionsResponse>;
}

/** List native sessions without opening or altering a session. */
export async function listHermesNativeSessions(kernel: SessionListKernel, cwd: string, signal?: AbortSignal): Promise<HermesNativeSession[]> {
  const sessions = new Map<string, HermesNativeSession>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    signal?.throwIfAborted();
    await kernel.connect();
    do {
      signal?.throwIfAborted();
      const page = await kernel.listSessions({ cwd, ...(cursor ? { cursor } : {}) });
      signal?.throwIfAborted();
      if (!Array.isArray(page.sessions)) throw new Error('Invalid Hermes session list');
      for (const item of page.sessions) {
        if (!item || typeof item !== 'object' || typeof item.sessionId !== 'string'
          || !/^[A-Za-z0-9_-]+$/u.test(item.sessionId) || sessions.has(item.sessionId)) continue;
        sessions.set(item.sessionId, { sessionId: item.sessionId,
          ...(typeof item.title === 'string' && item.title.trim() ? { title: item.title.trim() } : {}),
          ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}) });
      }
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && (cursors.has(cursor) || cursors.size >= 100)) throw new Error('Invalid Hermes session cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return [...sessions.values()];
  } finally { await kernel.dispose(); }
}
