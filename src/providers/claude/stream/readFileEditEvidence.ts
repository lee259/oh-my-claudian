import { type FileEditEvidence, MAX_EDIT_BYTES } from '@/core/obsidian/FileEditVault';
import type { SDKToolUseResult } from '@/core/types';

export function readFileEditEvidence(
  input: Record<string, unknown>, result: SDKToolUseResult,
): FileEditEvidence | null | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result) || result.userModified) return null;
  if (!('originalFile' in result)) return undefined;
  if (typeof result.originalFile !== 'string' || Buffer.byteLength(result.originalFile) > MAX_EDIT_BYTES
    || typeof result.filePath !== 'string' || result.oldString !== input.old_string
    || result.newString !== input.new_string || result.replaceAll !== (input.replace_all ?? false)
    || result.userModified !== false) return null;
  return { path: result.filePath, original: result.originalFile };
}
