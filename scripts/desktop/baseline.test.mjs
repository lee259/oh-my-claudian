import assert from 'node:assert/strict';
import test from 'node:test';
import { compare, compareMixed } from './baseline.mjs';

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

function mixed(final = 106) {
  return {
    done: true, histories: 12, turns: 100, before: 50,
    rounds: [100, 103, final].map(collected => ({
      peak: 130, retained: 6, evicted: 9, unloaded: 115, collected,
    })),
  };
}

test('mixed samples compare post-GC retention separately from transient heap usage', () => {
  const result = compareMixed([mixed(), mixed(107), mixed(500)], [mixed()]);
  assert.equal(result.retainedBytes, 57);
  assert.equal(result.reloadDelta, 7);
  assert.deepEqual(result.warnings, []);
  const regression = mixed(5 * 1024 * 1024);
  expectWarning(compareMixed([regression], [mixed()]), 'reloadDelta');
  expectWarning(compareMixed([regression], [mixed()]), 'retainedBytes');
});

function expectWarning(result, metric) {
  assert.ok(result.warnings.includes(metric), metric);
}

test('mixed samples reject missing rounds, invalid heap readings and mismatched workloads', () => {
  for (const change of [
    sample => sample.rounds.pop(),
    sample => { sample.rounds[0].collected = NaN; },
    sample => { sample.rounds[1].retained = 7; },
    sample => { sample.rounds[2].evicted = 0; },
    sample => { sample.turns = 10; },
    sample => { sample.done = false; },
  ]) {
    const invalid = mixed();
    change(invalid);
    assert.throws(() => compareMixed([invalid], [mixed()]));
  }
  assert.throws(() => compareMixed([], [mixed()]));
});
