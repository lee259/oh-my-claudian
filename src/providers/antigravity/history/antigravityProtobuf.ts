// Read only the protobuf fields used by agy history. Unknown wire formats
// and truncated values leave the transcript intact.
export function field(bytes: Uint8Array, number: number, occurrence = 0): number | Uint8Array | undefined {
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
    const match = Math.floor(tag / 8) === number && occurrence-- === 0;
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

export function timestamp(metadata: Uint8Array, key: 1 | 8): number | undefined {
  const bytes = field(metadata, key);
  if (!(bytes instanceof Uint8Array)) return undefined;
  const seconds = field(bytes, 1);
  const nanos = field(bytes, 2) ?? 0;
  if (typeof seconds !== 'number' || typeof nanos !== 'number' || nanos >= 1e9) return undefined;
  const ms = seconds * 1000 + Math.floor(nanos / 1e6);
  return Number.isSafeInteger(ms) ? ms : undefined;
}
