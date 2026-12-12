import * as path from 'node:path';

import { encodeVaultPathForSDK, getSDKSessionPath } from '@/providers/claude/history/sdkSessionPaths';

describe('Claude SDK project directory names', () => {
  const windows = process.platform === 'win32';
  const root = windows ? 'C:\\' : '/';
  const vault = root.padEnd(200, 'a');
  const prefix = (windows ? 'C--' : '-').padEnd(200, 'a');

  it('keeps the unshortened directory name at the 200-character boundary', () => {
    expect(encodeVaultPathForSDK(vault)).toBe(prefix);
  });

  it('locates long vault transcripts using the SDK hash of the original path', () => {
    const session = getSDKSessionPath(vault + 'vault.📔', 'session');
    expect(path.basename(path.dirname(session))).toBe(prefix + (windows ? '-bqegq9' : '-6zqxr9'));
    expect(encodeVaultPathForSDK(vault + 'vault_📔')).toBe(prefix + (windows ? '-bqdge8' : '-6zry3a'));
  });
});
