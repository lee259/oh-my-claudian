import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('the default runner discovers new nested checks and propagates failures', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'engineering checks '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  copyFileSync(new URL('./run-tests.js', import.meta.url), path.join(dir, 'run-tests.js'));
  writeFileSync(path.join(dir, 'run-jest.js'), '');
  mkdirSync(path.join(dir, 'nested'));
  const file = path.join(dir, 'nested', 'future.test.mjs');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = () => spawnSync(process.execPath, ['run-tests.js'], {
    cwd: dir, encoding: 'utf8', env,
  });
  assert.notEqual(run().status, 0);
  writeFileSync(file, 'console.log("discovered");');
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /discovered/);
  writeFileSync(file, 'throw Error("broken");');
  assert.notEqual(run().status, 0);
});
