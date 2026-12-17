import assert from 'node:assert/strict';
import test from 'node:test';

import { failures, regressions } from './windowsRegression.mjs';

function report(names) {
  return {
    numFailedTests: names.length,
    numFailedTestSuites: 1,
    numRuntimeErrorTestSuites: 0,
    testResults: [{ name: 'tests/sample.test.ts', status: 'failed',
      assertionResults: names.map(fullName => ({ status: 'failed', fullName })) }],
  };
}

test('new failures are detected by suite and case even when counts are unchanged', () => {
  assert.deepEqual(regressions(['suite A', 'suite B'], ['suite B', 'suite C']), ['suite C']);
  assert.deepEqual(regressions(['suite A'], ['suite A', 'suite A']), ['suite A']);
  assert.deepEqual(regressions(['suite A'], []), []);
});

test('incomplete reports and crashed suites fail closed', () => {
  assert.throws(() => failures({}, process.cwd()));
  assert.throws(() => failures(report([]), process.cwd()));
  assert.throws(() => failures({ ...report(['a']), numRuntimeErrorTestSuites: 1 }, process.cwd()));
  assert.deepEqual(failures(report(['a']), process.cwd()), ['tests/sample.test.ts — a']);
});
