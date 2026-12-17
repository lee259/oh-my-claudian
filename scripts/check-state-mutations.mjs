import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const repo = 'app/conversations/ConversationRepository';
const registry = 'features/chat/sessions/ConversationRuntimeRegistry';
const mutations = [
  [repo, 'this.titleGenerations.get(current) !== token', 'false', 'stale title'],
  [repo, '!mutableFields.has(key)', 'false', 'immutable fields'],
  ['app/conversations/ConversationWriteQueue', 'await this.persistenceQueues.get(conversationId);', 'return;', 'early flush'],
  [registry, 'candidates.length - options.limit', 'candidates.length', 'idle capacity'],
  [registry, 'this.detached.get(runtime) === stamp', 'true', 'stale retirement'],
];
const suites = [...new Set(mutations.map(([module]) =>
  'tests/unit/' + module + (module === repo ? '.persistence' : '') + '.test.ts'))];

mkdirSync('.context', { recursive: true });
const cwd = mkdtempSync(path.resolve('.context/mutation-'));
function check() {
  const report = path.join(cwd, 'report.json');
  rmSync(report, { force: true });
  const run = spawnSync(process.execPath, [path.resolve('scripts/run-jest.js'),
    '--runInBand', '--json', '--outputFile', report, '--runTestsByPath', ...suites,
  ], { cwd, encoding: 'utf8', timeout: 90000 });
  if (run.error || ![0, 1].includes(run.status)) throw run.error ?? new Error(run.stderr);
  const result = JSON.parse(readFileSync(report, 'utf8'));
  if (result.numRuntimeErrorTestSuites || result.numTotalTestSuites !== suites.length ||
      (result.numFailedTests === 0) !== (run.status === 0)) throw new Error(run.stderr);
  return result;
}

try {
  symlinkSync(path.resolve('node_modules'), path.join(cwd, 'node_modules'), 'junction');
  for (const name of ['src', 'tests', 'jest.config.js', 'tsconfig.json', 'tsconfig.jest.json', 'package.json', 'manifest.json']) {
    cpSync(name, path.join(cwd, name), { recursive: true });
  }
  const baseline = check();
  if (!baseline.success || !baseline.numPassedTests) throw new Error('Unmutated tests must pass');
  for (const [module, before, after, label] of mutations) {
    const file = path.join(cwd, 'src', module + '.ts');
    const original = readFileSync(file, 'utf8');
    if (original.split(before).length !== 2) throw new Error('Stale mutation: ' + label);
    writeFileSync(file, original.replace(before, after));
    const result = check();
    writeFileSync(file, original);
    if (result.numTotalTests !== baseline.numTotalTests || result.numPendingTests !== baseline.numPendingTests) {
      throw new Error('Mutation changed test selection: ' + label);
    }
    const failures = result.testResults.flatMap(suite =>
      suite.assertionResults.filter(item => item.status === 'failed'));
    if (!failures.length) throw new Error('Mutant survived: ' + label);
    console.log(label + ' detected by ' + failures[0].fullName);
  }
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
