import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { resolveObsidianPluginPath } from './obsidianPluginPath.mjs';

test('resolves the development plugin folder from the manifest id', () => {
  assert.equal(
    resolveObsidianPluginPath('/vault', { id: ' oh-my-claudian ' }),
    join('/vault', '.obsidian', 'plugins', 'oh-my-claudian'),
  );
});
