import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { resolveAntigravityRewind } from '@/providers/antigravity/execution/AntigravityRewind';

describe('Antigravity rewind boundaries', () => {
  let root: string;

  async function write(id: string, start: number, texts: string[]) {
    const dir = path.join(root, 'brain', id, '.system_generated', 'logs');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'transcript_full.jsonl'), texts.map((content, i) => JSON.stringify({
      content, status: 'DONE', type: i % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT', step_index: start + i,
    })).join('\n'));
  }

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-rewind-'));
    await write('parent', 0, ['One', 'First', 'Two', 'Second', 'Three', 'Third']);
  });

  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it('starts fresh only for the actual first prompt', async () => {
    expect(await resolveAntigravityRewind(root, 'parent', [], 'parent:0:user', undefined)).toEqual({ kind: 'fresh' });
    expect(await resolveAntigravityRewind(root, 'parent', [], 'parent:2:user', undefined)).toBeNull();
    expect(await resolveAntigravityRewind(root, 'parent', [], 'other:0:user', undefined)).toBeNull();
    expect(await resolveAntigravityRewind(root, 'parent', [], 'parent:4:user', 'step-1')).toBeNull();
  });

  it('uses the preceding reply within the frozen lineage and excludes later parent turns', async () => {
    const inherited = [{ sessionId: 'parent', endStep: 4 }];
    await write('child', 4, ['Replacement', 'Answer']);
    expect(await resolveAntigravityRewind(root, 'child', inherited, 'child:4:user', 'step-3'))
      .toMatchObject({ kind: 'fork', step: 'step-3', inheritedHistory: inherited });
    expect(await resolveAntigravityRewind(root, 'child', inherited, 'parent:4:user', 'step-3')).toBeNull();
    expect(await resolveAntigravityRewind(root, 'child', inherited, 'parent:2:user', 'step-1'))
      .toMatchObject({ kind: 'fork', inheritedHistory: [{ sessionId: 'parent', endStep: 2 }] });
  });
});
