import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { hasOpenHandles } from './testSelection.mjs';

const require = createRequire(import.meta.url);
const targets = process.argv.slice(2);
if (!targets.length) {
  targets.push('tests/unit/core/process/|tests/unit/features/chat/(sessions|execution)/|tests/unit/providers/acp/|tests/unit/app/settings/');
}
// Jest can report leaked resources with a successful status. Bound the child and fail on its diagnostics.
const storage = path.join(os.tmpdir(), 'claudian-handles-' + process.pid);
const result = spawnSync(process.execPath, [
  '--localstorage-file=' + storage,
  require.resolve('jest/bin/jest'), '--runInBand', '--detectOpenHandles', '--forceExit', '--no-color', ...targets,
], { cwd: path.resolve(import.meta.dirname, '..'), timeout: 300000, killSignal: 'SIGKILL',
  encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
rmSync(storage, { force: true });
if (result.error) throw result.error;
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = hasOpenHandles(result.stderr + result.stdout) ? 1 : result.status ?? 1;
