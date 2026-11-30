import { createHash } from 'node:crypto';

import type { Conversation } from '@/core/types';
import { HermesConversationHistoryService } from '@/providers/hermes/history/HermesConversationHistoryService';
import { loadHermesSessionMessages } from '@/providers/hermes/history/HermesHistoryStore';
import { buildHermesPrompt } from '@/providers/hermes/prompt/HermesPrompt';

jest.mock('@/providers/hermes/history/HermesHistoryStore', () => ({
  ...jest.requireActual('@/providers/hermes/history/HermesHistoryStore'),
  loadHermesSessionMessages: jest.fn().mockResolvedValue([
    { id: 'u1', userMessageId: 'u1', role: 'user', content: 'Hello Hermes', timestamp: 1 },
    { id: 'a1', assistantMessageId: 'a1', role: 'assistant', content: 'Hello back', timestamp: 2 },
  ]),
}));

describe('Hermes conversation history', () => {
  it('preserves native row order when command timestamps and system clock are not monotonic', async () => {
    jest.mocked(loadHermesSessionMessages).mockResolvedValueOnce([
      { id: 'u', role: 'user', content: 'Question', timestamp: 3000 },
      { id: 'a', role: 'assistant', content: 'Answer', timestamp: 1000 },
    ]);
    const conversation: Conversation = { id: 'c', providerId: 'hermes', sessionId: 's1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [],
      providerState: { hermesCommandHistory: { sessionId: 's1', messages: [{ id: 'cmd', role: 'user', content: '/version', timestamp: 2000 }] } } };
    await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null);
    expect(conversation.messages.filter(message => ['u', 'a'].includes(message.id)).map(message => message.id)).toEqual(['u', 'a']);
  });
  it('does not restore a compaction summary from previously stored command metadata', async () => {
    const summary = '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---';
    const conversation: Conversation = { id: 'c1', providerId: 'hermes', sessionId: 's1', title: 'Hermes', createdAt: 1, lastActivityAt: 4, messages: [],
      providerState: { hermesCommandHistory: { sessionId: 's1', messages: [
        { id: 'u2', role: 'user', content: '/compact', timestamp: 3 },
        { id: 'a2', role: 'assistant', content: summary, timestamp: 4 },
      ] } } };
    await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null);
    expect(conversation.messages.some(message => message.content === summary)).toBe(false);
  });
  it('creates a native full-session fork and preserves command history for the child', async () => {
    const fork = jest.fn().mockResolvedValue('child-session');
    const service = new HermesConversationHistoryService(fork);
    const commandHistory = { sessionId: 'source-session', messages: [{ id: 'u', role: 'user', content: '/version', timestamp: 1 }] };
    const source = { hermesCommandHistory: commandHistory, hermesWriteDiffHistory: { sessionId: 'source-session', entries: [] } };
    const state = await service.buildForkProviderState('source-session', 'latest-assistant', source, '/vault', {
      environment: { HERMES_HOME: '/isolated' }, hostPlatform: 'darwin', vaultPath: '/vault', settings: {},
    });
    expect(fork).toHaveBeenCalledWith(expect.objectContaining({ sourceSessionId: 'source-session', cwd: '/vault' }));
    expect(state).toMatchObject({ sessionId: 'child-session', hermesCommandHistory: { ...commandHistory, sessionId: 'child-session' } });
    expect(state.hermesWriteDiffHistory).toBeUndefined();
    expect(service.resolveSessionIdForConversation({ sessionId: null, providerState: state } as never)).toBe('child-session');
  });
  it('persists and restores native slash command turns that Hermes omits from its database', async () => {
    const service = new HermesConversationHistoryService();
    const conversation: Conversation = { id: 'c1', providerId: 'hermes', sessionId: 's1', title: 'Hermes', createdAt: 1, lastActivityAt: 5, messages: [
      { id: 'u1', role: 'user', content: 'Hello Hermes', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'Hello back', timestamp: 2 },
      { id: 'u2', role: 'user', content: '/version', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: 'Hermes Agent v0.18.0', timestamp: 4 },
    ] };
    const providerState = service.buildPersistedProviderState(conversation);
    const restored: Conversation = { ...conversation, messages: [], providerState };
    await service.hydrateConversationHistory(restored, null);
    expect(restored.messages.map(message => message.content)).toEqual(['Hello Hermes', 'Hello back', '/version', 'Hermes Agent v0.18.0']);
    const unrelatedSession: Conversation = { ...restored, sessionId: 's2', messages: [] };
    await service.hydrateConversationHistory(unrelatedSession, null);
    expect(unrelatedSession.messages.map(message => message.content)).toEqual(['Hello Hermes', 'Hello back']);
  });
  it('hydrates a saved session before the restored conversation is rendered', async () => {
    const conversation: Conversation = { id: 'c1', providerId: 'hermes', sessionId: 's1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [] };
    await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null, { environment: { HERMES_HOME: '/isolated' } });
    expect(conversation.messages.map(message => message.content)).toEqual(['Hello Hermes', 'Hello back']);
  });
  it('restores a saved Write diff only for the exact native session and tool occurrence', async () => {
    const filePath = '/vault/note.md';
    const before = '# Heading\nbefore\ntail\n';
    const after = '# Heading\nafter\ntail\n';
    const result = JSON.stringify({ bytes_written: Buffer.byteLength(after), resolved_path: filePath });
    const tool = { id: 'native-write', name: 'Write', input: { file_path: filePath }, status: 'completed' as const, result,
      providerPayload: { rawName: 'write_file', rawInput: { path: filePath, content: after } } };
    const nativeMessages = () => [1, 2].map(row => ({
      id: `a${row}`, timestamp: row, content: '', role: 'assistant' as const,
      toolCalls: [{ ...tool, providerPayload: { ...tool.providerPayload } }],
    }));
    const fingerprint = createHash('sha256').update(JSON.stringify([filePath, after, result])).digest('hex');
    const providerState = { hermesWriteDiffHistory: { sessionId: 's1', entries: [
      { messageId: 'a1', toolId: 'native-write', fingerprint, diff: { filePath, oldText: before } },
    ] } };
    const service = new HermesConversationHistoryService();
    const conversation: Conversation = { id: 'c1', providerId: 'hermes', sessionId: 's1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [], providerState };
    jest.mocked(loadHermesSessionMessages).mockResolvedValueOnce(nativeMessages());
    await service.hydrateConversationHistory(conversation, null);
    expect(conversation.messages[0].toolCalls?.[0].diffData).toEqual({ filePath, stats: { added: 1, removed: 1 }, diffLines: [
      { type: 'equal', text: '# Heading', oldLineNum: 1, newLineNum: 1 },
      { type: 'delete', text: 'before', oldLineNum: 2 },
      { type: 'insert', text: 'after', newLineNum: 2 },
      { type: 'equal', text: 'tail', oldLineNum: 3, newLineNum: 3 },
    ] });
    expect(conversation.messages[1].toolCalls?.[0].diffData).toBeUndefined();
    expect(service.buildPersistedProviderState(conversation)).toEqual(providerState);
    expect(service.buildPersistedProviderState({ ...conversation, messages: [] }, { preserveProviderState: true })).toEqual(providerState);

    const changed: Conversation = { ...conversation, messages: [] };
    const changedNative = nativeMessages();
    changedNative[0].toolCalls[0].providerPayload.rawInput = { path: filePath, content: 'other' };
    jest.mocked(loadHermesSessionMessages).mockResolvedValueOnce(changedNative);
    await service.hydrateConversationHistory(changed, null);
    expect(changed.messages.map(message => message.toolCalls?.[0].diffData)).toEqual([undefined, undefined]);

    const unrelated: Conversation = { ...conversation, sessionId: 's2', messages: [] };
    jest.mocked(loadHermesSessionMessages).mockResolvedValueOnce(nativeMessages());
    await service.hydrateConversationHistory(unrelated, null);
    expect(unrelated.messages[0].toolCalls?.[0].diffData).toBeUndefined();
  });
  it.each([
    { scenario: 'one saved and one native match', savedRows: 1, nativeRows: 1, matches: 1 },
    { scenario: 'two saved matches', savedRows: 2, nativeRows: 1, matches: 0 },
    { scenario: 'two native matches', savedRows: 1, nativeRows: 2, matches: 0 },
  ])('reconciles renumbered Write records with $scenario', async ({ savedRows, nativeRows, matches }) => {
    const filePath = '/vault/note.md';
    const after = 'written content';
    const toolId = 'native-tool-id';
    const result = JSON.stringify({ bytes_written: Buffer.byteLength(after), resolved_path: filePath });
    const fingerprint = createHash('sha256').update(JSON.stringify([filePath, after, result])).digest('hex');
    const entries = Array.from({ length: savedRows }, (_, index) => ({ messageId: `old-row-${index}`, toolId, fingerprint, diff: { filePath, oldText: 'old content' } }));
    const providerState = { hermesWriteDiffHistory: { sessionId: 's1', entries } };
    const conversation: Conversation = { id: 'c1', providerId: 'hermes', sessionId: 's1', title: 'Hermes', createdAt: 1, lastActivityAt: 2, messages: [], providerState };
    const messages = Array.from({ length: nativeRows }, (_, index) => ({ id: `new-row-${index}`, timestamp: index, content: '', role: 'assistant' as const,
      toolCalls: [{ id: toolId, name: 'Write', input: { file_path: filePath }, status: 'completed' as const, result,
        providerPayload: { rawName: 'write_file', rawInput: { path: filePath, content: after } } }] }));
    jest.mocked(loadHermesSessionMessages).mockResolvedValueOnce(messages);

    await new HermesConversationHistoryService().hydrateConversationHistory(conversation, null);

    const diffs = conversation.messages.flatMap(message => message.toolCalls ?? []).flatMap(tool => tool.diffData ? [tool.diffData] : []);
    expect(diffs).toEqual(Array.from({ length: matches }, () => ({ filePath, stats: { added: 1, removed: 1 }, diffLines: [
      { type: 'delete', text: 'old content', oldLineNum: 1 }, { type: 'insert', text: after, newLineNum: 1 },
    ] })));
  });
  it('matches only exact accepted screenshot placeholders and unbound records', () => {
    const service = new HermesConversationHistoryService();
    const message = { id: 'u', role: 'user', content: 'Picture\n[screenshot]', timestamp: 1 } as const;
    const record = { state: 'accepted', canonicalText: 'Picture', images: [{ id: 'image' }] } as never;
    expect(service.matchesLossyUserInput(message, record)).toBe(true);
    expect(service.matchesLossyUserInput({ ...message, content: 'Different\n[screenshot]' }, record)).toBe(false);
    expect(service.matchesLossyUserInput({ ...message, content: 'Picture\n[screenshot]\n[screenshot]' }, record)).toBe(false);
    expect(service.matchesLossyUserInput(message, { ...record as object, state: 'staged' } as never)).toBe(false);
  });
  it('matches the exact native prompt including attached file context', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: 'Picture', context: { contextFiles: ['Notes/a.md'] }, images: [{ id: 'image' }] } as never;
    const message = { id: 'u', role: 'user', content: 'Picture\n\n<context_files>\n<context_file path="Notes/a.md" />\n</context_files>\n[screenshot]', timestamp: 1 } as const;
    expect(service.matchesLossyUserInput(message, record)).toBe(true);
    expect(service.matchesLossyUserInput({ ...message, content: message.content.replace('Notes/a.md', 'Notes/b.md') }, record)).toBe(false);
  });
  it('reconciles explicit skill prompts so internal instructions are not displayed as user text', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: '$skill:review Check this', images: [] } as never;
    const text = '$skill:review Check this\n\nUse the skill_view tool to load these explicitly selected skills before proceeding: review. If a skill is unavailable, report that instead of guessing its instructions.';
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: text, timestamp: 1 }, record)).toBe(true);
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: text.replace('review.', 'another.'), timestamp: 1 }, record)).toBe(false);
  });
  it('reconciles workspace skill prompts when native history contains appended instructions', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: '$skill:workspace/review Check this', images: [] } as never;
    const text = '$skill:workspace/review Check this\n\nUse the read_file tool to load these explicitly selected workspace skills before proceeding: .agents/skills/review/SKILL.md. If a skill is unavailable, report that instead of guessing its instructions.';
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: text, timestamp: 1 }, record)).toBe(true);
  });
  it('reconciles collision-safe native skill paths after restart', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: '$skill:native/alpha/review Check this', images: [] } as never;
    const text = '$skill:native/alpha/review Check this\n\nUse the skill_view tool to load these explicitly selected skills before proceeding: alpha/review. If a skill is unavailable, report that instead of guessing its instructions.';
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: text, timestamp: 1 }, record)).toBe(true);
  });
  it('reconciles native skill paths with Unicode and dotted names', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: '$skill:native/分类.v1/审查 Check this', images: [] } as never;
    const text = '$skill:native/分类.v1/审查 Check this\n\nUse the skill_view tool to load these explicitly selected skills before proceeding: 分类.v1/审查. If a skill is unavailable, report that instead of guessing its instructions.';
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: text, timestamp: 1 }, record)).toBe(true);
  });
  it('reconciles historical skill prompts from before browser and canvas context support', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: '$skill:review Check this', images: [], context: {
      currentNote: { path: 'note.md', content: 'unsaved text' },
      browserSelection: { source: 'browser', selectedText: 'Page selection' },
      canvasSelection: { canvasPath: 'board.canvas', nodeIds: ['node'] },
    } } as never;
    const text = '$skill:review Check this\n\nUse the skill_view tool to load these explicitly selected skills before proceeding: review. If a skill is unavailable, report that instead of guessing its instructions.\n\n<linked_note path="note.md" />';
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: text, timestamp: 1 }, record)).toBe(true);
    const request = record as { canonicalText: string; context: never };
    const modern = buildHermesPrompt({ input: [{ type: 'text', text: request.canonicalText }], context: request.context });
    expect(service.matchesLossyUserInput({ id: 'u', role: 'user', content: (modern[0] as { text: string }).text, timestamp: 1 }, record)).toBe(true);
  });
  it('matches attached images when native history includes external directory hints omitted from the ledger', () => {
    const service = new HermesConversationHistoryService();
    const record = { state: 'accepted', canonicalText: 'Inspect', images: [{ id: 'image' }] } as never;
    const message = { id: 'u', role: 'user', timestamp: 1,
      content: 'Inspect\n\n<context_files>\n<context_file path="/outside/project" />\n</context_files>\n[screenshot]' } as const;
    expect(service.matchesLossyUserInput(message, record)).toBe(true);
    const both = { ...message, content: message.content.replace('\n[screenshot]', '\n\n<context_files>\n<context_file path="/outside/second" />\n</context_files>\n[screenshot]') };
    expect(service.matchesLossyUserInput(both, record)).toBe(true);
    expect(service.matchesLossyUserInput({ ...message, content: message.content.replace('Inspect', 'Other') }, record)).toBe(false);
    expect(service.matchesLossyUserInput({ ...message, content: message.content.replace('/outside/project', '/outside/" /><evil') }, record)).toBe(false);
    expect(service.matchesLossyUserInput({ ...message, content: message.content.replace('[screenshot]', '[screenshot]\n[screenshot]') }, record)).toBe(false);
  });
});
