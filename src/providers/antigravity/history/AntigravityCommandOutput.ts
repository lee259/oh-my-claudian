import type { DatabaseSync } from 'node:sqlite';

import { isRecord } from '@/utils/frontmatter';

import { readAntigravityHookNotice } from '../normalization/antigravityToolNormalization';
import { resolveAntigravityDatabasePath } from './AntigravityHistoryPaths';
import type { AntigravityTranscript } from './AntigravityHistoryStore';
import { field, timestamp } from './antigravityProtobuf';

function nested(bytes: unknown, key: number, occurrence = 0): Uint8Array | undefined {
  if (!(bytes instanceof Uint8Array)) return undefined;
  const value = field(bytes, key, occurrence);
  return value instanceof Uint8Array ? value : undefined;
}

function text(bytes: unknown, key: number): string | undefined {
  const value = nested(bytes, key);
  return value && Buffer.from(value).toString('utf8');
}

export interface NativeToolResult {
  readonly call: NonNullable<AntigravityTranscript['steps'][number]['tool_calls']>[number];
  readonly output?: string;
  readonly rewritten?: Record<string, unknown>;
}

function rewrittenArguments(metadata: Uint8Array): Record<string, unknown> | undefined {
  const json = text(nested(metadata, 29), 3);
  if (!json) return undefined;
  try {
    const args: unknown = JSON.parse(json);
    return isRecord(args) ? args : undefined;
  } catch {
    return undefined;
  }
}

/** JSONL retains the original arguments and background launch even after agy updates SQLite. */
export function readNativeToolResults(
  root: string, sessionId: string, steps: AntigravityTranscript['steps'],
): Map<number, NativeToolResult> {
  const outputs = new Map<number, NativeToolResult>();
  const needsResult = (step: typeof steps[number]) => step.type === 'GENERIC'
    && (step.status === 'RUNNING' || readAntigravityHookNotice(step.error ?? step.content ?? ''));
  if (!steps.some(needsResult)) return outputs;
  // A repeated index makes the native result ambiguous even if one row matches its slot.
  const seen = new Set<number>();
  const duplicates = new Set<number>();
  for (const { step_index: index } of steps) {
    if (index === undefined) continue;
    if (seen.has(index)) duplicates.add(index);
    seen.add(index);
  }
  withStepDatabase(root, sessionId, db => {
    // agy 1.5.25: completed generic step (132), planner response (15), DONE (3).
    const result = db.prepare('SELECT metadata, step_payload FROM steps WHERE idx = ? AND step_type = 132 AND status = 3');
    const planner = db.prepare('SELECT step_payload FROM steps WHERE idx = ? AND step_type = 15 AND status = 3');
    let plan: typeof steps[number] | undefined;
    let ordinal = 0;
    for (const step of steps) {
      if (step.type !== 'GENERIC') {
        plan = step.type === 'PLANNER_RESPONSE' ? step : undefined;
        ordinal = 0;
        continue;
      }
      const slot = ordinal++;
      const index = step.step_index;
      const planned = plan?.tool_calls?.[slot];
      const name = planned?.name;
      if (!needsResult(step) || !name || !planned || !step.created_at || index === undefined || !Number.isSafeInteger(index)
        || plan?.step_index === undefined || plan.step_index + slot + 1 !== index
        || duplicates.has(index) || duplicates.has(plan.step_index)
        || (step.status === 'RUNNING' && name !== 'run_command' && name !== 'run_workflow')) continue;
      const row = result.get(index);
      const metadata = row?.metadata;
      if (!(metadata instanceof Uint8Array)) continue;
      const start = timestamp(metadata, 1);
      if (!start || Math.floor(start / 1000) !== Math.floor(Date.parse(step.created_at) / 1000)) continue;
      const call = nested(metadata, 4);
      const id = text(call, 1);
      if (!id || text(call, 2) !== name) continue;
      const payload = planner.get(plan.step_index)?.step_payload;
      if (text(nested(nested(payload, 20), 7, slot), 1) !== id) continue;
      const output = step.status === 'RUNNING' ? text(nested(nested(row?.step_payload, 140), 2), 1) : undefined;
      const rewritten = rewrittenArguments(metadata);
      if (output || rewritten) outputs.set(index, { call: planned, output, rewritten });
    }
  });
  return outputs;
}

function withStepDatabase<T>(root: string, sessionId: string, read: (db: DatabaseSync) => T): T | undefined {
  const file = resolveAntigravityDatabasePath(root, sessionId);
  if (!file) return undefined;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try { return read(db); } finally { db.close(); }
  } catch {
    // Older Electron versions and removed native sessions still support ordinary ACP updates.
    return undefined;
  }
}

/** agy stores completed checkpoints as type 23, status 3. Never cross the latest user input (14). */
export function hasAntigravityCheckpoint(root: string, sessionId: string, after: number, before: number): boolean {
  if (before <= after + 1) return false;
  return withStepDatabase(root, sessionId, db => !!db.prepare(`
    SELECT 1 FROM steps WHERE step_type = 23 AND status = 3 AND idx > ? AND idx < ?
    AND idx > (SELECT MAX(idx) FROM steps WHERE step_type = 14) LIMIT 1
  `).get(after, before)) ?? false;
}

export function readWorkflowOutput(root: string, sessionId: string, id: string): string | undefined {
  if (!id) return undefined;
  return withStepDatabase(root, sessionId, db => {
    const recent = db.prepare(`
      SELECT idx, metadata FROM steps WHERE step_type = 132 AND status = 3
      AND idx > (SELECT MAX(idx) FROM steps WHERE step_type = 14) ORDER BY idx DESC
    `);
    for (const row of recent.iterate()) {
      const call = nested(row.metadata, 4);
      if (text(call, 1) !== id || text(call, 2) !== 'run_workflow') continue;
      const payload = db.prepare('SELECT step_payload FROM steps WHERE idx = ?').get(row.idx)?.step_payload;
      return text(nested(nested(payload, 140), 2), 1);
    }
    return undefined;
  });
}
