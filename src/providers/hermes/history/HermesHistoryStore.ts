import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ManagedCommandRunner } from '@/core/process/ManagedCommandRunner';
import type { ProviderHistoryPathContext } from '@/core/providers/types';
import { TOOL_EDIT, TOOL_WRITE } from '@/core/tools/toolNames';
import type { ChatMessage, ContentBlock, ImageAttachment, StructuredPatchHunk, ToolCallInfo, ToolDiffData } from '@/core/types';
import { countLineChanges, structuredPatchToDiffLines } from '@/utils/diff';

type Row = Record<string, unknown>;
interface SqliteModule {
  DatabaseSync: new (location: string, options: { readOnly: boolean }) => {
    close(): void;
    prepare(sql: string): { all(...args: string[]): Row[] };
  };
}
const QUERY_COLUMNS = 'id, role, hex(content) AS contentHex, tool_call_id, tool_calls, tool_name, timestamp, reasoning, reasoning_content';
const historyQuery = (hasCompacted: boolean): string => hasCompacted
  ? `SELECT ${QUERY_COLUMNS}, active, compacted, EXISTS (SELECT 1 FROM messages AS r WHERE r.session_id = messages.session_id AND r.active = 0 AND r.compacted = 0) AS hasRewind FROM messages WHERE session_id = ? AND (active = 1 OR compacted = 1) ORDER BY id`
  : `SELECT ${QUERY_COLUMNS} FROM messages WHERE session_id = ? AND active = 1 ORDER BY id`;

export async function loadHermesSessionMessages(sessionId: string, context?: ProviderHistoryPathContext): Promise<ChatMessage[]> {
  if (!/^[A-Za-z0-9_-]+$/u.test(sessionId)) throw new Error('Invalid Hermes session ID');
  const database = path.join(resolveHermesHome(context), 'state.db');
  if (!fs.existsSync(database)) throw new Error('Hermes history database was not found');
  const snapshotDirectory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'claudian-hermes-history-'));
  try {
    const snapshot = path.join(snapshotDirectory, 'state.db');
    await copyStableDatabase(database, snapshot);
    let rows: Row[] | null = null;
    try {
      const sqlite = typeof module.require === 'function' ? module.require('node:sqlite') as SqliteModule : null;
      if (sqlite?.DatabaseSync) {
        const db = new sqlite.DatabaseSync(snapshot, { readOnly: false });
        try {
          const columns = db.prepare('PRAGMA table_info(messages)').all();
          rows = db.prepare(historyQuery(columns.some(column => column.name === 'compacted'))).all(sessionId);
        } finally { db.close(); }
      }
    } catch { /* Fall back to the system sqlite3 reader. */ }
    if (!rows) {
      const runner = new ManagedCommandRunner();
      const options = { cwd: context?.vaultPath || process.cwd(), env: context?.environment ?? process.env, stdoutLimitBytes: 100 * 1024 * 1024, timeoutMs: 10000 };
      const schema = await runner.run({ command: 'sqlite3', args: ['-json', snapshot, 'PRAGMA table_info(messages)'], ...options });
      if (schema.exitCode !== 0 || schema.termination) throw new Error('Could not read Hermes history schema');
      let columns: Row[];
      try { columns = JSON.parse(schema.stdout) as Row[]; } catch { throw new Error('Could not decode Hermes history schema'); }
      if (!Array.isArray(columns)) throw new Error('Invalid Hermes history schema');
      const query = historyQuery(columns.some(column => column.name === 'compacted')).replace('?', `'${sessionId}'`);
      const result = await runner.run({ command: 'sqlite3', args: ['-json', snapshot, query], ...options });
      if (result.exitCode !== 0 || result.termination) throw new Error('Could not read Hermes history database');
      try { rows = result.stdout.trim() ? JSON.parse(result.stdout) as Row[] : []; }
      catch { throw new Error('Could not decode Hermes history database'); }
    }
    if (!Array.isArray(rows)) throw new Error('Invalid Hermes history database response');
    return projectHermesHistory(rows, sessionId);
  } finally {
    await fs.promises.rm(snapshotDirectory, { recursive: true, force: true });
  }
}

export async function hermesDatabaseSignature(database: string): Promise<readonly [string | null, string | null]> {
  const signature = async (file: string): Promise<string | null> => {
    try {
      const stat = await fs.promises.stat(file, { bigint: true });
      return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  };
  return Promise.all([signature(database), signature(`${database}-wal`)]);
}

export async function copyStableDatabase(database: string, snapshot: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await hermesDatabaseSignature(database);
    if (!before[0]) throw new Error('Hermes history database was not found');
    try {
      await fs.promises.copyFile(database, snapshot);
      if (before[1]) await fs.promises.copyFile(`${database}-wal`, `${snapshot}-wal`);
      else await fs.promises.rm(`${snapshot}-wal`, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    const after = await hermesDatabaseSignature(database);
    if (before[0] === after[0] && before[1] === after[1]) return;
  }
  throw new Error('Hermes history database changed while being copied');
}

export function resolveHermesHome(context?: ProviderHistoryPathContext): string {
  const env = context?.environment ?? process.env;
  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  const defaultRoot = context?.hostPlatform === 'win32'
    ? path.join(env.LOCALAPPDATA?.trim() || path.join(userHome, 'AppData', 'Local'), 'hermes')
    : path.join(userHome, '.hermes');
  const root = env.HERMES_HOME?.trim() || defaultRoot;
  if (path.basename(path.dirname(root)) === 'profiles' || env.HERMES_S6_SUPERVISED_CHILD) return root;
  try {
    const profile = fs.readFileSync(path.join(root, 'active_profile'), 'utf8').trim();
    if (profile && profile !== 'default' && /^[a-z0-9][a-z0-9_-]{0,63}$/u.test(profile)) return path.join(root, 'profiles', profile);
  } catch { /* Default profile. */ }
  return root;
}

export function projectHermesHistory(rows: Row[], sessionId: string): ChatMessage[] {
  rows = mergeCompactedRows(rows);
  const results = new Map<string, string>();
  const pending = new Map<string, string>();
  for (const row of rows) {
    if (row.role === 'assistant' && typeof row.id === 'number') {
      for (const [index, item] of parseArray(row.tool_calls).entries()) {
        if (isRecord(item) && typeof item.id === 'string' && item.id) pending.set(item.id, `${row.id}:${index}`);
      }
    } else if (row.role === 'tool' && typeof row.tool_call_id === 'string') {
      const key = pending.get(row.tool_call_id);
      if (key !== undefined) {
        results.set(key, contentText(row));
        pending.delete(row.tool_call_id);
      }
    }
  }
  const messages: ChatMessage[] = [];
  for (const row of rows) {
    if ((row.role !== 'user' && row.role !== 'assistant') || typeof row.id !== 'number') continue;
    const id = `${sessionId}-${row.role}-${row.id}`;
    const timestamp = typeof row.timestamp === 'number' && Number.isFinite(row.timestamp) ? Math.round(row.timestamp * 1000) : 0;
    const content = contentText(row);
    if (isHermesCompactionSummary(content)
      && parseArray(row.tool_calls).length === 0) continue;
    if (row.role === 'user') {
      const images = contentImages(row, id);
      messages.push({ id, userMessageId: id, role: 'user', content, timestamp, ...(images.length ? { images } : {}) });
      continue;
    }
    const blocks: ContentBlock[] = [];
    const reasoning = typeof row.reasoning_content === 'string' && row.reasoning_content ? row.reasoning_content : row.reasoning;
    if (typeof reasoning === 'string' && reasoning) blocks.push({ type: 'thinking', content: reasoning });
    if (content) blocks.push({ type: 'text', content });
    const calls: ToolCallInfo[] = [];
    for (const [index, item] of parseArray(row.tool_calls).entries()) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id || !isRecord(item.function)) continue;
      const name = typeof item.function.name === 'string' ? item.function.name : 'tool';
      const rawInput = parseObject(item.function.arguments);
      const result = results.get(`${row.id}:${index}`);
      const resultData = parseObject(result);
      blocks.push({ type: 'tool_use', toolId: item.id });
      const presentation = hermesHistoryToolPresentation(name, rawInput);
      const fileTool = hermesHistoryFileTool(name, rawInput, resultData);
      const status = hermesToolResultStatus(name, resultData);
      const diffData = fileTool === TOOL_EDIT && status === 'completed' && typeof rawInput.path === 'string'
        ? hermesHistoryPatchDiff(rawInput.path, resultData) : undefined;
      calls.push({ id: item.id, name: fileTool ?? name, input: fileTool ? { file_path: rawInput.path } : rawInput, status,
        ...(presentation ? { presentation } : {}),
        ...(diffData ? { diffData } : {}),
        ...(result !== undefined ? { result } : {}), providerPayload: { rawName: name, rawInput } });
    }
    if (blocks.length) messages.push({ id, assistantMessageId: id, role: 'assistant', content, timestamp, contentBlocks: blocks, ...(calls.length ? { toolCalls: calls } : {}) });
  }
  return messages;
}
function mergeCompactedRows(rows: Row[]): Row[] {
  // Native rewind does not mark the corresponding archived copies. If any
  // rewind occurred, replay only live rows rather than resurrecting old turns.
  if (rows.some(row => row.hasRewind === 1)) return rows.filter(row => row.active === 1);
  if (!rows.some(row => row.compacted === 1)) return rows;
  const merged: Row[] = [];
  let segment: Row[] = [];
  let afterSummary = false;
  const key = (row: Row): string => JSON.stringify([
    row.role, row.contentHex ?? row.content, typeof row.timestamp === 'number' ? row.timestamp : row.id, row.tool_call_id, row.tool_calls,
    row.tool_name, row.reasoning, row.reasoning_content,
  ]);
  const flush = (): void => {
    let overlap = 0;
    if (afterSummary && segment.length) {
      const pattern = segment.map(key);
      const prefix = new Array<number>(pattern.length).fill(0);
      for (let index = 1, matched = 0; index < pattern.length; index++) {
        while (matched && pattern[index] !== pattern[matched]) matched = prefix[matched - 1];
        if (pattern[index] === pattern[matched]) matched++;
        prefix[index] = matched;
      }
      for (const row of merged) {
        const item = key(row);
        while (overlap && (overlap === pattern.length || item !== pattern[overlap])) overlap = prefix[overlap - 1];
        if (item === pattern[overlap]) overlap++;
      }
    }
    merged.push(...segment.slice(overlap));
    segment = [];
  };
  for (const row of rows) {
    if ((row.role === 'user' || row.role === 'assistant') && isHermesCompactionSummary(contentText(row))
      && parseArray(row.tool_calls).length === 0) {
      flush();
      afterSummary = true;
    } else segment.push(row);
  }
  flush();
  return merged;
}
export function isHermesCompactionSummary(content: string): boolean {
  return content.startsWith('[CONTEXT COMPACTION — REFERENCE ONLY]')
    && content.includes('--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---');
}
function hermesHistoryFileTool(name: string, input: Row, result: Row): typeof TOOL_EDIT | typeof TOOL_WRITE | undefined {
  if (typeof input.path !== 'string' || !input.path) return undefined;
  if (name === 'write_file') return TOOL_WRITE;
  if (name !== 'patch' || (input.mode !== undefined && input.mode !== 'replace')) return undefined;
  const requestedPath = input.path.trim();
  if (!requestedPath || requestedPath === '?') return undefined;
  if ([result.files_modified, result.files_created, result.files_deleted].flatMap(parseArray).length > 1) return undefined;
  return TOOL_EDIT;
}

function hermesHistoryPatchDiff(requestedPath: string, result: Row): ToolDiffData | undefined {
  const { diff, files_modified: modified, resolved_path: resolvedPath } = result;
  if (typeof diff !== 'string' || !diff) return undefined;
  const modifiedPath: unknown = Array.isArray(modified) && modified.length === 1 ? modified[0] : undefined;
  if (modified !== undefined && (typeof modifiedPath !== 'string' || !modifiedPath.trim())) return undefined;
  if (resolvedPath !== undefined && (typeof resolvedPath !== 'string' || !resolvedPath.trim() || (modifiedPath !== undefined && resolvedPath !== modifiedPath))) return undefined;
  if ([result.files_created, result.files_deleted].some(value => value !== undefined && (!Array.isArray(value) || value.length > 0))) return undefined;
  const filePath = resolvedPath ?? (typeof modifiedPath === 'string' ? modifiedPath : requestedPath);
  if (path.isAbsolute(requestedPath) && path.normalize(requestedPath) !== path.normalize(filePath)) return undefined;

  const rows = diff.split(/\r?\n/u);
  if (rows[0] !== `--- a/${filePath}` || rows[1] !== `+++ b/${filePath}`) return undefined;
  if (rows.at(-1) === '') rows.pop();

  const hunks: StructuredPatchHunk[] = [];
  let index = 2;
  while (index < rows.length) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/u.exec(rows[index++]);
    if (!header) return undefined;
    const [, oldStartText, oldLinesText = '1', newStartText, newLinesText = '1'] = header;
    const oldStart = Number(oldStartText);
    const newStart = Number(newStartText);
    const oldLines = Number(oldLinesText);
    const newLines = Number(newLinesText);
    if (!Number.isSafeInteger(oldStart + oldLines) || !Number.isSafeInteger(newStart + newLines)
      || (oldLines > 0 && oldStart === 0) || (newLines > 0 && newStart === 0)) return undefined;

    // Hermes joins difflib output directly. Missing newlines can collapse two
    // source rows into one, so a hunk must account for both declared ranges.
    const lines: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    while (oldCount < oldLines || newCount < newLines) {
      const line = rows[index++];
      if (!line || !/^[ +-]/u.test(line)) return undefined;
      if (line[0] !== '+') oldCount++;
      if (line[0] !== '-') newCount++;
      if (oldCount > oldLines || newCount > newLines) return undefined;
      lines.push(line);
    }
    hunks.push({ oldStart, oldLines, newStart, newLines, lines });
  }

  const diffLines = structuredPatchToDiffLines(hunks);
  const stats = countLineChanges(diffLines);
  return stats.added || stats.removed ? { filePath, diffLines, stats } : undefined;
}

function hermesToolResultStatus(name: string, value: Row): ToolCallInfo['status'] {
  if (typeof value.error === 'string' && value.error.trim()) {
    return value.error.startsWith('Edit approval denied by ACP client;') ? 'blocked' : 'error';
  }
  if (value.success === false) return 'error';
  if (name === 'terminal' && typeof value.exit_code === 'number') return value.exit_code === 0 ? 'completed' : 'error';
  if (value.success === true || (name === 'read_file' && (typeof value.content === 'string' || (value.status === 'unchanged' && value.dedup === true)))
    || (name === 'write_file' && typeof value.bytes_written === 'number')) return 'completed';
  return 'unknown';
}
function decodedContent(row: Row): unknown {
  let value = typeof row.contentHex === 'string' ? Buffer.from(row.contentHex, 'hex').toString('utf8') : row.content;
  if (typeof value === 'string' && value.startsWith('\0json:')) { try { value = JSON.parse(value.slice(6)) as unknown; } catch { return ''; } }
  return value;
}
function contentText(row: Row): string {
  const value = decodedContent(row);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(part => isRecord(part) && typeof part.text === 'string' ? part.text : '').join('');
  return '';
}
function contentImages(row: Row, messageId: string): ImageAttachment[] {
  const value = decodedContent(row);
  if (!Array.isArray(value)) return [];
  const images: ImageAttachment[] = [];
  for (const part of value) {
    if (!isRecord(part) || part.type !== 'image_url') continue;
    const url = isRecord(part.image_url) ? part.image_url.url : part.image_url;
    if (typeof url !== 'string') continue;
    const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/u.exec(url);
    if (!match) continue;
    const mediaType = match[1] as ImageAttachment['mediaType'];
    images.push({ id: `${messageId}-image-${images.length}`, name: `image-${images.length + 1}`, mediaType,
      data: match[2], size: Buffer.from(match[2], 'base64').length, source: 'paste' });
  }
  return images;
}
function parseArray(value: unknown): unknown[] {
  if (typeof value === 'string') { try { value = JSON.parse(value) as unknown; } catch { return []; } }
  return Array.isArray(value) ? value : [];
}
function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') { try { value = JSON.parse(value) as unknown; } catch { return { raw: value }; } }
  return isRecord(value) ? value : {};
}
function isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }

function hermesHistoryToolPresentation(name: string, input: Record<string, unknown>): ToolCallInfo['presentation'] | undefined {
  const labels: Record<string, string> = { read_file: 'read', write_file: 'write', search_files: 'search', terminal: 'terminal' };
  const label = labels[name];
  if (!label) return undefined;
  const value = name === 'terminal' ? input.command : name === 'search_files' ? input.pattern : input.path;
  return { name: label, ...(typeof value === 'string' && value.trim() ? { summary: value.trim() } : {}) };
}
