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

  it('recovers an unmeasured zero saved before checkpoint usage was flagged', async () => {
    const service = new AntigravityConversationHistoryService(jest.fn());
    await writeTranscript('original', 0, '/compact');
    const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'original',
      '.system_generated', 'logs', 'transcript_full.jsonl');
    await fs.appendFile(file, JSON.stringify({ type: 'CHECKPOINT', step_index: 1, status: 'DONE' }));
    const chat = conversation({}, 'original');
    chat.usage = { contextWindow: 200000, contextTokens: 0, percentage: 0, inputTokens: 12000 };
    await service.hydrateConversationHistory(chat, null, historyPath);
    expect(chat.messages.at(-1)?.contentBlocks?.at(-1)?.type).toBe('context_compacted');
    expect(chat.usage.contextPendingAfterCompaction).toBe(true);
  });

  it('cuts at the next prompt and can fork an inherited reply after a child sends', async () => {
    const forkSession = jest.fn().mockResolvedValueOnce('child').mockResolvedValueOnce('grandchild');
    const service = new AntigravityConversationHistoryService(forkSession);
    await writeTranscript('parent', 0, 'One', 'First', 'Two', 'Second', 'Three', 'Third');
    const state = await service.buildForkProviderState('parent', 'step-3', { checkpointForks: true }, null, historyPath);
    expect(forkSession).toHaveBeenCalledWith('parent', 'step-3');
    expect(state.inheritedHistory).toEqual([{ sessionId: 'parent', endStep: 4 }]);
    await writeTranscript('child', 4, 'Replacement', 'New answer');
    const child = conversation(state, 'child');
    await service.hydrateConversationHistory(child, null, historyPath);
    expect(child.messages.map(m => m.content)).toEqual(['One', 'First', 'Two', 'Second', 'Replacement', 'New answer']);
    expect(child.messages.filter(m => m.role === 'assistant').map(m => m.assistantMessageId))
      .toEqual(['step-1', 'step-3', 'step-5']);
    const nested = await service.buildForkProviderState('child', 'step-1', state, null, historyPath);
    expect(nested.inheritedHistory).toEqual([{ sessionId: 'parent', endStep: 2 }]);
    expect(forkSession).toHaveBeenLastCalledWith('child', 'step-1');
  });

  it.each(['step-0', 'step-99', 'missing', 'step-01'])('never falls back to full history for %s', async resumeAt => {
    const forkSession = jest.fn().mockResolvedValue('child');
    const service = new AntigravityConversationHistoryService(forkSession);
    await writeTranscript('parent', 0, 'One', 'First');
    await expect(service.buildForkProviderState('parent', resumeAt, { checkpointForks: true }, null, historyPath))
      .rejects.toThrow();
    expect(forkSession).not.toHaveBeenCalled();
  });

  it('rechecks the CLI on history reload, including downgrade and failed detection', async () => {
    const detect = jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('unavailable'));
    const service = new AntigravityConversationHistoryService(jest.fn(), detect);
    await writeTranscript('parent', 0, 'One', 'First');
    const parent = conversation({ other: 'keep' }, 'parent');
    const context = { ...historyPath, settings: {} };
    await service.hydrateConversationHistory(parent, home, context);
    expect(parent.providerState).toMatchObject({ other: 'keep', checkpointForks: true });
    expect(parent.messages[1].assistantMessageId).toBe('step-1');
    for (let i = 0; i < 2; i++) {
      parent.providerState = { other: 'keep', checkpointForks: true };
      await service.hydrateConversationHistory(parent, home, context);
      expect(parent.providerState).toEqual({ other: 'keep' });
      expect(parent.messages[1].assistantMessageId).toBe('parent:0:assistant');
    }
  });

  it('keeps a fork of an unsent child inside its inherited boundary', async () => {
    const forkSession = jest.fn().mockResolvedValue('nested');
    const service = new AntigravityConversationHistoryService(forkSession);
    await writeTranscript('parent', 0, 'One', 'First', 'Two', 'Second');
    const state = { checkpointForks: true, forkSessionId: 'child', inheritedHistory: [{ sessionId: 'parent', endStep: 2 }] };
    await expect(service.buildForkProviderState('child', 'step-3', state, null, historyPath)).rejects.toThrow();
    expect(forkSession).not.toHaveBeenCalled();
    const nested = await service.buildForkProviderState('child', 'step-1', state, null, historyPath);
    expect(nested.inheritedHistory).toEqual(state.inheritedHistory);
  });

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

  it('keeps the selected prefix when the running turn advances during a targeted fork', async () => {
    await writeTranscript('parent', 0, 'First', 'Answer', 'Running');
    const service = new AntigravityConversationHistoryService(async () => {
      await writeTranscript('parent', 0, 'First', 'Answer', 'Running', 'Finished');
      return 'child';
    });
    const state = await service.buildForkProviderState('parent', 'step-1', { checkpointForks: true }, null, historyPath);
    expect(state.inheritedHistory).toEqual([{ sessionId: 'parent', endStep: 2 }]);
    const child = conversation(state);
    await service.hydrateConversationHistory(child, null, historyPath);
    expect(child.messages.map(message => message.content)).toEqual(['First', 'Answer']);
  });

  it('rejects changes inside an inherited prefix even when the target step number survives', async () => {
    await writeTranscript('parent', 0, 'First', 'Answer', 'Running');
    const service = new AntigravityConversationHistoryService(async () => {
      await writeTranscript('parent', 0, 'Other', 'Answer', 'Running', 'Finished');
      return 'child';
    });
    await expect(service.buildForkProviderState('parent', 'step-1', { checkpointForks: true }, null, historyPath))
      .rejects.toThrow();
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
