import assert from 'node:assert/strict';
import test from 'node:test';
import { compare } from './baseline.mjs';

const sample = { enabledMs: 150, readyMs: 200, heapBytes: { before: 100, peak: 200 } };

test('desktop comparisons use the median and subtract the starting heap', () => {
  const result = compare([sample, { ...sample, readyMs: 5000 }, sample], [sample]);
  assert.equal(result.readyMs, 200);
  assert.equal(result.heapGrowth, 100);
  assert.deepEqual(result.warnings, []);
});

test('desktop comparisons flag sustained regressions and reject missing samples', () => {
  assert.throws(() => compare([], [sample]));
  assert.throws(() => compare([{}], [sample]));
  const slow = { enabledMs: 300, readyMs: 400, heapBytes: { before: 100, peak: 300 } };
  assert.deepEqual(compare([slow], [sample]).warnings, ['enabledMs', 'readyMs', 'heapGrowth']);
});
