import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { verifyMutation } from './mutationResults.mjs';

const repo = 'app/conversations/ConversationRepository';
const registry = 'features/chat/sessions/ConversationRuntimeRegistry';
const drafts = 'core/bootstrap/ComposerDraftStorage';
const workspace = 'core/providers/ProviderInitializationBoundary';
const refresh = 'core/providers/metadata/CatalogRefreshCoordinator';

// Each change must be observable through its designated public behavior.
const mutations = [
  [repo, 'this.titleGenerations.get(current) !== token', 'false', 'stale title', 'rejects a late completion after a same-text manual rename'],
  [repo, '!mutableFields.has(key)', 'false', 'immutable fields', 'rejects the entire patch containing id'],
  ['app/conversations/ConversationWriteQueue', 'await this.persistenceQueues.get(conversationId);', 'return;', 'early flush', 'drains the latest write'],
  [registry, 'candidates.length - options.limit', 'candidates.length', 'idle capacity', 'retains the three most recently detached'],
  [registry, 'this.detached.get(runtime) === stamp', 'true', 'stale retirement', 'cancels an in-flight release'],
  [registry, 'if (stopped || !runtime.hasWork)', 'if (true)', 'unsafe final save', 'does not publish an unsettled turn'],
  [registry, 'await Promise.all([\n      cleanup.run', 'await Promise.race([\n      cleanup.run', 'early unregister', 'drains both input stores'],
  [drafts, 'this.unread.has(path) ?', 'false ?', 'draft overwrite', 'keeps malformed bytes intact'],
  [drafts, "reason === 'move'", 'false', 'draft transfer', 'moves only the edited recovery draft'],
  [workspace, 'this.owner && this.owner !== plugin', 'false', 'workspace ownership', 'fences both pending and ready services'],
  [workspace, 'await candidate?.dispose?.();', 'void candidate;', 'failed initialization cleanup', 'disposes a failed transition candidate'],
  [refresh, 'this.revision++;', 'void this.revision;', 'late catalog publication', 'invalidates publication on cancellation'],
  [refresh, 'await Promise.allSettled(pending);', 'void pending;', 'incomplete drain', 'drains every outstanding probe'],
  ['core/providers/ProviderRegistry', 'owners.length === 1', 'owners.length > 0', 'ambiguous routing', 'requires one available owner'],
  ['core/providers/ProviderSettingsCoordinator', '!model || providerId === owner', 'true', 'title takeover', 'does not let claude startup projection claim'],
  ['core/providers/createProviderWorkerHost', 'if (target !== id) return Promise.reject', 'if (false) return Promise.reject', 'worker privilege', 'restricts execution to a detached'],
];

const suiteOverrides = new Map([
  [repo, repo + '.persistence'],
  [workspace, 'core/providers/ProviderWorkspaceRegistry'],
  ['core/providers/ProviderRegistry', 'core/providers/modelRouting'],
]);
const suiteFor = module => 'tests/unit/' + (suiteOverrides.get(module) ?? module) + '.test.ts';
const suites = [...new Set(mutations.map(([module]) => suiteFor(module)))];

mkdirSync('.context', { recursive: true });
const cwd = mkdtempSync(path.resolve('.context/mutation-'));
function check(paths) {
  const report = path.join(cwd, 'report.json');
  rmSync(report, { force: true });
  const run = spawnSync(process.execPath, [path.resolve('scripts/run-jest.js'),
    '--runInBand', '--json', '--outputFile', report, '--runTestsByPath', ...paths,
  ], { cwd, encoding: 'utf8', timeout: 90000 });
  if (run.error || ![0, 1].includes(run.status) || !existsSync(report)) throw run.error ?? new Error(run.stderr);
  const result = JSON.parse(readFileSync(report, 'utf8'));
  if (result.numRuntimeErrorTestSuites || result.numTotalTestSuites !== paths.length ||
      (result.numFailedTests === 0) !== (run.status === 0)) throw new Error(run.stderr);
  return result;
}

try {
  symlinkSync(path.resolve('node_modules'), path.join(cwd, 'node_modules'), 'junction');
  for (const name of ['src', 'tests', 'jest.config.js', 'tsconfig.json', 'tsconfig.jest.json', 'package.json', 'manifest.json']) {
    cpSync(name, path.join(cwd, name), { recursive: true });
  }
  const baseline = check(suites);
  if (!baseline.success || !baseline.numPassedTests) throw new Error('Unmutated tests must pass');
  console.log('Baseline:', baseline.numPassedTests, 'passing tests across', suites.length, 'suites');
  for (const [module, before, after, label, witness] of mutations) {
    const suite = suiteFor(module);
    const control = baseline.testResults.find(test => test.name.replaceAll('\\', '/').endsWith('/' + suite));
    const file = path.join(cwd, 'src', module + '.ts');
    const original = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
    if (original.split(before).length !== 2) throw new Error('Stale mutation: ' + label);
    writeFileSync(file, original.replace(before, after));
    const [result] = check([suite]).testResults;
    writeFileSync(file, original);
    if (!control || control.name !== result.name) throw new Error('Wrong test suite: ' + suite);
    console.log(label + ' detected by ' + verifyMutation(control, result, witness));
  }
} finally {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
}
