import { promisify } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import { deflateRaw, inflateRaw } from 'node:zlib';

import type { ChatMessage } from '@/core/types';

const compress = promisify(deflateRaw);
const expand = promisify(inflateRaw);

/** Only for in-process history that cannot be reconstructed from a provider read.
 * No files, external buffers or cross-version serialization are involved.
 */
export async function packTranscript(messages: readonly ChatMessage[]): Promise<Buffer> {
  return compress(serialize(messages));
}

export async function unpackTranscript(data: Buffer): Promise<ChatMessage[]> {
  return deserialize(await expand(data)) as ChatMessage[];
}
