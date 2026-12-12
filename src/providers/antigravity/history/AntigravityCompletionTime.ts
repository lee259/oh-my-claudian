import { resolveAntigravityDatabasePath } from './AntigravityHistoryPaths';

// Read only the protobuf fields used by agy timestamps. Unknown wire formats
// and truncated values leave the transcript's time intact.
function field(bytes: Uint8Array, number: number): number | Uint8Array | undefined {
  let offset = 0;
  function varint(): number {
    let value = 0;
    for (let shift = 0; shift < 64 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return Number.isSafeInteger(value) ? value : NaN;
    }
    return NaN;
  }

  while (offset < bytes.length) {
    const tag = varint();
    const match = Math.floor(tag / 8) === number;
    switch (tag % 8) {
      case 0: {
        const value = varint();
        if (!Number.isFinite(value)) return undefined;
        if (match) return value;
        break;
      }
      case 2: {
        const length = varint();
        if (!(length <= bytes.length - offset)) return undefined;
        if (match) return bytes.subarray(offset, offset + length);
        offset += length;
        break;
      }
      case 1: offset += 8; break;
      case 5: offset += 4; break;
      default: return undefined;
    }
  }
  return undefined;
}

function timestamp(metadata: Uint8Array, key: 1 | 8): number | undefined {
  const bytes = field(metadata, key);
  if (!(bytes instanceof Uint8Array)) return undefined;
  const seconds = field(bytes, 1);
  const nanos = field(bytes, 2) ?? 0;
  if (typeof seconds !== 'number' || typeof nanos !== 'number' || nanos >= 1e9) return undefined;
  const ms = seconds * 1000 + Math.floor(nanos / 1e6);
  return Number.isSafeInteger(ms) ? ms : undefined;
}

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
