import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { parse } from 'yaml';

const workflow = name => parse(readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8'));
const ci = workflow('ci');
const release = workflow('release');
const files = ['main.js', 'manifest.json', 'styles.css'];

test('release consumes the full reusable CI result after validating the production bundle', () => {
  assert.ok(ci.on.workflow_call);
  assert.equal(release.jobs.verify.uses, './.github/workflows/ci.yml');
  const steps = ci.jobs.build.steps;
  const check = steps.findIndex(step => step.run?.includes('check:performance'));
  const upload = steps.findIndex(step => step.uses?.startsWith('actions/upload-artifact@'));
  assert.ok(check >= 0 && upload > check);
  assert.deepEqual(steps[upload].with.path.trim().split('\n'), files);
  assert.equal(steps[upload].with['if-no-files-found'], 'error');
});

test('PR rehearsal and tag publishing share verified downloads and never rebuild', () => {
  const publish = release.jobs.release;
  assert.equal(publish.if, "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')");
  assert.ok(Object.hasOwn(ci.on, 'pull_request'));
  assert.deepEqual(Object.keys(release.on), ['push']);
  assert.equal(release.jobs.verify.with.candidate, true);
  assert.equal(publish.needs, 'verify');
  assert.equal(ci.jobs.rehearse.if, "github.event_name == 'pull_request'");
  assert.equal(ci.permissions.contents, 'read');
  assert.deepEqual(ci.jobs.rehearse.needs, ['build', 'audit', 'lockfile', 'windows-provider-runtime']);
  assert.deepEqual(ci.jobs.build.needs, ['lint', 'typecheck', 'test']);
  const upload = ci.jobs.build.steps.find(step => step.id === 'bundle');
  assert.equal(upload.if, "inputs.candidate || github.event_name == 'pull_request'");
  assert.equal(upload.if, ci.jobs.build.steps.find(step => step.id === 'digest').if);
  for (const [job, producer] of [[ci.jobs.rehearse, 'build'], [publish, 'verify']]) {
    const stage = job.steps.find(step => step.uses === './.github/actions/stage-release');
    assert.equal(stage.with.id, '${{ needs.' + producer + '.outputs.id }}');
    assert.equal(stage.with.checksum, '${{ needs.' + producer + '.outputs.checksum }}');
    assert.doesNotMatch(JSON.stringify(job.steps), /pnpm|npm run build/);
  }
  const attest = publish.steps.find(step => step.uses?.startsWith('actions/attest@'));
  const publishFiles = publish.steps.at(-1).with.files;
  assert.deepEqual(attest.with['subject-path'].trim().split('\n'), files);
  assert.deepEqual(publishFiles.trim().split('\n'), files);
});

// The staging action runs on Ubuntu. Execute its actual verification step.
test('staging rejects modified, missing or unexpected files', { skip: process.platform === 'win32' }, t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const action = parse(readFileSync(new URL('../.github/actions/stage-release/action.yml', import.meta.url), 'utf8'));
  const script = action.runs.steps.at(-1).run;
  const sha = value => createHash('sha256').update(value).digest('hex');
  const contents = ['module.exports = {};', '{}', 'body {}'];
  const expected = sha(files.map((file, index) => sha(contents[index]) + '  ' + file + '\n').join(''));
  writeFileSync(path.join(dir, 'manifest.json'), '{}');
  const stage = changes => {
    const candidate = path.join(dir, '.candidate');
    rmSync(candidate, { recursive: true, force: true });
    mkdirSync(candidate);
    files.forEach((file, index) => writeFileSync(path.join(candidate, file), contents[index]));
    changes(candidate);
    return spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      cwd: dir, env: { ...process.env, EXPECTED: expected },
    }).status;
  };
  assert.equal(stage(() => {}), 0);
  assert.equal(stage(root => writeFileSync(path.join(root, 'main.js'), 'void 0;')), 1);
  assert.equal(stage(root => rmSync(path.join(root, 'styles.css'))), 1);
  assert.equal(stage(root => writeFileSync(path.join(root, 'extra'), '')), 1);
});

test('native PR checks share a suite and scheduled and manual runs retain the complete matrix', () => {
  const platform = workflow('platform-regression');
  assert.ok(platform.on.pull_request.paths.includes('src/core/process/**'));
  assert.ok(Object.hasOwn(platform.on, 'workflow_dispatch') && platform.on.schedule.length);
  const full = platform.jobs.regression;
  assert.equal(full.if, "github.event_name != 'pull_request'");
  assert.deepEqual(full.strategy.matrix.os, ['windows-latest', 'macos-latest']);
  assert.equal(full.strategy['fail-fast'], false);
  for (const command of ['test ', 'typecheck', 'check:open-handles', 'build', 'check:performance']) {
    assert.ok(full.steps.some(step => step.run?.startsWith('pnpm run ' + command)));
  }
  const mac = platform.jobs['macos-native'];
  assert.equal(mac.if, "github.event_name == 'pull_request'");
  assert.equal(mac['runs-on'], 'macos-latest');
  for (const job of [mac, ci.jobs['windows-provider-runtime']]) {
    assert.equal(job['timeout-minutes'], 15);
    assert.ok(job.steps.some(step => step.run === 'pnpm run test:native'));
  }
});

test('release and CI actions use immutable external references', () => {
  const stage = parse(readFileSync(new URL('../.github/actions/stage-release/action.yml', import.meta.url), 'utf8'));
  const setup = parse(readFileSync(new URL('../.github/actions/setup-project/action.yml', import.meta.url), 'utf8'));
  const steps = [ci, release, workflow('platform-regression')].flatMap(config =>
    Object.values(config.jobs).flatMap(job => job.steps ?? []));
  for (const { uses } of [...steps, ...stage.runs.steps, ...setup.runs.steps]) {
    if (uses && !uses.startsWith('./')) assert.match(uses, /@[a-f0-9]{40}$/);
  }
});
