import * as fs from 'node:fs/promises';

import type { ClaudeConfigDirContext } from '../config/ClaudeConfigDir';
import { isCanonicalSdkUserMessage, isQueuedPromptAttachment } from './sdkMessageParsing';
import { getSDKSessionPath } from './sdkSessionPaths';
import { readSDKRecordsBackwards } from './sdkSessionReverseReader';

/**
 * Resolve the native entry immediately before a prompt. Null means the first
 * prompt in the session. Undefined means there is no safe resume checkpoint.
 */
export async function findClaudePromptParent(
  vaultPath: string,
  sessionId: string,
  promptId: string,
  context: ClaudeConfigDirContext,
): Promise<string | null | undefined> {
  let file: fs.FileHandle;
  try {
    file = await fs.open(getSDKSessionPath(vaultPath, sessionId, context), 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    let parentUuid: string | undefined;
    for await (const record of readSDKRecordsBackwards(file)) {
      if (record.isSidechain || !record.uuid) continue;
      const isCompactionBoundary = record.type === 'system'
        && record.subtype === 'compact_boundary' && !record.parentUuid;
      if (parentUuid !== undefined) {
        if (record.uuid === parentUuid) {
          // A progress record cannot resume the full preceding turn.
          return (record.type as string) === 'progress' ? undefined : parentUuid;
        }
        if (isCompactionBoundary) return undefined;
        continue;
      }
      if (isCompactionBoundary) return undefined;
      const nativePromptId = isQueuedPromptAttachment(record) ? record.attachment?.source_uuid : record.uuid;
      if (nativePromptId !== promptId || !isCanonicalSdkUserMessage(record)) continue;
      if (record.parentUuid === null) return null;
      if (typeof record.parentUuid !== 'string' || !record.parentUuid) return undefined;
      parentUuid = record.parentUuid;
    }
    return undefined;
  } finally {
    await file.close();
  }
}
