import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { findClaudeCLIPath } from '@/providers/claude/cli/findClaudeCLIPath';

const describeOnUnix = process.platform === 'win32' ? describe.skip : describe;

describeOnUnix('Claude CLI executable permissions', () => {
  it('skips a non-executable file shadowing a runnable Claude CLI', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'claude-path-'));
    try {
      const dirs = ['first', 'second'].map(name => path.join(root, name));
      for (const dir of dirs) {
        mkdirSync(dir);
        writeFileSync(path.join(dir, 'claude'), '', { mode: 0o644 });
      }
      const executable = path.join(dirs[1], 'claude');
      chmodSync(executable, 0o755);
      expect(findClaudeCLIPath(dirs.join(path.delimiter))).toBe(executable);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
