import { resolveAntigravityDatabasePath } from './AntigravityHistoryPaths';
import { timestamp } from './antigravityProtobuf';

export function readAntigravityCompletionTimes(
  root: string, sessionId: string, created: ReadonlyMap<number, number>,
): Map<number, number> {
  const times = new Map<number, number>();
  const file = resolveAntigravityDatabasePath(root, sessionId);
  if (!file || !created.size) return times;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      // agy 1.5.25: PLANNER_RESPONSE = 15, DONE = 3. Query only final replies in this segment.
      const query = db.prepare('SELECT metadata FROM steps WHERE idx = ? AND step_type = 15 AND status = 3');
      for (const [index, start] of created) {
        const bytes = query.get(index)?.metadata;
        if (!(bytes instanceof Uint8Array)) continue;
        const nativeStart = timestamp(bytes, 1);
        const end = timestamp(bytes, 8);
        // JSONL timestamps have second precision. Reject reused indices from a different snapshot.
        if (nativeStart !== undefined && end !== undefined && end >= nativeStart
          && Math.floor(nativeStart / 1000) === Math.floor(start / 1000)) times.set(index, end);
      }
    } finally {
      db.close();
    }
  } catch {
    // Native cleanup, older Electron builds and incompatible schemas still support JSONL replay.
  }
  return times;
}
