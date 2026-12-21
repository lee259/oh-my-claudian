import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import type * as fsType from 'fs';
import type * as osType from 'os';
import type * as pathType from 'path';

const fs = jest.requireActual<typeof fsType>('fs');
const os = jest.requireActual<typeof osType>('os');
const path = jest.requireActual<typeof pathType>('path');

import type { ProviderConversationHistoryService } from '@/core/providers/types';
import type { Conversation } from '@/core/types';
import { codexSettingsReconciler } from '@/providers/codex/env/CodexSettingsReconciler';
import { CodexConversationHistoryService } from '@/providers/codex/history/CodexConversationHistoryService';

async function resolveMissingConversationSession(
  service: CodexConversationHistoryService,
  conversation: Conversation,
  missingProviderSessionId?: string,
): Promise<'delete' | 'reset' | 'preserve' | 'unimplemented'> {
  const resolver = (service as ProviderConversationHistoryService)
    .resolveMissingConversationSession;
  return resolver
    ? resolver.call(service, conversation, null, missingProviderSessionId)
    : 'unimplemented';
}

describe('CodexConversationHistoryService', () => {
  let homeDirSpy: jest.SpyInstance<string, []>;
  let tempHome: string;

  beforeEach(() => {
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claudian-codex-home-'));
    homeDirSpy = jest.spyOn(os, 'homedir').mockReturnValue(tempHome);
  });

  afterEach(() => {
    homeDirSpy.mockRestore();
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  async function hydratePaginatedFork(available: boolean) {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const parent = '11111111-1111-7111-8111-111111111111';
    const child = '22222222-2222-7222-8222-222222222222';
    const file = path.join(root, `rollout-new-${child}.jsonl`);
    const row = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload }) + '\n';
    const turn = (thread: string, id: string, tokens: number) =>
      row('event_msg', { type: 'task_started', turn_id: id })
      + row('event_msg', { type: 'user_message', message: id })
      + row('token_usage_record', { thread_id: thread, turn_id: id, turn_token_usage: { output_tokens: tokens } })
      + row('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: id }] })
      + row('event_msg', { type: 'task_complete', turn_id: id, duration_ms: 1000 });
    const prefix = row('session_meta', { id: parent }) + turn(parent, 'before', 11);
    if (available) fs.writeFileSync(path.join(root, `rollout-old-${parent}.jsonl`), prefix);
    fs.writeFileSync(file, row('session_meta', {
      id: child, forked_from_id: parent, history_mode: 'paginated',
      history_base: { thread_id: parent, end_byte_offset: Buffer.byteLength(prefix) },
    }) + row('session_meta', { id: parent }) + turn(child, 'after', 22));
    const conversation: Conversation = {
      id: 'child', providerId: 'codex', title: 'Child', createdAt: 1, lastActivityAt: 1,
      sessionId: child, providerState: { threadId: child, sessionFilePath: file, transcriptRootPath: root },
      messages: [],
    };
    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null, { environment: { HOME: tempHome } });
    return {
      tokens: conversation.messages.filter(m => m.role === 'assistant').map(m => m.turnStats?.outputTokens),
      fork: () => service.buildForkProviderState(child, 'before', conversation.providerState),
      child,
    };
  }

  it('keeps statistics scoped to physical rollouts and forks inherited turns from the child', async () => {
    const { tokens, fork, child } = await hydratePaginatedFork(true);
    expect(tokens).toEqual([11, 22]);
    await expect(fork()).resolves.toMatchObject({ forkSource: { sessionId: child, resumeAt: 'before' } });
  });

  it('retains child turns without offering unavailable parent checkpoints', async () => {
    const { tokens, fork } = await hydratePaginatedFork(false);
    expect(tokens).toEqual([22]);
    await expect(fork()).rejects.toThrow('Fork checkpoint not found');
  });

  it('restores a paginated fork through the native byte limit, excluding later parent output', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const parent = '11111111-1111-7111-8111-111111111111';
    const child = '22222222-2222-7222-8222-222222222222';
    const source = path.join(root, `rollout-old-${parent}.jsonl`);
    const file = path.join(root, `rollout-new-${child}.jsonl`);
    const row = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload }) + '\n';
    const turn = (id: string) => row('event_msg', { type: 'task_started', turn_id: id })
      + row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: id }] })
      + row('event_msg', { type: 'task_complete', turn_id: id });
    const prefix = row('session_meta', { id: parent }) + turn('保留');
    fs.writeFileSync(source, prefix + turn('parent only'));
    fs.writeFileSync(file, row('session_meta', {
      id: child, forked_from_id: parent, history_mode: 'paginated',
      history_base: { thread_id: parent, end_byte_offset: Buffer.byteLength(prefix) },
    }) + turn('child only'));
    const conversation: Conversation = {
      id: 'fork', providerId: 'codex', title: 'Child', createdAt: 1, lastActivityAt: 1,
      sessionId: child, providerState: { threadId: child, sessionFilePath: file, transcriptRootPath: root },
      messages: [],
    };
    await new CodexConversationHistoryService().hydrateConversationHistory(conversation, null, {
      environment: { HOME: tempHome },
    });
    expect(conversation.messages.map(m => m.content)).toEqual(['保留', 'child only']);
    fs.writeFileSync(file, row('session_meta', {
      id: child, forked_from_id: parent, history_mode: 'paginated',
      history_base: { thread_id: parent, end_byte_offset: Buffer.byteLength(prefix) - 1 },
    }));
    await expect(new CodexConversationHistoryService().hydrateConversationHistory(
      { ...conversation, messages: [] }, null, { environment: { HOME: tempHome } },
    )).rejects.toThrow('Invalid Codex history boundary');
  });

  it('replays the retained byte prefix of an archived Codex rollout without resurrecting discarded turns', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    const archive = path.join(tempHome, '.codex', 'archived_sessions');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(archive, { recursive: true });
    const threadId = '11111111-1111-7111-8111-111111111111';
    const generation = '22222222-2222-7222-8222-222222222222';
    const old = path.join(archive, `rollout-old-${threadId}.jsonl`);
    const replacement = path.join(root, `rollout-new-${threadId}_${generation}.jsonl`);
    const row = (type: string, payload: Record<string, unknown>) => JSON.stringify({ type, payload }) + '\n';
    const kept = row('session_meta', { id: threadId })
      + row('turn_context', { turn_id: 'keep', model: 'kept-model' })
      + row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '保留内容' }] });
    fs.writeFileSync(old, kept + row('turn_context', { turn_id: 'discard', model: 'discarded-model' })
      + row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Discard me' }] }));
    fs.writeFileSync(replacement, row('session_meta', {
      id: threadId, history_base: { thread_id: threadId, end_byte_offset: Buffer.byteLength(kept) },
    }));
    const fresh = (): Conversation => ({
      id: 'rewound', providerId: 'codex', title: 'Rewound', createdAt: 1, lastActivityAt: 1,
      sessionId: threadId, providerState: { threadId, sessionFilePath: replacement, transcriptRootPath: root },
      messages: [],
    });
    const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
    const service = new CodexConversationHistoryService();
    const conversation = fresh();
    await service.hydrateConversationHistory(conversation, null, context);
    expect(conversation.messages.map(message => message.content)).toEqual(['保留内容']);
    await expect(service.recoverConversationModelSelection(conversation, null, context)).resolves.toContain('kept-model');

    fs.writeFileSync(replacement, row('session_meta', { id: threadId }));
    await expect(service.recoverConversationModelSelection(fresh(), null, context)).resolves.toBeNull();
    const empty = fresh();
    await service.hydrateConversationHistory(empty, null, context);
    expect(empty.messages).toEqual([]);

    fs.renameSync(replacement, path.join(archive, path.basename(replacement)));
    await expect(service.recoverConversationModelSelection(fresh(), null, context)).resolves.toBeNull();
    const moved = fresh();
    await service.hydrateConversationHistory(moved, null, context);
    expect(moved.providerState?.sessionFilePath).toBe(path.join(archive, path.basename(replacement)));
    expect(moved.messages).toEqual([]);
  });

  it('reads a stable native history revision that changes on append without modifying the transcript', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'rollout-thread-1.jsonl');
    fs.writeFileSync(file, 'first\n');
    const conversation: Conversation = { id: 'revision', providerId: 'codex', title: 'Revision',
      createdAt: 1, lastActivityAt: 1, sessionId: 'thread-1', messages: [],
      providerState: { threadId: 'thread-1', sessionFilePath: file, transcriptRootPath: root } };
    const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
    const service = new CodexConversationHistoryService();
    const first = await service.readNativeHistoryRevision(conversation, null, context);
    expect(first).not.toBeNull();
    expect(await service.readNativeHistoryRevision(conversation, null, context)).toBe(first);
    fs.appendFileSync(file, 'second\n');
    expect(await service.readNativeHistoryRevision(conversation, null, context)).not.toBe(first);
    expect(fs.readFileSync(file, 'utf8')).toBe('first\nsecond\n');
  });

  it('does not fingerprint untrusted files or a pending fork', async () => {
    const outside = path.join(tempHome, 'outside.jsonl');
    fs.writeFileSync(outside, 'private');
    const conversation: Conversation = { id: 'revision', providerId: 'codex', title: 'Revision',
      createdAt: 1, lastActivityAt: 1, sessionId: null, messages: [],
      providerState: { sessionFilePath: outside } };
    const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
    const service = new CodexConversationHistoryService();
    expect(await service.readNativeHistoryRevision(conversation, null, context)).toBeNull();
    conversation.providerState = { forkSource: { sessionId: 'source', resumeAt: 'turn' } };
    expect(await service.readNativeHistoryRevision(conversation, null, context)).toBeNull();
  });

  it('reads a trusted rollout even when only its persisted path identifies the thread', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, 'rollout-path-only.jsonl');
    fs.writeFileSync(file, 'history');
    const conversation: Conversation = { id: 'revision', providerId: 'codex', title: 'Revision',
      createdAt: 1, lastActivityAt: 1, sessionId: null, messages: [],
      providerState: { sessionFilePath: file, transcriptRootPath: root } };
    const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
    const service = new CodexConversationHistoryService();

    await expect(service.readNativeHistoryRevision(conversation, null, context)).resolves.not.toBeNull();
  });

  it('finds a live history revision after its rollout is archived', async () => {
    const root = path.join(tempHome, '.codex', 'sessions');
    const archive = path.join(tempHome, '.codex', 'archived_sessions');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(archive, { recursive: true });
    const file = path.join(root, 'rollout-thread-archived.jsonl');
    fs.writeFileSync(file, 'history');
    const conversation: Conversation = { id: 'revision', providerId: 'codex', title: 'Revision',
      createdAt: 1, lastActivityAt: 1, sessionId: 'thread-archived', messages: [],
      providerState: { threadId: 'thread-archived', sessionFilePath: file, transcriptRootPath: root } };
    const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
    const service = new CodexConversationHistoryService();
    const before = await service.readNativeHistoryRevision(conversation, null, context);
    fs.renameSync(file, path.join(archive, path.basename(file)));
    const after = await service.readNativeHistoryRevision(conversation, null, context);
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });

  it.each(['pending', 'established'])(
    'preserves %s fork history and model recovery after its source is archived', async mode => {
      const sessions = path.join(tempHome, '.codex', 'sessions');
      const archive = path.join(tempHome, '.codex', 'archived_sessions');
      fs.mkdirSync(sessions, { recursive: true });
      fs.mkdirSync(archive, { recursive: true });
      const sourcePath = path.join(sessions, 'rollout-source.jsonl');
      const forkPath = path.join(sessions, 'rollout-child.jsonl');
      const turn = (id: string, question: string, answer: string, model: string) => [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: id } },
        { type: 'turn_context', payload: { model, turn_id: id } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: question }] } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: id } },
      ];
      const serialize = (records: ReturnType<typeof turn>) => records.map((record, seconds) => JSON.stringify({
        timestamp: new Date(1000 * (seconds + 1)).toISOString(), ...record,
      })).join('\n');
      const prefix = turn('checkpoint', 'Source question', 'Source answer', 'gpt-5.4');
      const source = serialize([...prefix, ...turn('later', 'Later question', 'Later answer', 'gpt-5.5')]);
      fs.writeFileSync(sourcePath, source);
      fs.writeFileSync(forkPath, serialize([...prefix, ...turn('child-turn', 'Child question', 'Child answer', 'gpt-5.4-mini')]));
      const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
      const service = new CodexConversationHistoryService();
      const forkState = await service.buildForkProviderState('source', 'checkpoint', {
        threadId: 'source', sessionFilePath: sourcePath, transcriptRootPath: sessions,
      }, null, context);
      const conversation: Conversation = {
        id: 'fork', providerId: 'codex', title: 'Fork',
        createdAt: 1000, lastActivityAt: 1000,
        sessionId: mode === 'pending' ? null : 'child', messages: [],
        providerState: {
          ...forkState,
          ...(mode === 'established' ? { threadId: 'child', sessionFilePath: forkPath, transcriptRootPath: sessions } : {}),
        },
      };
      const snapshot = async (pathContext = context) => ({
        messages: await (async () => { conversation.messages = []; await service.hydrateConversationHistory(conversation, null, pathContext); return conversation.messages.map(message => message.content); })(),
        model: await service.recoverConversationModelSelection(conversation, null, pathContext),
      });
      const expected = {
        messages: ['Source question', 'Source answer', ...(mode === 'established' ? ['Child question', 'Child answer'] : [])],
        model: mode === 'pending' ? 'openai-codex/gpt-5.4' : 'openai-codex/gpt-5.4-mini',
      };
      expect(await snapshot()).toEqual(expected);
      if (mode === 'established') {
        const child = fs.readFileSync(forkPath);
        fs.writeFileSync(`${forkPath}.zst`, zstdCompressSync(child));
        fs.unlinkSync(forkPath);
      }
      expect(await snapshot()).toEqual(expected);
      if (mode === 'established') {
        const child = fs.readFileSync(`${forkPath}.zst`);
        fs.unlinkSync(`${forkPath}.zst`);
        fs.writeFileSync(forkPath, zstdDecompressSync(child));
      }

      const archivedPath = path.join(archive, path.basename(sourcePath));
      fs.renameSync(sourcePath, archivedPath);
      expect(await snapshot()).toEqual(expected);
      expect(fs.readFileSync(archivedPath, 'utf8')).toBe(source);
      fs.writeFileSync(`${archivedPath}.zst`, zstdCompressSync(source));
      fs.unlinkSync(archivedPath);
      expect(await snapshot()).toEqual(expected);
      fs.unlinkSync(`${archivedPath}.zst`);
      fs.writeFileSync(archivedPath, source);
      expect(await snapshot({ ...context, environment: { HOME: path.join(tempHome, 'other-home') } }))
        .toEqual({ messages: [], model: null });

      fs.renameSync(archivedPath, sourcePath);
      expect(await snapshot()).toEqual(expected);
      fs.renameSync(sourcePath, archivedPath);

      // Finding the moved file must still validate the captured checkpoint.
      fs.writeFileSync(archivedPath, serialize(turn('replacement', 'Replacement question', 'Replacement answer', 'gpt-5.5')));
      expect(await snapshot()).toEqual({ messages: [], model: null });
    },
  );

  it.each([[true, false], [true, true], [false, true]])('restores a moved rollout (archived: %s, compressed: %s)', async (archived, compressed) => {
    const sessions = path.join(tempHome, '.codex', 'sessions');
    const archive = path.join(tempHome, '.codex', 'archived_sessions');
    fs.mkdirSync(sessions, { recursive: true });
    fs.mkdirSync(archive, { recursive: true });
    const savedPath = path.join(sessions, 'rollout-thread-moved.jsonl');
    const content = [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Archived question' }] } }),
    ].join('\n');
    const location = archived ? archive : sessions;
    fs.writeFileSync(path.join(location, `${path.basename(savedPath)}${compressed ? '.zst' : ''}`), compressed ? zstdCompressSync(content) : content);
    const conversation: Conversation = {
      id: 'moved', providerId: 'codex', title: 'Moved', createdAt: 1, lastActivityAt: 1,
      sessionId: 'thread-moved', messages: [],
      providerState: { threadId: 'thread-moved', sessionFilePath: savedPath, transcriptRootPath: sessions },
    };
    const context = { config: {}, environment: { HOME: tempHome }, environmentText: '' };
    const service = new CodexConversationHistoryService();
    await expect(service.recoverConversationModelSelection(conversation, null, context)).resolves.toBe('openai-codex/gpt-5.5');
    await service.hydrateConversationHistory(conversation, null, context);
    expect(conversation.messages.map(message => message.content)).toEqual(['Archived question']);
  });

  it('rejects unreadable history and permits retry after the source is repaired', async () => {
    const file = path.join(tempHome, 'unreadable.jsonl');
    fs.mkdirSync(file);
    const conversation: Conversation = {
      id: 'retry', providerId: 'codex', title: 'Retry', createdAt: 1, lastActivityAt: 1,
      sessionId: 'thread', providerState: { threadId: 'thread', sessionFilePath: file }, messages: [],
    };
    const service = new CodexConversationHistoryService();
    await expect(service.hydrateConversationHistory(conversation, null)).rejects.toMatchObject({ code: 'EISDIR' });
    expect(conversation.messages).toEqual([]);
    fs.rmdirSync(file);
    fs.writeFileSync(file, JSON.stringify({ type: 'response_item', payload: {
      type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Recovered' }],
    } }));
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages[0]?.content).toBe('Recovered');
  });

  it('keeps native history readable after runtime settings invalidate the binding', async () => {
    const transcriptPath = path.join(tempHome, 'invalidated-history.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: 'Previous question' }],
      } }),
      JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Previous answer' }],
      } }),
    ].join('\n'));
    const conversation: Conversation = {
      id: 'invalidated-history', providerId: 'codex', title: 'History',
      createdAt: 1, lastActivityAt: 2, messages: [], sessionId: 'old-thread',
      providerState: { threadId: 'old-thread', sessionFilePath: transcriptPath },
    };
    codexSettingsReconciler.invalidateConversationSessions!([conversation]);
    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages.map(message => message.content))
      .toEqual(['Previous question', 'Previous answer']);
    expect(conversation.sessionId).toBeNull();
    expect(service.resolveSessionIdForConversation(conversation)).toBeNull();
    expect(service.isPendingForkConversation(conversation)).toBe(false);
    expect(service.hasConversationModelRecoverySource(conversation)).toBe(true);
    await expect(service.recoverConversationModelSelection(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
    const persisted = service.buildPersistedProviderState(conversation);
    const reopened = { ...conversation, messages: [], providerState: persisted };
    await new CodexConversationHistoryService().hydrateConversationHistory(reopened, null);
    expect(reopened.messages).toHaveLength(2);
    expect(service.resolveSessionIdForConversation(reopened)).toBeNull();
  });

  it('hydrates history from legacy previous segments after reopening', async () => {
    const transcriptPath = path.join(tempHome, 'legacy-history.jsonl');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: 'Previous question' }],
      } }),
      JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: 'Previous answer' }],
      } }),
    ].join('\n'));
    const conversation: Conversation = {
      id: 'legacy-history', providerId: 'codex', title: 'Legacy history',
      createdAt: 1, lastActivityAt: 2, sessionId: null, messages: [],
      providerState: { nativeConversationContextEstablished: false, previousSegments: [{
        threadId: 'legacy-thread',
        sessionFilePath: transcriptPath,
        transcriptRootPath: tempHome,
      }] },
    };

    await new CodexConversationHistoryService().hydrateConversationHistory(conversation, null);

    expect(conversation.messages.map(message => message.content))
      .toEqual(['Previous question', 'Previous answer']);
    expect(conversation.providerState).not.toHaveProperty('previousSegments');
    expect(conversation.providerState?.historySources).toEqual([{
      sessionId: 'legacy-thread',
      providerState: {
        threadId: 'legacy-thread',
        sessionFilePath: transcriptPath,
        transcriptRootPath: tempHome,
      },
    }]);
  });

  it('joins old history with a fresh binding and survives another settings change', async () => {
    const conversation: Conversation = {
      id: 'joined-history', providerId: 'codex', title: 'History',
      createdAt: 1, lastActivityAt: 2, sessionId: null, messages: [],
    };
    const service = new CodexConversationHistoryService();
    for (const threadId of ['first', 'second', 'third']) {
      const transcriptPath = path.join(tempHome, `${threadId}.jsonl`);
      fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: threadId }],
      } }));
      conversation.sessionId = threadId;
      conversation.providerState = {
        ...conversation.providerState, threadId, sessionFilePath: transcriptPath,
      };
      await service.hydrateConversationHistory(conversation, null);
      if (threadId !== 'third') {
        codexSettingsReconciler.invalidateConversationSessions!([conversation]);
        // Simulate closing and reopening the UI: replay cannot rely on its cache.
        conversation.messages = [];
      }
    }
    expect(conversation.messages.map(message => message.content)).toEqual(['first', 'second', 'third']);
    expect(new Set(conversation.messages.map(message => message.id)).size).toBe(3);
    expect(service.resolveSessionIdForConversation(conversation)).toBe('third');
    codexSettingsReconciler.invalidateConversationSessions!([conversation]);
    expect(codexSettingsReconciler.invalidateConversationSessions!([conversation])).toEqual([]);
    conversation.messages = [];
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages.map(message => message.content)).toEqual(['first', 'second', 'third']);
    expect(service.resolveSessionIdForConversation(conversation)).toBeNull();
  });

  it('preserves an invalidated fork checkpoint and finds its source in archived sessions', async () => {
    const threadId = 'archived-source';
    const archivedDir = path.join(tempHome, '.codex', 'archived_sessions');
    fs.mkdirSync(archivedDir, { recursive: true });
    const transcriptPath = path.join(archivedDir, `rollout-${threadId}.jsonl`);
    fs.writeFileSync(transcriptPath, ['turn-1', 'turn-2'].flatMap(turnId => [
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: turnId } }),
      JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: turnId }],
      } }),
      JSON.stringify({ type: 'response_item', payload: {
        type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Answer ${turnId}` }],
      } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId } }),
    ]).join('\n'));
    const conversation: Conversation = {
      id: 'checkpoint-history', providerId: 'codex', title: 'History',
      createdAt: 1, lastActivityAt: 2, messages: [], sessionId: threadId,
      resumeAtMessageId: 'turn-1',
      providerState: { threadId, sessionFilePath: path.join(tempHome, 'missing.jsonl') },
    };
    codexSettingsReconciler.invalidateConversationSessions!([conversation]);
    expect(conversation.resumeAtMessageId).toBeUndefined();
    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages.map(message => message.content)).toEqual(['turn-1', 'Answer turn-1']);
    expect(service.resolveSessionIdForConversation(conversation)).toBeNull();
  });

  it('keeps visible messages when a read-only history source is unavailable', async () => {
    const messages = [{ id: 'visible', role: 'user' as const, content: 'Keep me', timestamp: 1 }];
    const conversation: Conversation = {
      id: 'unavailable-history', providerId: 'codex', title: 'History',
      createdAt: 1, lastActivityAt: 2, sessionId: null, messages,
      providerState: { historySources: [{ sessionId: null, providerState: {
        sessionFilePath: path.join(tempHome, 'missing.jsonl'),
      } }] },
    };
    await new CodexConversationHistoryService().hydrateConversationHistory(conversation, null);
    expect(conversation.messages).toBe(messages);
    expect(conversation.sessionId).toBeNull();
  });

  it('hydrates history by resolving the transcript path from thread id', async () => {
    const threadId = 'thread-123';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Summarize this file.' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Here is the summary.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-1',
      providerId: 'codex',
      title: 'Codex Transcript',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: { threadId },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.messages[0]).toMatchObject({
      role: 'user',
      content: 'Summarize this file.',
    });
    expect(conversation.messages[1]).toMatchObject({
      role: 'assistant',
      content: 'Here is the summary.',
    });
    expect((conversation.providerState as Record<string, unknown>).sessionFilePath).toBe(transcriptPath);
  });

  it('recovers the last Codex model from turn context without catalog validation', async () => {
    const transcriptPath = path.join(tempHome, 'historical-model.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
        JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      ].join('\n'),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'historical-model',
      providerId: 'codex',
      title: 'Historical model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: 'thread-1',
      providerState: { sessionFilePath: transcriptPath, threadId: 'thread-1' },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection?.(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
  });

  it('does not recover a Codex model past a missing rewind checkpoint', async () => {
    const transcriptPath = path.join(tempHome, 'stale-checkpoint-model.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'turn_context',
          payload: { model: 'gpt-5.4-mini', turn_id: 'turn-1' },
        }),
        JSON.stringify({
          type: 'turn_context',
          payload: { model: 'gpt-5.5', turn_id: 'turn-2' },
        }),
      ].join('\n'),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'stale-checkpoint-model',
      providerId: 'codex',
      title: 'Stale checkpoint model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: 'thread-stale-checkpoint',
      resumeAtMessageId: 'missing-turn',
      providerState: {
        sessionFilePath: transcriptPath,
        threadId: 'thread-stale-checkpoint',
      },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBeNull();
  });

  it('does not recover an established fork model past a missing source checkpoint', async () => {
    const sourcePath = path.join(tempHome, 'fork-source-model.jsonl');
    const forkPath = path.join(tempHome, 'established-fork-model.jsonl');
    fs.writeFileSync(
      sourcePath,
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-5.4-mini', turn_id: 'source-turn-1' },
      }),
      'utf8',
    );
    fs.writeFileSync(
      forkPath,
      JSON.stringify({
        type: 'turn_context',
        payload: { model: 'gpt-5.5', turn_id: 'fork-turn-1' },
      }),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'established-fork-stale-source-checkpoint',
      providerId: 'codex',
      title: 'Established fork stale source checkpoint',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: 'fork-thread',
      providerState: {
        threadId: 'fork-thread',
        sessionFilePath: forkPath,
        forkSource: {
          sessionId: 'source-thread',
          resumeAt: 'missing-source-turn',
        },
        forkSourceSessionFilePath: sourcePath,
      },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBeNull();
  });

  it('recovers a model after Codex moves the transcript into archived_sessions', async () => {
    const threadId = 'thread-archived-model';
    const codexDir = path.join(tempHome, '.codex');
    const sessionsDir = path.join(codexDir, 'sessions');
    const archivedDir = path.join(codexDir, 'archived_sessions');
    const stalePath = path.join(sessionsDir, `rollout-stale-${threadId}.jsonl`);
    const archivedPath = path.join(
      archivedDir,
      `rollout-2026-08-05T00-00-00-${threadId}.jsonl`,
    );
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      archivedPath,
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'archived-model',
      providerId: 'codex',
      title: 'Archived model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: threadId,
      providerState: {
        sessionFilePath: stalePath,
        threadId,
        transcriptRootPath: sessionsDir,
      },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
  });

  it('recovers an archived model from legacy metadata containing only a thread id', async () => {
    const threadId = 'thread-archived-legacy-model';
    const archivedDir = path.join(tempHome, '.codex', 'archived_sessions');
    const archivedPath = path.join(
      archivedDir,
      `rollout-2026-08-05T00-00-00-${threadId}.jsonl`,
    );
    fs.mkdirSync(archivedDir, { recursive: true });
    fs.writeFileSync(
      archivedPath,
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.5' } }),
      'utf8',
    );
    const conversation: Conversation = {
      id: 'archived-legacy-model',
      providerId: 'codex',
      title: 'Archived legacy model',
      createdAt: 1,
      lastActivityAt: 2,
      sessionId: threadId,
      providerState: { threadId },
      messages: [],
    };

    await expect(new CodexConversationHistoryService()
      .recoverConversationModelSelection(conversation, null))
      .resolves.toBe('openai-codex/gpt-5.5');
  });

  it('marks native context established after recovering a non-empty owned transcript', async () => {
    const threadId = 'thread-crash-recovery';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Committed before crash.' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Native response.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );
    const conversation: Conversation = {
      id: 'conv-crash-recovery',
      providerId: 'codex',
      title: 'Crash recovery',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: {
        threadId,
        sessionFilePath: transcriptPath,
        nativeConversationContextEstablished: false,
        futureProviderState: { token: 'preserve' },
      },
      messages: [],
    };

    await new CodexConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
    );

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.providerState).toEqual(expect.objectContaining({
      nativeConversationContextEstablished: true,
      futureProviderState: { token: 'preserve' },
    }));
  });

  it('rehydrates when the same conversation id is restored with empty messages', async () => {
    const threadId = 'thread-456';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'First prompt' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'First answer' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-2',
      providerId: 'codex',
      title: 'Reloaded Codex Transcript',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: transcriptPath },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages).toHaveLength(2);

    conversation.messages = [];
    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.messages[1]).toMatchObject({
      role: 'assistant',
      content: 'First answer',
    });
  });

  it('hydrates by searching transcriptRootPath when sessionFilePath is missing', async () => {
    const threadId = 'thread-rooted';
    const sessionsDir = path.join(tempHome, 'custom-codex-root', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Recovered from transcript root.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-rooted',
      providerId: 'codex',
      title: 'Transcript Root',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: {
        threadId,
        transcriptRootPath: path.join(tempHome, 'custom-codex-root', 'sessions'),
      },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toHaveLength(1);
    expect(conversation.messages[0]).toMatchObject({
      role: 'assistant',
      content: 'Recovered from transcript root.',
    });
    expect((conversation.providerState as Record<string, unknown>).sessionFilePath).toBe(transcriptPath);
  });

  it('backfills transcriptRootPath from sessionFilePath when only the session path is known', async () => {
    const threadId = 'thread-backfill-root';
    const sessionsDir = path.join(tempHome, 'custom-codex-root', 'sessions', '2026', '03', '28');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-28T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-28T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Recovered from session path.' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    const conversation: Conversation = {
      id: 'conv-backfill-root',
      providerId: 'codex',
      title: 'Backfill Transcript Root',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: {
        threadId,
        sessionFilePath: transcriptPath,
      },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toHaveLength(1);
    expect((conversation.providerState as Record<string, unknown>).transcriptRootPath).toBe(
      path.join(tempHome, 'custom-codex-root', 'sessions'),
    );
  });

  it('does not open an out-of-root metadata path and re-resolves by thread id', async () => {
    const threadId = 'thread-untrusted-path';
    const trustedDir = path.join(tempHome, '.codex', 'sessions', '2026', '07', '11');
    const outsideDir = path.join(tempHome, 'synced-other-device');
    fs.mkdirSync(trustedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const trustedPath = path.join(trustedDir, `rollout-${threadId}.jsonl`);
    const outsidePath = path.join(outsideDir, `rollout-${threadId}.jsonl`);
    fs.writeFileSync(trustedPath, JSON.stringify({
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Trusted transcript.' }],
      },
    }));
    fs.writeFileSync(outsidePath, JSON.stringify({
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Untrusted transcript.' }],
      },
    }));
    const conversation: Conversation = {
      id: 'conv-untrusted-path',
      providerId: 'codex',
      title: 'Synced metadata path',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: outsidePath },
      messages: [],
    };

    await new CodexConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { HOME: tempHome } },
    );

    expect(conversation.messages.map(message => message.content)).toEqual(['Trusted transcript.']);
    expect((conversation.providerState as Record<string, unknown>).sessionFilePath).toBe(trustedPath);
  });

  it('accepts a metadata path under the explicitly configured Codex home', async () => {
    const configuredHome = path.join(tempHome, 'configured-codex-home');
    const transcriptPath = path.join(configuredHome, 'sessions', 'session.jsonl');
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(transcriptPath, JSON.stringify({
      timestamp: '2026-07-11T00:00:00.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Configured transcript.' }],
      },
    }));
    const conversation: Conversation = {
      id: 'conv-configured-path',
      providerId: 'codex',
      title: 'Configured path',
      createdAt: 1,
      lastActivityAt: 1,
      sessionId: 'configured-thread',
      providerState: { threadId: 'configured-thread', sessionFilePath: transcriptPath },
      messages: [],
    };

    await new CodexConversationHistoryService().hydrateConversationHistory(
      conversation,
      null,
      { environment: { CODEX_HOME: configuredHome, HOME: tempHome } },
    );

    expect(conversation.messages.map(message => message.content)).toEqual(['Configured transcript.']);
  });

  describe('buildForkProviderState', () => {
    let transcriptPath: string;
    let transcript: string;

    beforeEach(() => {
      const sessionsDir = path.join(tempHome, '.codex', 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      transcriptPath = path.join(sessionsDir, 'rollout-source-thread-id.jsonl');
      transcript = [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-2' } },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Hello' }],
          },
        },
        {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            id: 'msg_item',
            content: [{ type: 'output_text', text: 'Hi' }],
          },
        },
        { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-2' } },
      ].map(record => JSON.stringify(record)).join('\n');
      fs.writeFileSync(transcriptPath, transcript);
    });

    it('hydrates through the checkpoint without copying a running source turn or changing its file', async () => {
      transcript += '\n' + [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'running' } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Next' }] } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Partial' }] } },
      ].map(record => JSON.stringify(record)).join('\n');
      fs.writeFileSync(transcriptPath, transcript);
      const service = new CodexConversationHistoryService();
      const state = await service.buildForkProviderState('source-thread-id', 'turn-uuid-2', {
        sessionFilePath: transcriptPath,
        workspaceDependencyToolVersion: 1,
      });
      expect(state).toMatchObject({ workspaceDependencyToolVersion: 1 });
      const fork: Conversation = {
        id: 'fork',
        providerId: 'codex',
        title: 'Fork',
        createdAt: 1,
        lastActivityAt: 1,
        sessionId: null,
        messages: [],
        providerState: state,
      };
      await service.hydrateConversationHistory(fork, null);
      expect(fork.messages.map(message => message.content)).toEqual(['Hello', 'Hi']);
      expect(fs.readFileSync(transcriptPath, 'utf8')).toBe(transcript);
    });

    it.each(['msg_item', 'missing-turn'])(
      'rejects unavailable checkpoint %s during fork creation',
      async checkpoint => {
        const service = new CodexConversationHistoryService();
        await expect(service.buildForkProviderState(
          'source-thread-id',
          checkpoint,
          { sessionFilePath: transcriptPath },
        )).rejects.toThrow('Fork checkpoint not found');
      },
    );

    it('rejects an unavailable source during fork creation', async () => {
      fs.unlinkSync(transcriptPath);
      const service = new CodexConversationHistoryService();
      await expect(service.buildForkProviderState(
        'source-thread-id',
        'turn-uuid-2',
        { sessionFilePath: transcriptPath },
      )).rejects.toThrow('Fork checkpoint not found');
    });

    it('finds an archived source when its saved path has moved', async () => {
      const archive = path.join(tempHome, '.codex', 'archived_sessions');
      fs.mkdirSync(archive, { recursive: true });
      fs.renameSync(transcriptPath, path.join(archive, path.basename(transcriptPath)));
      const service = new CodexConversationHistoryService();
      const state = await service.buildForkProviderState(
        'source-thread-id',
        'turn-uuid-2',
        { sessionFilePath: transcriptPath },
      );
      const fork: Conversation = {
        id: 'fork',
        providerId: 'codex',
        title: 'Fork',
        createdAt: 1,
        lastActivityAt: 1,
        sessionId: null,
        messages: [],
        providerState: state,
      };
      await service.hydrateConversationHistory(fork, null);
      expect(fork.messages.map(message => message.content)).toEqual(['Hello', 'Hi']);
    });
  });

  describe('isPendingForkConversation', () => {
    it('returns true when forkSource exists, no threadId, no sessionId', () => {
      const service = new CodexConversationHistoryService();
      const conversation: Conversation = {
        id: 'conv-fork',
        providerId: 'codex',
        title: 'Pending Fork',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: 'source', resumeAt: 'turn-1' } },
        messages: [],
      };

      expect(service.isPendingForkConversation(conversation)).toBe(true);
    });

    it('returns false when threadId exists (established fork)', () => {
      const service = new CodexConversationHistoryService();
      const conversation: Conversation = {
        id: 'conv-fork-est',
        providerId: 'codex',
        title: 'Established Fork',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: {
          threadId: 'fork-thread-1',
          forkSource: { sessionId: 'source', resumeAt: 'turn-1' },
        },
        messages: [],
      };

      expect(service.isPendingForkConversation(conversation)).toBe(false);
    });

    it('returns false when no forkSource', () => {
      const service = new CodexConversationHistoryService();
      const conversation: Conversation = {
        id: 'conv-normal',
        providerId: 'codex',
        title: 'Normal',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: 'thread-1',
        providerState: { threadId: 'thread-1' },
        messages: [],
      };

      expect(service.isPendingForkConversation(conversation)).toBe(false);
    });
  });

  describe('resolveSessionIdForConversation', () => {
    it('falls back to forkSource.sessionId', () => {
      const service = new CodexConversationHistoryService();
      const conversation: Conversation = {
        id: 'conv-fork-resolve',
        providerId: 'codex',
        title: 'Fork Resolve',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: 'source-thread', resumeAt: 'turn-1' } },
        messages: [],
      };

      expect(service.resolveSessionIdForConversation(conversation)).toBe('source-thread');
    });

    it('prefers threadId over forkSource.sessionId', () => {
      const service = new CodexConversationHistoryService();
      const conversation: Conversation = {
        id: 'conv-fork-pref',
        providerId: 'codex',
        title: 'Fork Pref',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: {
          threadId: 'my-thread',
          forkSource: { sessionId: 'source-thread', resumeAt: 'turn-1' },
        },
        messages: [],
      };

      expect(service.resolveSessionIdForConversation(conversation)).toBe('my-thread');
    });
  });

  describe('resolveMissingConversationSession', () => {
    it('resets only the exact stale live thread identity and preserves replay evidence', async () => {
      const conversation: Conversation = {
        id: 'conv-missing-thread',
        providerId: 'codex',
        title: 'Missing thread',
        createdAt: 1,
        lastActivityAt: 1,
        sessionId: 'thread-missing',
        resumeAtMessageId: 'fork-checkpoint',
        providerState: {
          threadId: 'thread-missing',
          nativeConversationContextEstablished: true,
          pendingForkTarget: {
            threadId: 'thread-missing',
            sessionFilePath: '/codex/sessions/thread-missing.jsonl',
          },
          sessionFilePath: '/codex/sessions/thread-missing.jsonl',
          transcriptRootPath: '/codex/sessions',
          forkSource: {
            sessionId: 'thread-source',
            resumeAt: 'fork-checkpoint',
          },
          forkSourceSessionFilePath: '/codex/sessions/thread-source.jsonl',
          forkSourceTranscriptRootPath: '/codex/sessions',
          workspaceDependencyToolVersion: 1,
          futureProviderState: { token: 'keep-me' },
        },
        messages: [],
      };

      await expect(resolveMissingConversationSession(
        new CodexConversationHistoryService(),
        conversation,
        'thread-missing',
      )).resolves.toBe('reset');

      expect(conversation.sessionId).toBeNull();
      expect(conversation.resumeAtMessageId).toBe('fork-checkpoint');
      expect(conversation.providerState).toEqual({
        sessionFilePath: '/codex/sessions/thread-missing.jsonl',
        transcriptRootPath: '/codex/sessions',
        forkSource: {
          sessionId: 'thread-source',
          resumeAt: 'fork-checkpoint',
        },
        forkSourceSessionFilePath: '/codex/sessions/thread-source.jsonl',
        forkSourceTranscriptRootPath: '/codex/sessions',
        workspaceDependencyToolVersion: 1,
        futureProviderState: { token: 'keep-me' },
      });
    });

    it.each([
      ['another reported thread', 'thread-newer'],
      ['no reported thread', undefined],
    ])('preserves current state for %s', async (_case, missingSessionId) => {
      const providerState = {
        threadId: 'thread-current',
        nativeConversationContextEstablished: true,
        sessionFilePath: '/codex/sessions/thread-current.jsonl',
        futureProviderState: { token: 'keep-me' },
      };
      const conversation: Conversation = {
        id: 'conv-current-thread',
        providerId: 'codex',
        title: 'Current thread',
        createdAt: 1,
        lastActivityAt: 1,
        sessionId: 'thread-current',
        providerState,
        messages: [],
      };

      await expect(resolveMissingConversationSession(
        new CodexConversationHistoryService(),
        conversation,
        missingSessionId,
      )).resolves.toBe('preserve');

      expect(conversation.sessionId).toBe('thread-current');
      expect(conversation.providerState).toBe(providerState);
    });
  });

  describe('pending-fork hydration', () => {
    it('hydrates from source transcript truncated at resumeAt', async () => {
      const sourceThreadId = 'source-thread-pf';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      const transcriptPath = path.join(
        sessionsDir,
        `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`,
      );

      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-3' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:07.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:08.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-3' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-pf',
        providerId: 'codex',
        title: 'Pending Fork',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: sourceThreadId, resumeAt: 'turn-uuid-2' } },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      await service.hydrateConversationHistory(conversation, null);

      // Should only have messages from turn 1 and turn 2 (truncated at resumeAt)
      expect(conversation.messages).toHaveLength(4);
      expect(conversation.messages[0].content).toBe('Turn 1');
      expect(conversation.messages[1].content).toBe('Reply 1');
      expect(conversation.messages[2].content).toBe('Turn 2');
      expect(conversation.messages[3].content).toBe('Reply 2');
    });

    it('does not widen pending-fork history when resumeAt is missing', async () => {
      const sourceThreadId = 'source-thread-pf-missing';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-uuid-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reply 2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-uuid-2' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-pf-missing',
        providerId: 'codex',
        title: 'Pending Fork Missing Checkpoint',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: sourceThreadId, resumeAt: 'turn-uuid-missing' } },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      await service.hydrateConversationHistory(conversation, null);

      expect(conversation.messages).toEqual([]);
    });

    it('keeps in-memory messages on pending fork', async () => {
      const conversation: Conversation = {
        id: 'conv-pf-mem',
        providerId: 'codex',
        title: 'Pending Fork In Memory',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: { forkSource: { sessionId: 'nonexistent', resumeAt: 'turn-1' } },
        messages: [
          { id: 'msg-1', role: 'user', content: 'Cloned message', timestamp: Date.now() },
        ],
      };

      const service = new CodexConversationHistoryService();
      await service.hydrateConversationHistory(conversation, null);

      expect(conversation.messages).toHaveLength(1);
      expect(conversation.messages[0].content).toBe('Cloned message');
    });
  });

  describe('established-fork hydration', () => {
    it('hydrates as source prefix through resumeAt plus fork-only turns', async () => {
      const sourceThreadId = 'source-thread-ef';
      const forkThreadId = 'fork-thread-ef';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      // Source transcript: 3 turns
      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-3' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:06.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:07.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA3' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:08.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-3' } }),
        ].join('\n'),
        'utf-8',
      );

      // Fork transcript: copied turns 1-3 + new fork turn
      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
        [
          // Copied source turns (have same turn IDs)
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } }),
          // New fork-only turn
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'fork-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ForkQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ForkA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'fork-turn-1' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-ef',
        providerId: 'codex',
        title: 'Established Fork',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: {
          threadId: forkThreadId,
          sessionFilePath: path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
          forkSource: { sessionId: sourceThreadId, resumeAt: 'src-turn-2' },
        },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      await service.hydrateConversationHistory(conversation, null);

      // Expected: source prefix (turns 1+2) + fork-only turn
      // = SrcQ1, SrcA1, SrcQ2, SrcA2, ForkQ1, ForkA1
      expect(conversation.messages).toHaveLength(6);
      expect(conversation.messages[0].content).toBe('SrcQ1');
      expect(conversation.messages[1].content).toBe('SrcA1');
      expect(conversation.messages[2].content).toBe('SrcQ2');
      expect(conversation.messages[3].content).toBe('SrcA2');
      expect(conversation.messages[4].content).toBe('ForkQ1');
      expect(conversation.messages[5].content).toBe('ForkA1');
    });

    it('does not widen established-fork history when resumeAt is missing', async () => {
      const sourceThreadId = 'source-thread-ef-missing';
      const forkThreadId = 'fork-thread-ef-missing';
      const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
      fs.mkdirSync(sessionsDir, { recursive: true });

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${sourceThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-2' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:03.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:04.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA2' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:05.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-2' } }),
        ].join('\n'),
        'utf-8',
      );

      fs.writeFileSync(
        path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
        [
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'SrcQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SrcA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T00:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'src-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'fork-turn-1' } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:00.500Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ForkQ1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ForkA1' }] } }),
          JSON.stringify({ timestamp: '2026-03-27T01:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'fork-turn-1' } }),
        ].join('\n'),
        'utf-8',
      );

      const conversation: Conversation = {
        id: 'conv-ef-missing',
        providerId: 'codex',
        title: 'Established Fork Missing Checkpoint',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        sessionId: null,
        providerState: {
          threadId: forkThreadId,
          sessionFilePath: path.join(sessionsDir, `rollout-2026-03-27T00-00-00-${forkThreadId}.jsonl`),
          forkSource: { sessionId: sourceThreadId, resumeAt: 'src-turn-missing' },
        },
        messages: [],
      };

      const service = new CodexConversationHistoryService();
      await service.hydrateConversationHistory(conversation, null);

      expect(conversation.messages).toEqual([]);
    });
  });

  it('retries hydration after an empty transcript parse', async () => {
    const threadId = 'thread-789';
    const sessionsDir = path.join(tempHome, '.codex', 'sessions', '2026', '03', '27');
    fs.mkdirSync(sessionsDir, { recursive: true });

    const transcriptPath = path.join(
      sessionsDir,
      `rollout-2026-03-27T00-00-00-${threadId}.jsonl`,
    );

    fs.writeFileSync(transcriptPath, '', 'utf-8');

    const conversation: Conversation = {
      id: 'conv-3',
      providerId: 'codex',
      title: 'Eventually Written Transcript',
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      sessionId: threadId,
      providerState: { threadId, sessionFilePath: transcriptPath },
      messages: [],
    };

    const service = new CodexConversationHistoryService();
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages).toEqual([]);

    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: '2026-03-27T00:00:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Second prompt' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-03-27T00:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Second answer' }],
          },
        }),
      ].join('\n'),
      'utf-8',
    );

    await service.hydrateConversationHistory(conversation, null);

    expect(conversation.messages).toHaveLength(2);
    expect(conversation.messages[0]).toMatchObject({
      role: 'user',
      content: 'Second prompt',
    });
  });
});
