import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { nativeTestInventory } from './nativeTestSelection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const suites = nativeTestInventory(root);
if (!suites.length) throw new Error('Empty native test inventory');
const result = spawnSync(process.execPath, [
  'scripts/run-jest.js', '--maxWorkers=2', '--runTestsByPath', ...suites,
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
