import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Conversation } from '@/core/types';
import { AntigravityConversationHistoryService } from '@/providers/antigravity/history/AntigravityConversationHistoryService';

describe('Antigravity conversation forks', () => {
  let home: string;
  let historyPath: { environment: NodeJS.ProcessEnv; hostPlatform: NodeJS.Platform };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-fork-'));
    historyPath = { environment: { HOME: home, USERPROFILE: home }, hostPlatform: process.platform };
  });

  afterEach(async () => {
    await fs.rm(home, { recursive: true, force: true });
  });

  async function writeTranscript(id: string, start: number, ...text: string[]): Promise<void> {
    const logs = path.join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
    await fs.mkdir(logs, { recursive: true });
    const lines = text.map((content, index) => JSON.stringify({
      content: index % 2 === 0 ? `<USER_REQUEST>\n${content}\n</USER_REQUEST>` : content,
      created_at: `2026-12-01T00:00:0${index}Z`,
      status: 'DONE',
      step_index: start + index,
      type: index % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
    }));
    await fs.writeFile(path.join(logs, 'transcript_full.jsonl'), lines.join('\n') + '\n');
  }

  function conversation(providerState: Record<string, unknown>, sessionId: string | null = null): Conversation {
    return { id: 'local-fork', title: 'Fork', providerId: 'antigravity', createdAt: 1, lastActivityAt: 1, messages: [], sessionId, providerState };
  }

  it('resumes a native child and preserves only the ancestor steps present at the fork', async () => {
    const forkSession = jest.fn(async () => 'child');
    const service = new AntigravityConversationHistoryService(forkSession);
    await writeTranscript('parent', 0, 'Original question', 'Original reply');

    const state = await service.buildForkProviderState('parent', 'latest-reply', undefined, null, historyPath);
    const child = conversation(state);
    expect(forkSession).toHaveBeenCalledWith('parent');
    expect(service.resolveSessionIdForConversation(child)).toBe('child');

    await writeTranscript('parent', 0, 'Original question', 'Original reply', 'Later parent prompt', 'Later parent reply');
    await writeTranscript('child', 2, 'Child question', 'Child reply');
    await service.hydrateConversationHistory(child, null, historyPath);

    expect(child.messages.map(message => message.content)).toEqual([
      'Original question', 'Original reply', 'Child question', 'Child reply',
    ]);
  });

  it('forks an unprompted child without adding a transcript segment for it', async () => {
    const forkSession = jest.fn().mockResolvedValueOnce('child').mockResolvedValueOnce('grandchild');
    const service = new AntigravityConversationHistoryService(forkSession);
    await writeTranscript('parent', 0, 'Original question', 'Original reply');

    const childState = await service.buildForkProviderState('parent', 'reply', undefined, null, historyPath);
    const descendant = await service.buildForkProviderState('child', 'reply', childState, null, historyPath);
    const grandchild = conversation(descendant);
    await service.hydrateConversationHistory(grandchild, null, historyPath);

    expect(forkSession.mock.calls).toEqual([['parent'], ['child']]);
    expect(service.resolveSessionIdForConversation(grandchild)).toBe('grandchild');
    expect(grandchild.messages.map(message => message.content)).toEqual(['Original question', 'Original reply']);
  });

  it('rejects the child if the native source advances during the fork', async () => {
    await writeTranscript('parent', 0, 'Original question', 'Original reply');
    const service = new AntigravityConversationHistoryService(async () => {
      await writeTranscript('parent', 0, 'Original question', 'Original reply', 'Concurrent question', 'Concurrent reply');
      return 'child';
    });

    await expect(service.buildForkProviderState('parent', 'reply', undefined, null, historyPath))
      .rejects.toThrow('only from the latest reply');
  });
});
