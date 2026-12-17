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
  for (const job of [release.jobs.rehearse, publish]) {
    assert.equal(job.needs, 'verify');
    const stage = job.steps.find(step => step.uses === './.github/actions/stage-release');
    assert.equal(stage.with.id, '${{ needs.verify.outputs.id }}');
    assert.equal(stage.with.checksum, '${{ needs.verify.outputs.checksum }}');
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
