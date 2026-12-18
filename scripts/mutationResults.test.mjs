import assert from 'node:assert/strict';
import test from 'node:test';

import { verifyMutation } from './mutationResults.mjs';

function suite(...items) {
  return { assertionResults: items.map(([fullName, status, reason]) => ({
    fullName, status, failureMessages: reason ? [reason] : [],
  })) };
}
const baseline = suite(['expected', 'passed'], ['other', 'passed']);
const failure = ['expected', 'failed', 'expect(received).toBe(expected)'];

test('only the intended failure with unchanged test identities detects a mutation', () => {
  const result = suite(failure, ['other', 'passed']);
  assert.equal(verifyMutation(baseline, result, 'expected'), 'expected');
  assert.throws(() => verifyMutation(baseline, baseline, 'expected'), /survived/);
  assert.throws(() => verifyMutation(baseline, result, 'other'), /survived/);
  assert.throws(() => verifyMutation(baseline, result, 'absent'), /Missing/);
  assert.throws(() => verifyMutation(baseline, suite(failure, ['different', 'passed']), 'expected'), /selection/);
  assert.throws(() => verifyMutation(baseline, suite(failure, ['other', 'pending']), 'expected'), /selection/);
});

test('crashes, timeouts and empty failure reports cannot count as mutation detection', () => {
  for (const reason of ['Exceeded timeout of 5000 ms', 'A jest worker process was terminated', undefined]) {
    const result = suite(['expected', 'failed', reason], ['other', 'passed']);
    assert.throws(() => verifyMutation(baseline, result, 'expected'), /Unreliable/);
  }
});
