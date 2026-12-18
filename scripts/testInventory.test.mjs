import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { globSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('Jest discovers every TypeScript suite on disk exactly once', () => {
  const cwd = path.resolve(import.meta.dirname, '..');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, [
    'scripts/run-jest.js', '--listTests', '--runInBand', '--json',
  ], { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  const listed = JSON.parse(output).map(file => path.relative(cwd, file));
  const expected = new Set(globSync('tests/**/*.test.{ts,tsx}', { cwd }));
  const found = new Set(listed);
  assert.ok(expected.size, 'Empty test inventory');
  assert.deepEqual([...expected.difference(found)], [], 'Suites missing from Jest');
  assert.deepEqual([...found.difference(expected)], [], 'Unexpected Jest suites');
  assert.equal(listed.length, found.size, 'A suite belongs to multiple Jest projects');
});
