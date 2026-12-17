import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { selectTests } from './testSelection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const base = process.argv[2] ?? 'fork/main';
const options = { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 };

function git(...args) {
  return execFileSync('git', args, options).split('\0').filter(Boolean);
}

function related(file) {
  const output = execFileSync(process.execPath, [
    'scripts/run-jest.js', '--runInBand', '--findRelatedTests', file, '--listTests', '--json',
  ], options);
  return JSON.parse(output).map(test => path.relative(root, test).split(path.sep).join('/'));
}

function affected() {
  try {
    const start = execFileSync('git', ['merge-base', '--', base, 'HEAD'], options).trim();
    const changes = new Set([
      ...git('diff', '--no-renames', '--name-only', '-z', start, '--'),
      ...git('ls-files', '--others', '--exclude-standard', '-z'),
    ]);
    return selectTests([...changes], file => existsSync(path.resolve(root, file)), related);
  } catch (error) {
    console.warn('Cannot determine affected suites.', error.message);
    return null;
  }
}

const selected = affected();
console.log(selected ? `Running ${selected.length} affected suites and engineering checks.` : 'Running the full suite.');
const result = spawnSync(process.execPath, [
  'scripts/run-tests.js', ...(selected ? ['--runTestsByPath', ...selected] : []),
], { cwd: root, stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
