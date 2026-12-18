import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { Conversation } from '@/core/types';
import { ClaudeConversationHistoryService } from '@/providers/claude/history/ClaudeConversationHistoryService';
import * as historyStore from '@/providers/claude/history/ClaudeHistoryStore';
import type { SDKSessionLocation } from '@/providers/claude/history/sdkSessionPaths';

function createConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conversation-1',
    providerId: 'claude',
    title: 'Conversation',
    createdAt: 1,
    lastActivityAt: 1,
    sessionId: 'session-1',
    messages: [],
    ...overrides,
  };
}

describe('ClaudeConversationHistoryService', () => {
  describe('legacy conversation backup recovery', () => {
    it('reads a matching safe session id from the metadata header', () => {
      const content = [
        JSON.stringify({
          type: 'meta',
          id: 'conversation-1',
          sessionId: 'recovered-session',
        }),
        JSON.stringify({ type: 'message', message: { content: 'History' } }),
      ].join('\r\n');

      expect(historyStore.parseLegacyConversationSessionId(
        content,
        'conversation-1',
      )).toBe('recovered-session');
    });

    it.each([
      ['mismatched conversation', { type: 'meta', id: 'other', sessionId: 'session-1' }],
      ['cleared session', { type: 'meta', id: 'conversation-1', sessionId: null }],
      ['unsafe session', { type: 'meta', id: 'conversation-1', sessionId: '../session' }],
    ])('rejects a %s header', (_label, header) => {
      expect(historyStore.parseLegacyConversationSessionId(
        JSON.stringify(header),
        'conversation-1',
      )).toBeNull();
    });
  });

  describe('getConversationSessionAvailability', () => {
    it('reports a missing native session', async () => {
      const availabilitySpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValue({ availability: 'missing' });
      const service = new ClaudeConversationHistoryService();

      await expect(service.getConversationSessionAvailability(
        createConversation(),
        '/vault',
      )).resolves.toBe('missing');
      expect(availabilitySpy).toHaveBeenCalledWith('/vault', 'session-1');

      availabilitySpy.mockRestore();
    });

    it('reports an available native session', async () => {
      const availabilitySpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValue({ availability: 'available', sessionPath: '/vault/session-1.jsonl' });
      const service = new ClaudeConversationHistoryService();

      await expect(service.getConversationSessionAvailability(
        createConversation(),
        '/vault',
      )).resolves.toBe('available');

      availabilitySpy.mockRestore();
    });

    it('uses the effective SDK environment when locating a native session', async () => {
      const availabilitySpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValue({ availability: 'available', sessionPath: '/custom/session-1.jsonl' });
      const service = new ClaudeConversationHistoryService();
      const pathContext = {
        environment: { CLAUDE_CONFIG_DIR: '/custom/claude' },
        vaultPath: '/vault',
      };

      await service.getConversationSessionAvailability(
        createConversation(),
        '/vault',
        pathContext,
      );

      expect(availabilitySpy).toHaveBeenCalledWith('/vault', 'session-1', pathContext);
      availabilitySpy.mockRestore();
    });

    it('reports a native session from a previous vault path as relocated', async () => {
      const availabilitySpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValue({
          availability: 'relocated',
          sessionPath: '/old-vault/session-1.jsonl',
        });
      const service = new ClaudeConversationHistoryService();

      await expect(service.getConversationSessionAvailability(
        createConversation(),
        '/vault',
      )).resolves.toBe('relocated');

      availabilitySpy.mockRestore();
    });

    it('preserves conversations without a resumable session', async () => {
      const availabilitySpy = jest.spyOn(historyStore, 'locateSDKSession');
      const service = new ClaudeConversationHistoryService();

      await expect(service.getConversationSessionAvailability(
        createConversation({ sessionId: null }),
        '/vault',
      )).resolves.toBe('unknown');
      expect(availabilitySpy).not.toHaveBeenCalled();

      availabilitySpy.mockRestore();
    });

    it('checks the source session for a pending fork', async () => {
      const availabilitySpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValue({ availability: 'missing' });
      const service = new ClaudeConversationHistoryService();

      await expect(service.getConversationSessionAvailability(
        createConversation({
          sessionId: null,
          providerState: {
            forkSource: { sessionId: 'source-session', resumeAt: 'assistant-1' },
          },
        }),
        '/vault',
      )).resolves.toBe('missing');
      expect(availabilitySpy).toHaveBeenCalledWith('/vault', 'source-session');

      availabilitySpy.mockRestore();
    });
  });

  describe('recoverConversationModelSelection', () => {
    it('recovers the model at the resume checkpoint without reading older segments', async () => {
      const locationsSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([
          ['session-previous', {
            availability: 'available',
            sessionPath: '/vault/session-previous.jsonl',
          }],
          ['session-current', {
            availability: 'available',
            sessionPath: '/vault/session-current.jsonl',
          }],
        ]));
      const modelSpy = jest.spyOn(historyStore, 'loadSDKSessionModel')
        .mockImplementation(async (_vault, id) => (
          id === 'session-current' ? 'claude-opus-4-6' : 'claude-sonnet-4-5'
        ));
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        sessionId: 'session-current',
        resumeAtMessageId: 'assistant-checkpoint',
        providerState: {
          previousProviderSessionIds: ['session-previous'],
          providerSessionId: 'session-current',
        },
      });

      await expect(service.recoverConversationModelSelection(
        conversation,
        '/vault',
      )).resolves.toBe('claude-code/claude-opus-4-6');
      expect(locationsSpy).toHaveBeenCalledWith('/vault', ['session-current']);
      expect(modelSpy).toHaveBeenCalledTimes(1);
      expect(modelSpy).toHaveBeenCalledWith(
        '/vault',
        'session-current',
        'assistant-checkpoint',
        '/vault/session-current.jsonl',
        undefined,
      );

      locationsSpy.mockRestore();
      modelSpy.mockRestore();
    });

    it('does not recover an older model when the current segment is unresolved', async () => {
      const locationsSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([
          ['session-previous', {
            availability: 'available',
            sessionPath: '/vault/session-previous.jsonl',
          }],
          ['session-current', {
            availability: 'available',
            sessionPath: '/vault/session-current.jsonl',
          }],
        ]));
      const modelSpy = jest.spyOn(historyStore, 'loadSDKSessionModel')
        .mockImplementation(async (_vault, id) => id === 'session-previous' ? 'claude-sonnet-4-5' : null);
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        sessionId: 'session-current',
        resumeAtMessageId: 'missing-checkpoint',
        providerState: {
          previousProviderSessionIds: ['session-previous'],
          providerSessionId: 'session-current',
        },
      });

      await expect(service.recoverConversationModelSelection(
        conversation,
        '/vault',
      )).resolves.toBeNull();

      expect(modelSpy).toHaveBeenCalledTimes(1);

      locationsSpy.mockRestore();
      modelSpy.mockRestore();
    });

    it('does not recover an older model when the final preserved segment is unresolved', async () => {
      const locationsSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([
          ['session-older', {
            availability: 'available',
            sessionPath: '/vault/session-older.jsonl',
          }],
          ['session-newest', {
            availability: 'available',
            sessionPath: '/vault/session-newest.jsonl',
          }],
        ]));
      const modelSpy = jest.spyOn(historyStore, 'loadSDKSessionModel')
        .mockImplementation(async (_vault, id) => id === 'session-older' ? 'claude-sonnet-4-5' : null);
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        sessionId: null,
        providerState: {
          previousProviderSessionIds: ['session-older', 'session-newest'],
        },
      });

      await expect(service.recoverConversationModelSelection(
        conversation,
        '/vault',
      )).resolves.toBeNull();

      expect(modelSpy).toHaveBeenCalledTimes(1);

      locationsSpy.mockRestore();
      modelSpy.mockRestore();
    });
  });

  describe('prepareRelocatedConversationSession', () => {
    it('clears the resume pointer and retains the session for history replay', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        providerState: {
          providerSessionId: 'session-1',
          previousProviderSessionIds: ['session-previous'],
        },
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(
          sessionIds.map(sessionId => [sessionId, {
            availability: 'available' as const,
            sessionPath: `/vault/${sessionId}.jsonl`,
          }]),
        ));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({ messages: [], skippedLines: 0 });

      await expect(service.prepareRelocatedConversationSession(
        conversation,
        '/vault',
      )).resolves.toBe(true);
      expect(conversation.sessionId).toBeNull();
      expect(conversation.providerState).toEqual({
        previousProviderSessionIds: ['session-previous', 'session-1'],
      });

      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('does not clear resume metadata while an older segment is inaccessible', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        providerState: {
          providerSessionId: 'session-1',
          previousProviderSessionIds: ['session-previous'],
        },
      });
      const currentLocationSpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValue({
          availability: 'relocated',
          sessionPath: '/old-project/session-1.jsonl',
        });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['session-previous', { availability: 'unknown' }]]));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({ messages: [], skippedLines: 0 });

      await service.getConversationSessionAvailability(conversation, '/vault');
      await expect(service.prepareRelocatedConversationSession(
        conversation,
        '/vault',
      )).resolves.toBe(false);

      expect(conversation.sessionId).toBe('session-1');
      expect(conversation.providerState).toEqual({
        providerSessionId: 'session-1',
        previousProviderSessionIds: ['session-previous'],
      });

      currentLocationSpy.mockRestore();
      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });
  });

  describe('resolveMissingConversationSession', () => {
    it('deletes only when every transcript segment is definitively missing', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['session-1', { availability: 'missing' }]]));

      await expect(service.resolveMissingConversationSession(
        conversation,
        '/vault',
        'session-1',
      )).resolves.toBe('delete');
      expect(conversation.sessionId).toBe('session-1');

      locationSpy.mockRestore();
    });

    it('resets the resume pointer when an older segment is inaccessible', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        providerState: {
          providerSessionId: 'session-1',
          previousProviderSessionIds: ['session-previous'],
        },
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([
          ['session-previous', { availability: 'unknown' }],
          ['session-1', { availability: 'missing' }],
        ]));

      await expect(service.resolveMissingConversationSession(
        conversation,
        '/vault',
        'session-1',
      )).resolves.toBe('reset');
      expect(conversation.sessionId).toBeNull();
      expect(conversation.providerState).toEqual({
        previousProviderSessionIds: ['session-previous'],
      });

      locationSpy.mockRestore();
    });
  });

  describe('hydrateConversationHistory', () => {
    it('hydrates a pending fork and its model from the selected branch after the source changes', async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-fork-'));
      const vault = path.join(root, 'vault');
      const context = { environment: { CLAUDE_CONFIG_DIR: root } };
      const dir = path.join(historyStore.getSDKProjectsPath(context), historyStore.encodeVaultPathForSDK(vault));
      await fs.mkdir(dir, { recursive: true });
      const records = [
        { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'Original' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { model: 'old-model', content: [{ type: 'text', text: 'First' }] } },
        { type: 'user', uuid: 'u2', parentUuid: 'a1', message: { content: 'Fork' } },
        { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { model: 'fork-model', content: [{ type: 'text', text: 'Fork answer' }] } },
        { type: 'user', uuid: 'u3', parentUuid: 'a1', message: { content: 'New branch' } },
        { type: 'assistant', uuid: 'a3', parentUuid: 'u3', message: { model: 'new-model', content: [{ type: 'text', text: 'New answer' }] } },
      ];
      try {
        await fs.writeFile(path.join(dir, 'source-session.jsonl'), records.map((record, i) => JSON.stringify({ ...record, timestamp: new Date(1000 * (i + 1)).toISOString() })).join('\n') + '\n');
        const service = new ClaudeConversationHistoryService();
        const conversation = createConversation({ sessionId: null, providerState: service.buildForkProviderState('source-session', 'a2') });
        await service.hydrateConversationHistory(conversation, vault, context);
        expect(conversation.messages.map(message => message.content)).toEqual(['Original', 'First', 'Fork', 'Fork answer']);
        await expect(service.recoverConversationModelSelection(conversation, vault, context)).resolves.toBe('claude-code/fork-model');
      } finally { await fs.rm(root, { recursive: true, force: true }); }
    });

    it.each(['missing', 'unknown', 'error', 'skipped'] as const)(
      'retains unmatched cached messages when history has a %s segment', async fault => {
        const cached = { id: 'cached-user', role: 'user' as const, content: 'Retained question', timestamp: 1 };
        const conversation = createConversation({
          messages: [cached, { id: 'native-answer', role: 'assistant', content: 'Answer', timestamp: 2 }],
          providerState: { previousProviderSessionIds: ['previous'], providerSessionId: 'session-1' },
        });
        const locations = jest.spyOn(historyStore, 'locateSDKSessions').mockResolvedValue(new Map([
          ['previous', fault === 'missing' || fault === 'unknown'
            ? { availability: fault }
            : { availability: 'available', sessionPath: '/vault/previous.jsonl' }],
          ['session-1', { availability: 'available', sessionPath: '/vault/session-1.jsonl' }],
        ]));
        const signature = jest.spyOn(historyStore, 'getSDKSessionSignature').mockResolvedValue('partial');
        const load = jest.spyOn(historyStore, 'loadSDKSessionMessages').mockImplementation(async (_vault, id) => ({
          messages: id === 'session-1'
            ? [{ id: 'native-answer', role: 'assistant', content: 'Answer', timestamp: 2 }] : [],
          skippedLines: id === 'previous' && fault === 'skipped' ? 1 : 0,
          ...(id === 'previous' && fault === 'error' ? { error: 'EIO' } : {}),
        }));
        try {
          await new ClaudeConversationHistoryService().hydrateConversationHistory(conversation, '/vault');
          expect(conversation.messages).toContainEqual(cached);
        } finally {
          locations.mockRestore(); signature.mockRestore(); load.mockRestore();
        }
      },
    );

    it('replaces confirmed live projections while retaining pending input and unconsumed notifications', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({ messages: [
        { id: 'local-user', role: 'user', content: 'Question', timestamp: 1, userMessageId: 'local-send' },
        { id: 'local-answer', role: 'assistant', content: 'Answer', timestamp: 2, assistantMessageId: 'native-answer' },
        { id: 'unconsumed', role: 'assistant', content: '', timestamp: 3,
          contentBlocks: [{ type: 'task_notification', content: 'Another task finished' }] },
        { id: 'consumed', role: 'assistant', content: '', timestamp: 4,
          contentBlocks: [{ type: 'task_notification', content: 'Task finished' }] },
        { id: 'local-auto', role: 'assistant', content: 'Done', timestamp: 5, assistantMessageId: 'native-auto' },
        { id: 'pending', role: 'user', content: 'Next question', timestamp: 6 },
      ] });
      const locations = jest.spyOn(historyStore, 'locateSDKSessions').mockResolvedValue(new Map([
        ['session-1', { availability: 'available', sessionPath: '/vault/session-1.jsonl' }],
      ]));
      const signature = jest.spyOn(historyStore, 'getSDKSessionSignature').mockResolvedValue('complete');
      const load = jest.spyOn(historyStore, 'loadSDKSessionMessages').mockResolvedValue({ messages: [
        { id: 'native-user', role: 'user', content: 'Question', timestamp: 1, userMessageId: 'native-user' },
        { id: 'native-answer', role: 'assistant', content: 'Answer', timestamp: 2, assistantMessageId: 'native-answer' },
        { id: 'native-auto', role: 'assistant', content: 'Done', timestamp: 5, assistantMessageId: 'native-auto',
          contentBlocks: [{ type: 'task_notification', content: 'Task finished' }] },
      ], skippedLines: 0 });
      try {
        await service.hydrateConversationHistory(conversation, '/vault');
        expect(conversation.messages.map(message => message.id)).toEqual([
          'native-user', 'native-answer', 'unconsumed', 'native-auto', 'pending',
        ]);
      } finally {
        locations.mockRestore(); signature.mockRestore(); load.mockRestore();
      }
    });

    it('keeps native transcript order and places cached-only messages between their shared anchors', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        messages: [
          { id: 'native-a', role: 'assistant', content: 'First native response', timestamp: 10, assistantMessageId: 'native-a' },
          { id: 'cached-note', role: 'assistant', content: 'Cached notification', timestamp: 100,
            contentBlocks: [{ type: 'task_notification', content: 'Cached notification' }] },
          { id: 'native-b', role: 'assistant', content: 'Second native response', timestamp: 90, assistantMessageId: 'native-b' },
        ],
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['session-1', {
          availability: 'available',
          sessionPath: '/vault/session-1.jsonl',
        }]]));
      const signatureSpy = jest.spyOn(historyStore, 'getSDKSessionSignature').mockResolvedValue('size:200:mtime:2');
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [
          { id: 'native-a', role: 'assistant', content: 'First native response', timestamp: 10, assistantMessageId: 'native-a' },
          { id: 'native-b', role: 'assistant', content: 'Second native response', timestamp: 1, assistantMessageId: 'native-b' },
        ],
        skippedLines: 0,
      });

      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.id)).toEqual([
        'native-a', 'cached-note', 'native-b',
      ]);

      locationSpy.mockRestore();
      signatureSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('rehydrates a released transcript even when the file signature is unchanged', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const locations = jest.spyOn(historyStore, 'locateSDKSessions').mockResolvedValue(new Map([
        ['session-1', { availability: 'available', sessionPath: '/vault/session-1.jsonl' }],
      ]));
      const signature = jest.spyOn(historyStore, 'getSDKSessionSignature').mockResolvedValue('unchanged');
      const load = jest.spyOn(historyStore, 'loadSDKSessionMessages').mockResolvedValue({
        messages: [{ id: 'm', role: 'user', content: 'Native', timestamp: 1 }], skippedLines: 0,
      });
      try {
        await service.hydrateConversationHistory(conversation, '/vault');
        expect(conversation.messages[0].content).toBe('Native');
        conversation.messages = [];
        await service.hydrateConversationHistory(conversation, '/vault');
        expect(conversation.messages[0].content).toBe('Native');
        expect(load).toHaveBeenCalledTimes(2);
      } finally {
        load.mockRestore();
        locations.mockRestore();
        signature.mockRestore();
      }
    });

    it('reloads the live transcript when an external process appends a turn', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['session-1', {
          availability: 'available',
          sessionPath: '/vault/session-1.jsonl',
        }]]));
      const signatureSpy = jest.spyOn(historyStore, 'getSDKSessionSignature')
        .mockResolvedValueOnce('size:100:mtime:1')
        .mockResolvedValueOnce('size:200:mtime:2');
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValueOnce({
          messages: [{
            id: 'message-1',
            role: 'user',
            content: 'First turn',
            timestamp: 1,
          }],
          skippedLines: 0,
        })
        .mockResolvedValueOnce({
          messages: [
            {
              id: 'message-1',
              role: 'user',
              content: 'First turn',
              timestamp: 1,
            },
            {
              id: 'message-2',
              role: 'assistant',
              content: 'External turn',
              timestamp: 2,
            },
          ],
          skippedLines: 0,
        });

      await service.hydrateConversationHistory(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.content)).toEqual([
        'First turn',
        'External turn',
      ]);
      expect(signatureSpy).toHaveBeenCalledTimes(2);
      expect(loadSpy).toHaveBeenCalledTimes(2);

      locationSpy.mockRestore();
      signatureSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('does not reload an unchanged live transcript', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['session-1', {
          availability: 'available',
          sessionPath: '/vault/session-1.jsonl',
        }]]));
      const signatureSpy = jest.spyOn(historyStore, 'getSDKSessionSignature')
        .mockResolvedValue('size:100:mtime:1');
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({
          messages: [{
            id: 'message-1',
            role: 'assistant',
            content: 'Stable history',
            timestamp: 1,
          }],
          skippedLines: 0,
        });

      await service.hydrateConversationHistory(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.content)).toEqual(['Stable history']);
      expect(signatureSpy).toHaveBeenCalledTimes(2);
      expect(loadSpy).toHaveBeenCalledTimes(1);

      locationSpy.mockRestore();
      signatureSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('deduplicates local messages against transcript messages by provider ids', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        messages: [{
          id: 'local-user-message',
          role: 'user',
          content: 'Prompt',
          timestamp: 1,
          userMessageId: 'native-user-message',
          images: [{ id: 'image', name: 'note.png', mediaType: 'image/png', data: 'cached-image', size: 12, source: 'paste' }],
        }],
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['session-1', {
          availability: 'available',
          sessionPath: '/vault/session-1.jsonl',
        }]]));
      const signatureSpy = jest.spyOn(historyStore, 'getSDKSessionSignature')
        .mockResolvedValueOnce('size:100:mtime:1')
        .mockResolvedValueOnce('size:200:mtime:2');
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValueOnce({
          messages: [{
            id: 'native-user-message',
            role: 'user',
            content: 'Prompt',
            timestamp: 1,
            userMessageId: 'native-user-message',
          }],
          skippedLines: 0,
        })
        .mockResolvedValueOnce({
          messages: [
            {
              id: 'native-user-message',
              role: 'user',
              content: 'Prompt',
              timestamp: 1,
              userMessageId: 'native-user-message',
            },
            {
              id: 'native-assistant-message',
              role: 'assistant',
              content: 'Answer from another process',
              timestamp: 2,
              assistantMessageId: 'native-assistant-message',
            },
          ],
          skippedLines: 0,
        });

      await service.hydrateConversationHistory(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.id)).toEqual([
        'native-user-message',
        'native-assistant-message',
      ]);

      expect(conversation.messages[0].images?.[0].data).toBe('cached-image');

      locationSpy.mockRestore();
      signatureSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('recovers an unlinked native transcript from the conversation timestamps', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        sessionId: null,
        providerState: undefined,
        createdAt: 1_000,
        lastActivityAt: 2_000,
      });
      const legacySpy = jest.spyOn(historyStore, 'readLegacyConversationSessionId')
        .mockResolvedValue(null);
      const recoverySpy = jest.spyOn(historyStore, 'recoverSDKSessionIdByTime')
        .mockResolvedValue('recovered-session');

      await expect(service.recoverConversationSessionReference(
        conversation,
        '/vault',
      )).resolves.toBe(true);

      expect(recoverySpy).toHaveBeenCalledWith('/vault', {
        createdAt: 1_000,
        lastActivityAt: 2_000,
      });
      expect(conversation).toMatchObject({
        sessionId: 'recovered-session',
        providerState: { providerSessionId: 'recovered-session' },
      });

      legacySpy.mockRestore();
      recoverySpy.mockRestore();
    });

    it('recovers a cleared session pointer from the legacy conversation backup', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        sessionId: null,
        providerState: undefined,
      });
      const legacySpy = jest.spyOn(historyStore, 'readLegacyConversationSessionId')
        .mockResolvedValue('recovered-session');
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map([['recovered-session', {
          availability: 'available',
          sessionPath: '/vault/recovered-session.jsonl',
        }]]));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({
          messages: [{
            id: 'recovered-message',
            role: 'user',
            content: 'Recovered',
            timestamp: 1,
          }],
          skippedLines: 0,
        });

      await service.hydrateConversationHistory(conversation, '/vault');

      expect(legacySpy).toHaveBeenCalledWith('/vault', conversation.id);
      expect(conversation.providerState).toEqual({
        previousProviderSessionIds: ['recovered-session'],
      });
      expect(conversation.messages.map(message => message.content)).toEqual(['Recovered']);

      legacySpy.mockRestore();
      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('re-resolves history when the effective Claude config directory changes', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const contextA = {
        environment: { CLAUDE_CONFIG_DIR: '/config-a' },
        vaultPath: '/vault',
      };
      const contextB = {
        environment: { CLAUDE_CONFIG_DIR: '/config-b' },
        vaultPath: '/vault',
      };
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockImplementation(async (_vaultPath, sessionIds, pathContext) => new Map(
          sessionIds.map(sessionId => [sessionId, {
            availability: 'available' as const,
            sessionPath: `${pathContext?.environment?.CLAUDE_CONFIG_DIR}/${sessionId}.jsonl`,
          }]),
        ));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockImplementation(async (_vaultPath, _sessionId, _resumeAt, _sessionPath, pathContext) => {
          const configDir = pathContext?.environment?.CLAUDE_CONFIG_DIR;
          return {
            messages: [{
              id: `message-${configDir}`,
              role: 'user',
              content: configDir ?? '',
              timestamp: configDir === '/config-a' ? 1 : 2,
            }],
            skippedLines: 0,
          };
        });

      await service.hydrateConversationHistory(conversation, '/vault', contextA);
      await service.hydrateConversationHistory(conversation, '/vault', contextB);

      expect(conversation.messages.map(message => message.content)).toEqual([
        '/config-a',
        '/config-b',
      ]);
      expect(locationSpy).toHaveBeenCalledTimes(2);
      expect(loadSpy).toHaveBeenCalledTimes(2);

      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('drops a stale relocated path after the session appears in the current project', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const currentLocationSpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValueOnce({
          availability: 'relocated',
          sessionPath: '/old-project/session-1.jsonl',
        })
        .mockResolvedValueOnce({
          availability: 'available',
          sessionPath: '/vault/session-1.jsonl',
        });
      const locationsSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map());
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({ messages: [], skippedLines: 0 });

      await service.getConversationSessionAvailability(conversation, '/vault');
      await service.getConversationSessionAvailability(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(loadSpy).toHaveBeenCalledWith('/vault', 'session-1', undefined);

      currentLocationSpy.mockRestore();
      locationsSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('retains a known relocated path when a later availability check is inconclusive', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const currentLocationSpy = jest.spyOn(historyStore, 'locateSDKSession')
        .mockResolvedValueOnce({
          availability: 'relocated',
          sessionPath: '/old-project/session-1.jsonl',
        })
        .mockResolvedValueOnce({ availability: 'unknown' });
      const locationsSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValue(new Map());
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({ messages: [], skippedLines: 0 });

      await service.getConversationSessionAvailability(conversation, '/vault');
      await service.getConversationSessionAvailability(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(loadSpy).toHaveBeenCalledWith(
        '/vault',
        'session-1',
        undefined,
        '/old-project/session-1.jsonl',
      );

      currentLocationSpy.mockRestore();
      locationsSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('replays every relocated session segment from its discovered path', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        sessionId: null,
        providerState: {
          previousProviderSessionIds: ['session-previous', 'session-current'],
        },
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(
          sessionIds.map(sessionId => [sessionId, {
            availability: 'relocated' as const,
            sessionPath: `/old-project/${sessionId}.jsonl`,
          }]),
        ));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockImplementation(async (_vaultPath, sessionId) => ({
          messages: [{
            id: `message-${sessionId}`,
            role: 'user',
            content: sessionId,
            timestamp: sessionId === 'session-previous' ? 1 : 2,
          }],
          skippedLines: 0,
        }));

      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.content)).toEqual([
        'session-previous',
        'session-current',
      ]);
      expect(loadSpy).toHaveBeenCalledWith(
        '/vault',
        'session-previous',
        undefined,
        '/old-project/session-previous.jsonl',
      );
      expect(loadSpy).toHaveBeenCalledWith(
        '/vault',
        'session-current',
        undefined,
        '/old-project/session-current.jsonl',
      );

      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('retries hydration after an all-missing result', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation();
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValueOnce(new Map([['session-1', { availability: 'missing' }]]))
        .mockResolvedValue(new Map([['session-1', {
          availability: 'relocated',
          sessionPath: '/old-project/session-1.jsonl',
        }]]));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockResolvedValue({
          messages: [{
            id: 'recovered-message',
            role: 'user',
            content: 'Recovered',
            timestamp: 1,
          }],
          skippedLines: 0,
        });

      await service.hydrateConversationHistory(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages).toHaveLength(1);
      expect(locationSpy).toHaveBeenCalledTimes(2);

      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('retries hydration when one session segment has a transient read error', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        providerState: {
          previousProviderSessionIds: ['session-previous'],
          providerSessionId: 'session-1',
        },
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockImplementation(async (_vaultPath, sessionIds) => new Map(
          sessionIds.map(sessionId => [sessionId, {
            availability: 'available' as const,
            sessionPath: `/vault/${sessionId}.jsonl`,
          }]),
        ));
      let currentAttempts = 0;
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockImplementation(async (_vaultPath, sessionId) => {
          if (sessionId === 'session-1' && currentAttempts++ === 0) {
            return { messages: [], skippedLines: 0, error: 'EIO' };
          }
          return {
            messages: [{
              id: `message-${sessionId}`,
              role: 'user',
              content: sessionId,
              timestamp: sessionId === 'session-previous' ? 1 : 2,
            }],
            skippedLines: 0,
          };
        });

      await service.hydrateConversationHistory(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.content)).toEqual([
        'session-previous',
        'session-1',
      ]);
      expect(locationSpy).toHaveBeenCalledTimes(2);
      expect(loadSpy).toHaveBeenCalledTimes(4);

      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });

    it('retries hydration when one session segment has unknown availability', async () => {
      const service = new ClaudeConversationHistoryService();
      const conversation = createConversation({
        providerState: {
          previousProviderSessionIds: ['session-previous'],
          providerSessionId: 'session-1',
        },
      });
      const available = (sessionId: string) => ({
        availability: 'available' as const,
        sessionPath: `/vault/${sessionId}.jsonl`,
      });
      const locationSpy = jest.spyOn(historyStore, 'locateSDKSessions')
        .mockResolvedValueOnce(new Map<string, SDKSessionLocation>([
          ['session-previous', { availability: 'unknown' }],
          ['session-1', available('session-1')],
        ]))
        .mockResolvedValueOnce(new Map<string, SDKSessionLocation>([
          ['session-previous', available('session-previous')],
          ['session-1', available('session-1')],
        ]));
      const loadSpy = jest.spyOn(historyStore, 'loadSDKSessionMessages')
        .mockImplementation(async (_vaultPath, sessionId) => ({
          messages: [{
            id: `message-${sessionId}`,
            role: 'user',
            content: sessionId,
            timestamp: sessionId === 'session-previous' ? 1 : 2,
          }],
          skippedLines: 0,
        }));

      await service.hydrateConversationHistory(conversation, '/vault');
      await service.hydrateConversationHistory(conversation, '/vault');

      expect(conversation.messages.map(message => message.content)).toEqual([
        'session-previous',
        'session-1',
      ]);
      expect(locationSpy).toHaveBeenCalledTimes(2);
      expect(loadSpy).toHaveBeenCalledTimes(3);

      locationSpy.mockRestore();
      loadSpy.mockRestore();
    });
  });
});
