import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function failures(report, root) {
  assert.equal(report.numRuntimeErrorTestSuites, 0, 'A suite crashed');
  assert.ok(report.testResults.length, 'No test suites ran');
  const failed = report.testResults.filter(suite => suite.status === 'failed');
  assert.equal(failed.length, report.numFailedTestSuites);
  const cases = failed.flatMap(suite => {
    const file = path.relative(root, suite.name).split(path.sep).join('/');
    const assertions = suite.assertionResults.filter(result => result.status === 'failed');
    assert.ok(assertions.length, 'Suite failed outside a test case in ' + file);
    return assertions.map(result => file + ' — ' + result.fullName);
  });
  assert.equal(cases.length, report.numFailedTests);
  return cases.sort();
}

export function regressions(baseline, current) {
  const remaining = [...baseline];
  return current.filter(name => {
    const index = remaining.indexOf(name);
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

function run(root, name) {
  const output = path.join(process.env.RUNNER_TEMP, name + '.json');
  const result = spawnSync(process.execPath, [
    'scripts/run-jest.js', '--maxWorkers=2', '--json', '--outputFile', output,
  ], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (![0, 1].includes(result.status)) throw new Error(`Unexpected Jest exit in ${root}: ${result.status}`);
  const failed = failures(JSON.parse(readFileSync(output, 'utf8')), root);
  assert.equal(result.status, failed.length ? 1 : 0, 'Unexpected test process exit');
  return failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.cwd();
  const current = run(root, 'windows-current');
  const baseline = current.length ? run(path.resolve('windows-reference'), 'windows-reference') : [];
  const added = regressions(baseline, current);
  const summary = [
    '## Windows full-suite comparison',
    `Current failures **${current.length}**. New failures **${added.length}**.`,
    ...current.map(name => '- ' + (added.includes(name) ? '**NEW** ' : '') + name),
  ].join('\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + '\n');
  if (current.length) console.warn(`::warning::Windows has ${current.length} failing tests, ${added.length} new. See the full job summary.`);
  assert.deepEqual(added, [], 'New Windows test failures');
}
