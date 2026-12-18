import assert from 'node:assert/strict';
import test from 'node:test';

import { hasOpenHandles, selectTests } from './testSelection.mjs';

test('source changes include related tests and explicitly edited suites', () => {
  const paths = ['src/views/Message.tsx', 'tests/unit/core/State.test.ts'];
  assert.deepEqual(selectTests(paths, () => true, () => ['tests/unit/views/Message.test.ts']),
    ['tests/unit/core/State.test.ts', 'tests/unit/views/Message.test.ts']);
});

test('fall back to the full suite for shared configuration, missing paths and unmapped sources', () => {
  for (const paths of [['package.json'], ['tests/setupWindow.ts'], ['src/styles.css'], ['src/a.ts'], []]) {
    assert.equal(selectTests(paths, () => true, () => []), null);
  }
  assert.equal(selectTests(['src/deleted.ts'], () => false, () => ['stale']), null);
  assert.equal(selectTests(['src/a.ts', 'tests/unit/x.test.ts'], () => true, () => []), null);
});

test('recognize Jest handle diagnostics even when tests pass', () => {
  assert.equal(hasOpenHandles('Tests: 3 passed'), false);
  assert.ok(hasOpenHandles('Jest has detected the following 1 open handle potentially keeping Jest from exiting:'));
  assert.ok(hasOpenHandles('Jest has detected the following 2 open handles potentially keeping Jest from exiting:'));
});

test('explicit TSX suites participate in affected test selection', () => {
  const paths = ['tests/unit/Component.test.tsx', 'tests/integration/Panel.test.tsx'];
  assert.deepEqual(selectTests(paths, () => true, () => []), [...paths].sort());
});
