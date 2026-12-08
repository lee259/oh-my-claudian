import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { findClaudePromptParent } from '@/providers/claude/history/ClaudeRewindAnchor';
import { getSDKSessionPath } from '@/providers/claude/history/sdkSessionPaths';

const vaultPath = '/vault';
const sessionId = 'rewind-session';
const prompt = { type: 'user', uuid: 'target', parentUuid: 'parent', message: { content: 'Try again' } };
const parent = { type: 'assistant', uuid: 'parent', parentUuid: null };

async function findAnchor(records: readonly object[], trailing = '') {
  const configDir = await mkdtemp(path.join(tmpdir(), 'claude-rewind-test-'));
  const context = { environment: { CLAUDE_CONFIG_DIR: configDir } };
  try {
    const sessionPath = getSDKSessionPath(vaultPath, sessionId, context);
    await mkdir(path.dirname(sessionPath), { recursive: true });
    await writeFile(sessionPath, records.map(record => JSON.stringify(record) + '\n').join('') + trailing);
    return await findClaudePromptParent(vaultPath, sessionId, 'target', context);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
}

describe('findClaudePromptParent', () => {
  it('finds an admitted queued prompt by its original ID and tolerates an in-flight trailing write', async () => {
    await expect(findAnchor([
      parent,
      {
        type: 'attachment',
        uuid: 'queued-attachment',
        parentUuid: 'parent',
        attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: 'target', prompt: '中文'.repeat(8_200) },
      },
      { ...prompt, isSidechain: true, parentUuid: null },
    ], '{"type":"assi')).resolves.toBe('parent');
  });

  it('only starts fresh at an explicit root prompt', async () => {
    await expect(findAnchor([{ ...prompt, parentUuid: null }])).resolves.toBeNull();
    const { parentUuid: _, ...linkless } = prompt;
    await expect(findAnchor([linkless])).resolves.toBeUndefined();
  });

  it.each([
    ['a missing parent', [prompt]],
    ['a progress parent', [{ ...parent, type: 'progress' }, prompt]],
    ['a previous compaction segment', [parent, prompt, { type: 'system', subtype: 'compact_boundary', uuid: 'compact', parentUuid: null }]],
    ['a tool-result entry', [parent, { ...prompt, toolUseResult: {} }]],
  ])('declines %s', async (_name, records) => {
    await expect(findAnchor(records)).resolves.toBeUndefined();
  });
});
