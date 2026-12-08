import type * as fs from 'node:fs/promises';

import type { SDKNativeMessage } from './sdkHistoryTypes';

/** Reads only the requested tail and tolerates an unfinished final JSONL record. */
export async function* readSDKRecordsBackwards(file: fs.FileHandle): AsyncGenerator<SDKNativeMessage> {
  let position = (await file.stat()).size;
  let fragments: Buffer[] = [];
  let atEnd = true;
  let allowIncompleteLine = false;
  const parse = (line: string): SDKNativeMessage | undefined => {
    if (!line) return undefined;
    const mayBeIncomplete = allowIncompleteLine;
    allowIncompleteLine = false;
    try {
      return JSON.parse(line) as SDKNativeMessage;
    } catch (error) {
      if (!mayBeIncomplete) throw error;
      return undefined;
    }
  };
  while (position > 0) {
    const length = Math.min(position, 16 * 1024);
    position -= length;
    const chunk = Buffer.alloc(length);
    const { bytesRead } = await file.read(chunk, 0, length, position);
    if (bytesRead !== length) return;
    if (atEnd) {
      allowIncompleteLine = chunk.at(-1) !== 10;
      atEnd = false;
    }
    let end = chunk.length;
    for (let index = chunk.lastIndexOf(10, end - 1); index >= 0; index = chunk.lastIndexOf(10, end - 1)) {
      const line = Buffer.concat([chunk.subarray(index + 1, end), ...fragments.reverse()]).toString('utf8').trim();
      fragments = [];
      const record = parse(line);
      if (record) yield record;
      end = index;
      if (end === 0) break;
    }
    if (end > 0) fragments.push(chunk.subarray(0, end));
  }
  const line = Buffer.concat(fragments.reverse()).toString('utf8').trim();
  const record = parse(line);
  if (record) yield record;
}
