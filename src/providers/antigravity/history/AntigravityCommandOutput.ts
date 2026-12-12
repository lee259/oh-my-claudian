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

/** agy updates the SQLite result in place while JSONL retains the background launch. */
export function readCommandOutputs(
  root: string, sessionId: string, steps: AntigravityTranscript['steps'],
): Map<number, string> {
  const outputs = new Map<number, string>();
  const file = resolveAntigravityDatabasePath(root, sessionId);
  if (!file || !steps.some(step => step.type === 'GENERIC' && step.status === 'RUNNING')) return outputs;
  // A repeated index makes the native result ambiguous even if one row matches its slot.
  const seen = new Set<number>();
  const duplicates = new Set<number>();
  for (const { step_index: index } of steps) {
    if (index === undefined) continue;
    if (seen.has(index)) duplicates.add(index);
    seen.add(index);
  }
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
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
        if (step.status !== 'RUNNING' || !step.created_at || index === undefined || !Number.isSafeInteger(index)
          || plan?.step_index === undefined || plan.step_index + slot + 1 !== index
          || duplicates.has(index) || duplicates.has(plan.step_index)
          || plan.tool_calls?.[slot]?.name !== 'run_command') continue;
        const row = result.get(index);
        const metadata = row?.metadata;
        if (!(metadata instanceof Uint8Array)) continue;
        const start = timestamp(metadata, 1);
        if (!start || Math.floor(start / 1000) !== Math.floor(Date.parse(step.created_at) / 1000)) continue;
        const call = nested(metadata, 4);
        const id = text(call, 1);
        if (!id || text(call, 2) !== 'run_command') continue;
        const payload = planner.get(plan.step_index)?.step_payload;
        if (text(nested(nested(payload, 20), 7, slot), 1) !== id) continue;
        const output = text(nested(nested(row?.step_payload, 140), 2), 1);
        if (output) outputs.set(index, output);
      }
    } finally {
      db.close();
    }
  } catch {
    // JSONL remains readable without SQLite or after native cleanup.
  }
  return outputs;
}
