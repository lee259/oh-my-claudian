import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import esbuild from 'esbuild';

import { packPlugin, splitOptions } from './singleFilePlugin.mjs';

async function fixture(t, files) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'claudian-pack-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) await writeFile(path.join(root, file), content);
  const built = await esbuild.build({
    absWorkingDir: root, entryPoints: ['main.ts'], bundle: true,
    platform: 'node', minify: true, target: 'es2022', ...splitOptions,
  });
  const { contents } = await packPlugin(built, root);
  const file = path.join(root, 'main.js');
  await writeFile(file, contents);
  return { contents, plugin: createRequire(file)(file), file };
}

test('one installed file defers optional modules and keeps live shared state and host imports', async t => {
  const { contents, plugin, file } = await fixture(t, {
    'main.ts': "export { state } from './state'; export const open = () => import('./lazy');",
    'state.ts': 'export const state = { runs: 0 };',
    'lazy.ts': `/*! Fixture license */
      import { state } from './state';
      state.runs++;
      export { state };
      export const title = '文档';
      export const nested = () => import('./nested');
      export const filename = __filename;
      export const node = require('node:path');`,
    'nested.ts': "export const result = 42;",
  });
  assert.ok(contents.includes('Fixture license'));
  assert.equal(plugin.state.runs, 0);
  const [a, b] = await Promise.all([plugin.open(), plugin.open()]);
  assert.equal(a.state, plugin.state);
  assert.equal(a.state, b.state);
  assert.equal(plugin.state.runs, 1);
  assert.equal(a.title, '文档');
  assert.equal(a.filename, file);
  assert.equal(a.node.basename(file), 'main.js');
  assert.equal((await b.nested()).result, 42);
});

test('retries a failed deferred initialization without exposing partial exports', async t => {
  const { plugin } = await fixture(t, {
    'main.ts': "export { state } from './state'; export const open = () => import('./lazy');",
    'state.ts': 'export const state = { runs: 0 };',
    'lazy.ts': "import { state } from './state'; if (++state.runs === 1) throw new Error('retry'); export const ok = true;",
  });
  await assert.rejects(plugin.open(), /retry/);
  assert.equal((await plugin.open()).ok, true);
});
