import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';

import { nativeTestInventory, selectNativeTests } from './nativeTestSelection.mjs';

const root = path.resolve(import.meta.dirname, '..');
const workflow = parse(readFileSync(path.join(root, '.github/workflows/platform-regression.yml'), 'utf8'));

test('discovers new native suites on both platforms without selecting unrelated UI tests', () => {
  const files = [
    'tests/unit/app/obsidian/NextFile.test.ts',
    'tests/integration/core/storage/Restore.test.ts',
    'tests/unit/providers/example/runtime/Launch.test.ts',
    'tests/unit/features/New.native.test.tsx',
    'tests/integration/providers/example/Agent.windows.test.ts',
  ];
  const candidates = [...files, ...files.map(file => file.replaceAll('/', '\\')),
    'tests/helpers/fixture.ts', 'tests/unit/features/Chat.test.ts', 'tests/unit/core/process/fixture.ts'];
  assert.deepEqual(selectNativeTests(candidates), files.sort());
});

test('native file and process tests run in the shared suite and trigger macOS PR checks', () => {
  const all = globSync('tests/{unit,integration}/**/*.test.{ts,tsx}', { cwd: root }).map(file => file.replaceAll('\\', '/'));
  const selected = nativeTestInventory(root);
  assert.ok(selected.includes('tests/unit/app/obsidian/VaultFileEdits.test.ts'));
  const direct = all.filter(file =>
    /\b(?:mkdtemp|symlink|link|spawn|execFile)(?:Sync)?\s*\(/.test(readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(direct.filter(file => !selected.includes(file)), [], 'Uncovered filesystem or process suites');
  const triggers = workflow.on.pull_request.paths;
  const missing = [...selected, 'src/app/obsidian/VaultFileEdits.ts', 'src/core/obsidian/FileEditVault.ts',
    'scripts/nativeTestSelection.mjs'].filter(file => !triggers.some(pattern => path.matchesGlob(file, pattern)));
  assert.deepEqual(missing, [], 'Missing macOS trigger paths');
});

test('manual and scheduled checks exercise full shuffled Jest with a reproducible seed', () => {
  const job = workflow.jobs.shuffle;
  assert.equal(job.if, "github.event_name != 'pull_request'");
  assert.ok(job.steps.some(step => step.run?.includes('pnpm run test:shuffle') && step.run.includes('--seed=')));
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts['test:shuffle'], /run-jest\.js --randomize --showSeed/);
});
