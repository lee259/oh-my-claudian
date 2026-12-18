import '@/providers';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import {
  computeConversationInputDigest,
  CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
  type ConversationInputLedger,
  type ConversationInputLedgerReadResult,
  type ConversationInputRecord,
} from '@/core/bootstrap/ConversationInputLedgerStorage';
import type { ConversationPersistence } from '@/core/bootstrap/ConversationPersistenceStore';
import type { SessionMetadataReader } from '@/core/bootstrap/SessionStorage';
import type { ProviderSessionSnapshot } from '@/core/execution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { Conversation } from '@/core/types';

function createConversation(id = 'conversation-1'): Conversation {
  return {
    id,
    providerId: 'claude',
    title: 'Conversation',
    createdAt: 1,
    lastActivityAt: 1,
    sessionId: 'session-1',
    messages: [],
  };
}

function createInputRecord(
  overrides: Partial<ConversationInputRecord> = {},
): ConversationInputRecord {
  const rawDisplayText = overrides.rawDisplayText ?? 'Hello';
  const images = overrides.images ?? [];
  return {
    schemaVersion: CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
    id: 'input-1',
    userTurnOrdinal: 1,
    state: 'staged',
    timestamp: 10,
    rawDisplayText,
    canonicalText: overrides.canonicalText ?? rawDisplayText,
    images,
    contentDigest: computeConversationInputDigest({
      visibleText: rawDisplayText,
      images,
    }),
    ...overrides,
  };
}

function createLedger(
  conversationId: string,
  records: ConversationInputRecord[] = [],
): ConversationInputLedger {
  return {
    schemaVersion: CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
    conversationId,
    records,
  };
}

interface MockPersistence extends ConversationPersistence {
  loadInputLedger: jest.MockedFunction<ConversationPersistence['loadInputLedger']>;
  saveInputLedger: jest.MockedFunction<ConversationPersistence['saveInputLedger']>;
  saveMetadata: jest.MockedFunction<ConversationPersistence['saveMetadata']>;
  deleteCurrentMetadata: jest.MockedFunction<
    ConversationPersistence['deleteCurrentMetadata']
  >;
  deleteLegacyMetadata: jest.MockedFunction<
    ConversationPersistence['deleteLegacyMetadata']
  >;
  deleteInputLedger: jest.MockedFunction<
    ConversationPersistence['deleteInputLedger']
  >;
  isDeleted: jest.MockedFunction<ConversationPersistence['isDeleted']>;
  markDeleted: jest.MockedFunction<ConversationPersistence['markDeleted']>;
}

function createPersistence(
  ledgerResult: ConversationInputLedgerReadResult = { status: 'missing' },
): MockPersistence {
  const metadataReader: SessionMetadataReader = {
    load: jest.fn(),
    scan: jest.fn(),
    loadMetadata: jest.fn(),
    scanMetadata: jest.fn(),
    listMetadata: jest.fn(),
  };
  return {
    metadataReader,
    loadInputLedger: jest.fn().mockResolvedValue(ledgerResult),
    saveInputLedger: jest.fn().mockResolvedValue(undefined),
    saveMetadata: jest.fn().mockResolvedValue(undefined),
    deleteCurrentMetadata: jest.fn().mockResolvedValue(undefined),
    deleteLegacyMetadata: jest.fn().mockResolvedValue(undefined),
    deleteInputLedger: jest.fn().mockResolvedValue(undefined),
    isDeleted: jest.fn().mockResolvedValue(false),
    markDeleted: jest.fn().mockResolvedValue(undefined),
  };
}

function createRepository(
  conversation = createConversation(),
  persistence = createPersistence(),
) {
  const onConversationDeleted = jest.fn().mockResolvedValue(undefined);
  const repository = new ConversationRepository({
    getSettings: () => ({}),
    getVaultPath: () => '/vault',
    persistence,
    onConversationDeleted,
  });
  repository.replaceAll([conversation]);
  return { repository, persistence, onConversationDeleted };
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe('ConversationRepository input ledger', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('loads the ledger only after native history hydration and correlates canonical input', async () => {
    const conversation = createConversation();
    const image = {
      id: 'image-1',
      name: 'image.png',
      mediaType: 'image/png' as const,
      data: 'aW1hZ2U=',
      size: 5,
      source: 'paste' as const,
    };
    const record = createInputRecord({
      state: 'accepted',
      providerUserMessageId: 'native-user-1',
      canonicalText: 'Canonical input',
      rawDisplayText: '/command',
      context: {
        currentNote: { path: 'Notes/current.md' },
        contextFiles: ['Notes/reference.md'],
        editorSelection: { mode: 'selection', notePath: 'Notes/current.md', selectedText: 'Saved passage' },
      },
      images: [image],
      contentDigest: computeConversationInputDigest({
        visibleText: '/command',
        images: [image],
      }),
    });
    const persistence = createPersistence({
      status: 'loaded',
      ledger: createLedger(conversation.id, [record]),
    });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [{
          id: 'history-user',
          role: 'user',
          content: 'Provider-formatted prompt',
          timestamp: 10,
          userMessageId: 'native-user-1',
          executionInput: { schemaVersion: 1, canonicalText: 'Native fallback', context: {
            currentNote: { path: 'Notes/native-fallback.md' },
            editorSelection: { mode: 'selection', notePath: 'Notes/native-fallback.md', selectedText: 'Native fallback selection' },
          } },
        }];
      },
    } as any);

    expect(persistence.loadInputLedger).not.toHaveBeenCalled();
    expect(repository.getCachedConversation(conversation.id)).toBe(conversation);
    expect(persistence.loadInputLedger).not.toHaveBeenCalled();

    await repository.ensureHydrated(conversation.id);

    expect(persistence.loadInputLedger).toHaveBeenCalledTimes(1);
    expect(conversation.messages[0]).toMatchObject({
      content: 'Provider-formatted prompt',
      displayContent: '/command',
      images: [image],
      executionInput: {
        schemaVersion: 1,
        canonicalText: 'Canonical input',
        context: {
          currentNote: { path: 'Notes/current.md' },
          contextFiles: ['Notes/reference.md'],
          editorSelection: { mode: 'selection', notePath: 'Notes/current.md', selectedText: 'Saved passage' },
        },
      },
    });
  });

  it('allows a provider to match an accepted lossy native message to a unique unbound input', async () => {
    const conversation = createConversation();
    const image = { id: 'img', name: 'x.png', mediaType: 'image/png' as const, data: 'aW1hZ2U=', size: 5, source: 'paste' as const };
    const record = createInputRecord({ state: 'accepted', rawDisplayText: 'Picture', images: [image] });
    const persistence = createPersistence({ status: 'loaded', ledger: createLedger(conversation.id, [record]) });
    const { repository } = createRepository(conversation, persistence);
    const matcher = jest.fn(() => true);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => { target.messages = [{ id: 'native', userMessageId: 'native', role: 'user', content: 'Picture\n[screenshot]', timestamp: 1 }]; },
      matchesLossyUserInput: matcher,
    } as any);
    await repository.ensureHydrated(conversation.id);
    expect(matcher).toHaveBeenCalled();
    expect(conversation.messages[0].images).toEqual([image]);
  });

  it('recovers an image when a provider replaces the previously bound native message ID', async () => {
    const conversation = createConversation();
    const image = { id: 'img', name: 'x.png', mediaType: 'image/png' as const, data: 'aW1hZ2U=', size: 5, source: 'paste' as const };
    const record = createInputRecord({ state: 'accepted', providerUserMessageId: 'old-native', providerAssistantMessageId: 'old-assistant', images: [image] });
    const persistence = createPersistence({ status: 'loaded', ledger: createLedger(conversation.id, [record]) });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => { target.messages = [{ id: 'new-native', userMessageId: 'new-native', role: 'user', content: 'Picture\n[screenshot]', timestamp: 1 }, { id: 'new-assistant', assistantMessageId: 'new-assistant', role: 'assistant', content: 'Done', timestamp: 2 }]; },
      matchesLossyUserInput: () => true,
    } as any);
    await repository.ensureHydrated(conversation.id);
    expect(conversation.messages[0].images).toEqual([image]);
    expect(persistence.saveInputLedger).toHaveBeenCalledWith(conversation.id, expect.objectContaining({ records: [expect.objectContaining({ providerUserMessageId: 'new-native', providerAssistantMessageId: 'new-assistant' })] }));
  });

  it('does not attach a lossy input when candidates are ambiguous or already bound', async () => {
    const conversation = createConversation();
    const image = { id: 'img', name: 'x.png', mediaType: 'image/png' as const, data: 'aW1hZ2U=', size: 5, source: 'paste' as const };
    const records = [
      createInputRecord({ id: 'a', state: 'accepted', images: [image] }),
      createInputRecord({ id: 'b', state: 'accepted', images: [image] }),
      createInputRecord({ id: 'bound', state: 'accepted', providerUserMessageId: 'other', images: [image] }),
    ];
    const persistence = createPersistence({ status: 'loaded', ledger: createLedger(conversation.id, records) });
    const { repository } = createRepository(conversation, persistence);
    const matcher = jest.fn(() => true);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => { target.messages = [{ id: 'native', userMessageId: 'native', role: 'user', content: 'unmatched', timestamp: 1 }, { id: 'other', userMessageId: 'other', role: 'user', content: 'other', timestamp: 2 }]; },
      matchesLossyUserInput: matcher,
    } as any);
    await repository.ensureHydrated(conversation.id);
    expect(conversation.messages[0].images).toBeUndefined();
    expect(matcher).toHaveBeenCalledTimes(2);
  });

  it('prefers a unique provider user-message ID, then requires ordinal and digest together', async () => {
    const conversation = createConversation();
    const records = [
      createInputRecord({
        id: 'by-provider-id',
        state: 'accepted',
        providerUserMessageId: 'native-1',
        rawDisplayText: 'Stored first',
        canonicalText: 'Canonical first',
        contentDigest: computeConversationInputDigest({
          visibleText: 'different digest is ignored for provider identity',
          images: [],
        }),
      }),
      createInputRecord({
        id: 'by-ordinal-digest',
        userTurnOrdinal: 2,
        state: 'accepted',
        rawDisplayText: 'Second',
        canonicalText: 'Canonical second',
        contentDigest: computeConversationInputDigest({
          visibleText: 'Second',
          images: [],
        }),
      }),
      createInputRecord({
        id: 'ordinal-only-mismatch',
        userTurnOrdinal: 3,
        state: 'accepted',
        rawDisplayText: 'Not third',
        canonicalText: 'Must not apply',
        contentDigest: computeConversationInputDigest({
          visibleText: 'Not third',
          images: [],
        }),
      }),
    ];
    const persistence = createPersistence({
      status: 'loaded',
      ledger: createLedger(conversation.id, records),
    });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [
          {
            id: 'message-1',
            role: 'user',
            content: 'Provider first',
            timestamp: 1,
            userMessageId: 'native-1',
          },
          {
            id: 'message-2',
            role: 'user',
            content: 'Second',
            timestamp: 2,
          },
          {
            id: 'message-3',
            role: 'user',
            content: 'Third',
            timestamp: 3,
          },
        ];
      },
    } as any);

    await repository.ensureHydrated(conversation.id);

    expect(conversation.messages[0].executionInput?.canonicalText).toBe(
      'Canonical first',
    );
    expect(conversation.messages[1].executionInput?.canonicalText).toBe(
      'Canonical second',
    );
    expect(conversation.messages[2].executionInput).toBeUndefined();
  });

  it('uses turn order to distinguish native user IDs repeated across history segments', async () => {
    const conversation = createConversation();
    const records = [1, 2].map(ordinal => createInputRecord({
      id: `input-${ordinal}`, userTurnOrdinal: ordinal, state: 'accepted',
      providerUserMessageId: 'repeated-native-id', rawDisplayText: `/command-${ordinal}`,
      canonicalText: `Canonical command ${ordinal}`,
    }));
    const persistence = createPersistence({ status: 'loaded', ledger: createLedger(conversation.id, records) });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [1, 2].map(ordinal => ({ id: `segment-${ordinal}`, role: 'user', timestamp: ordinal,
          content: `Expanded native prompt ${ordinal}`, userMessageId: 'repeated-native-id' }));
      },
    } as any);
    await repository.ensureHydrated(conversation.id);
    expect(conversation.messages.map(message => message.displayContent)).toEqual(['/command-1', '/command-2']);
    expect(conversation.messages.map(message => message.executionInput?.canonicalText)).toEqual([
      'Canonical command 1', 'Canonical command 2',
    ]);
  });

  it('does not apply ambiguous provider identities', async () => {
    const conversation = createConversation();
    const records = [
      createInputRecord({
        id: 'duplicate-1',
        state: 'accepted',
        providerUserMessageId: 'native-1',
      }),
      createInputRecord({
        id: 'duplicate-2',
        state: 'accepted',
        providerUserMessageId: 'native-1',
      }),
    ];
    const persistence = createPersistence({
      status: 'loaded',
      ledger: createLedger(conversation.id, records),
    });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [{
          id: 'message-1',
          role: 'user',
          content: 'Hello',
          timestamp: 1,
          userMessageId: 'native-1',
        }];
      },
    } as any);

    await repository.ensureHydrated(conversation.id);

    expect(conversation.messages[0].executionInput).toBeUndefined();
  });

  it('promotes a matched staged record and retains an unmatched staged record', async () => {
    const conversation = createConversation();
    const matched = createInputRecord({
      id: 'matched',
      state: 'staged',
      providerUserMessageId: 'native-1',
    });
    const unmatched = createInputRecord({
      id: 'unmatched',
      userTurnOrdinal: 2,
      state: 'staged',
      rawDisplayText: 'Never confirmed',
      contentDigest: computeConversationInputDigest({
        visibleText: 'Never confirmed',
        images: [],
      }),
    });
    const ledger = createLedger(conversation.id, [matched, unmatched]);
    const persistence = createPersistence({ status: 'loaded', ledger });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [{
          id: 'message-1',
          role: 'user',
          content: 'Hello',
          timestamp: 1,
          userMessageId: 'native-1',
        }];
      },
    } as any);

    await repository.ensureHydrated(conversation.id);

    expect(ledger.records.map(({ id, state }) => ({ id, state }))).toEqual([
      { id: 'matched', state: 'accepted' },
      { id: 'unmatched', state: 'staged' },
    ]);
    expect(persistence.saveInputLedger).toHaveBeenCalledWith(
      conversation.id,
      ledger,
    );
    expect(conversation.lastActivityAt).toBe(matched.timestamp);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      lastActivityAt: matched.timestamp,
    }));
  });

  it('repairs activity from a matched accepted record during hydration', async () => {
    const conversation = createConversation();
    const accepted = createInputRecord({
      id: 'accepted',
      state: 'accepted',
      providerUserMessageId: 'native-1',
      timestamp: 50,
    });
    const ledger = createLedger(conversation.id, [accepted]);
    const persistence = createPersistence({ status: 'loaded', ledger });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [{
          id: 'message-1',
          role: 'user',
          content: 'Hello',
          timestamp: 50,
          userMessageId: 'native-1',
        }];
      },
    } as any);

    await repository.ensureHydrated(conversation.id);

    expect(conversation.lastActivityAt).toBe(accepted.timestamp);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      lastActivityAt: accepted.timestamp,
    }));
  });

  it('keeps checkpoint correlation within canonical user-turn boundaries', async () => {
    const conversation = createConversation();
    const records = [
      createInputRecord({
        id: 'input-a',
        state: 'accepted',
        rawDisplayText: 'Turn A',
        canonicalText: 'Turn A',
        contentDigest: computeConversationInputDigest({
          visibleText: 'Turn A',
          images: [],
        }),
      }),
      createInputRecord({
        id: 'input-b',
        state: 'accepted',
        userTurnOrdinal: 2,
        rawDisplayText: 'Turn B',
        canonicalText: 'Turn B',
        contentDigest: computeConversationInputDigest({
          visibleText: 'Turn B',
          images: [],
        }),
      }),
    ];
    const ledger = createLedger(conversation.id, records);
    const persistence = createPersistence({ status: 'loaded', ledger });
    const { repository } = createRepository(conversation, persistence);
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [
          {
            id: 'user-a',
            role: 'user',
            content: 'Turn A',
            timestamp: 1,
          },
          {
            id: 'interrupt',
            role: 'user',
            content: 'Interrupted',
            isInterrupt: true,
            timestamp: 2,
          },
          {
            id: 'rebuilt',
            role: 'user',
            content: 'Rebuilt context',
            isRebuiltContext: true,
            timestamp: 3,
          },
          {
            id: 'user-b',
            role: 'user',
            content: 'Turn B',
            timestamp: 4,
          },
          {
            assistantMessageId: 'checkpoint-b',
            content: 'Response B',
            id: 'assistant-b',
            role: 'assistant',
            timestamp: 5,
          },
        ];
      },
    } as any);

    await repository.ensureHydrated(conversation.id);

    expect(records[0].providerAssistantMessageId).toBeUndefined();
    expect(records[1].providerAssistantMessageId).toBe('checkpoint-b');
    expect(conversation.messages[0].executionInput?.canonicalText).toBe('Turn A');
    expect(conversation.messages[3].executionInput?.canonicalText).toBe('Turn B');
  });

  it('keeps malformed ledger state unavailable while metadata persistence continues', async () => {
    const conversation = createConversation();
    conversation.messages = [{
      id: 'existing',
      role: 'user',
      content: 'Existing',
      timestamp: 1,
    }];
    const persistence = createPersistence({
      status: 'unavailable',
      reason: 'malformed',
    });
    const { repository } = createRepository(conversation, persistence);

    await expect(repository.ensureHydrated(conversation.id)).resolves.toBe(
      conversation,
    );
    await expect(
      repository.stageConversationInput(
        conversation.id,
        createInputRecord(),
      ),
    ).rejects.toThrow('Conversation input ledger is unavailable');
    await repository.rename(conversation.id, 'Still saved');
    expect(persistence.saveInputLedger).not.toHaveBeenCalled();
    expect(persistence.saveMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Still saved' }),
    );
  });

  it.each([
    ['grok', { sessionDirectory: '/tmp/grok-session' }],
    ['opencode', { databasePath: '/tmp/opencode.db' }],
    ['pi', { sessionFile: '/tmp/pi-session.jsonl', sessionId: 'pi-session' }],
  ] as const)(
    'preserves unknown %s provider state during ordinary metadata saves',
    async (providerId, providerState) => {
      const conversation = createConversation();
      conversation.providerId = providerId;
      conversation.providerState = {
        ...providerState,
        futureResumeCursor: { token: `${providerId}-cursor` },
      };
      const { repository, persistence } = createRepository(conversation);

      await repository.rename(conversation.id, 'Renamed');

      expect(persistence.saveMetadata).toHaveBeenLastCalledWith(
        expect.objectContaining({
          providerState: expect.objectContaining({
            futureResumeCursor: { token: `${providerId}-cursor` },
          }),
        }),
      );
    },
  );

  it.each([
    ['codex', { threadId: 'codex-thread', opaque: { checkpoint: 'codex-checkpoint' } }],
    ['grok', { sessionDirectory: '/grok/session', opaque: { checkpoint: 'grok-checkpoint' } }],
    ['opencode', { sessionId: 'opencode-session', databasePath: '/opencode.db', opaque: { checkpoint: 'opencode-checkpoint' } }],
    ['pi', { sessionId: 'pi-session', sessionFile: '/pi.jsonl', opaque: { checkpoint: 'pi-checkpoint' } }],
  ] as const)(
    'preserves %s recovery provider state through the provider projection',
    async (providerId, providerState) => {
      const conversation = createConversation(`recovery-${providerId}`);
      conversation.providerId = providerId;
      conversation.sessionId = null;
      conversation.modelRecoverySource = {
        sessionId: `${providerId}-recovery`,
        providerState,
      };
      const { repository, persistence } = createRepository(conversation);

      await repository.adoptMetadataConversations([{
        conversation,
        needsMigration: true,
        source: 'current',
      }]);

      expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
        modelRecoverySource: expect.objectContaining({
          sessionId: `${providerId}-recovery`,
          providerState,
        }),
      }));
    },
  );

  it('strips base64 images from preserved Claude state and model-recovery metadata on save', async () => {
    const imageData = 'a'.repeat(2048);
    const imageResult = JSON.stringify([{
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: imageData },
    }]);
    const subagentData = {
      task: {
        id: 'task',
        description: 'Inspect image',
        isExpanded: false,
        status: 'completed' as const,
        result: imageResult,
        toolCalls: [{
          id: 'read',
          name: 'Read',
          input: { file_path: '/image.png' },
          status: 'completed' as const,
          result: imageResult,
        }],
      },
    };
    const providerState = { providerSessionId: 'session-current', subagentData };
    const recoveryProviderState = { providerSessionId: 'session-recovery', subagentData };
    const conversation = createConversation();
    conversation.sessionId = null;
    conversation.providerState = providerState;
    conversation.modelRecoverySource = {
      sessionId: 'session-recovery',
      providerState: recoveryProviderState,
    };
    const { repository, persistence } = createRepository(conversation);

    await repository.adoptMetadataConversations([{
      conversation,
      needsMigration: true,
      source: 'current',
    }]);

    const saved = persistence.saveMetadata.mock.lastCall?.[0];
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved)).not.toContain(imageData);
    expect(saved?.providerState).toMatchObject({
      providerSessionId: 'session-current',
      subagentData: { task: expect.objectContaining({
        result: JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }]),
        toolCalls: [expect.objectContaining({
          result: JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }]),
        })],
      }) },
    });
    expect(saved?.modelRecoverySource?.providerState).toMatchObject({
      providerSessionId: 'session-recovery',
      subagentData: { task: expect.objectContaining({
        result: JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }]),
      }) },
    });
    expect(conversation.providerState).toEqual(providerState);
    expect(conversation.modelRecoverySource?.providerState).toEqual(recoveryProviderState);
  });

  it('strips base64 images when rebuilding persisted Claude state from loaded messages', async () => {
    const imageData = 'b'.repeat(2048);
    const imageResult = JSON.stringify([{
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: imageData },
    }]);
    const conversation = createConversation('loaded-image-metadata');
    conversation.messages = [{
      id: 'assistant-1',
      role: 'assistant',
      content: 'Image review complete.',
      timestamp: 2,
      toolCalls: [{
        id: 'task',
        name: 'Task',
        input: { description: 'Inspect image' },
        status: 'completed',
        result: imageResult,
        subagent: {
          id: 'task',
          description: 'Inspect image',
          isExpanded: false,
          status: 'completed',
          result: imageResult,
          toolCalls: [{
            id: 'read',
            name: 'Read',
            input: { file_path: '/image.png' },
            status: 'completed',
            result: imageResult,
          }],
        },
      }],
    }];
    const { repository, persistence } = createRepository(conversation);

    await repository.rename(conversation.id, 'Updated title');

    const saved = persistence.saveMetadata.mock.lastCall?.[0];
    expect(saved).toBeDefined();
    expect(JSON.stringify(saved)).not.toContain(imageData);
    expect(saved?.providerState).toMatchObject({
      subagentData: { task: expect.objectContaining({
        result: JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }]),
        toolCalls: [expect.objectContaining({
          result: JSON.stringify([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }]),
        })],
      }) },
    });
    expect(conversation.messages[0].toolCalls?.[0].subagent?.result).toBe(imageResult);
    expect(conversation.messages[0].toolCalls?.[0].subagent?.toolCalls[0].result).toBe(imageResult);
  });

  it('drops malformed OpenCode-owned state without clobbering opaque fields', async () => {
    const conversation = createConversation();
    conversation.providerId = 'opencode';
    conversation.providerState = {
      databasePath: { malformed: true },
      futureResumeCursor: { token: 'opencode-cursor' },
    };
    const { repository, persistence } = createRepository(conversation);

    await repository.rename(conversation.id, 'Renamed');

    expect(persistence.saveMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerState: {
          futureResumeCursor: { token: 'opencode-cursor' },
        },
      }),
    );
  });

  it('durably stages, accepts, and discards inputs without duplicate records', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    const record = createInputRecord({ localMessageId: 'local-1' });

    await repository.stageConversationInput(conversation.id, record);
    await repository.stageConversationInput(conversation.id, record);
    await repository.acceptConversationInput(conversation.id, record.id, {
      providerUserMessageId: 'native-user',
      providerAssistantMessageId: 'native-assistant',
    });
    let ledger = await repository.getConversationInputLedger(conversation.id);

    expect(ledger?.records).toEqual([
      expect.objectContaining({
        id: record.id,
        state: 'accepted',
        providerUserMessageId: 'native-user',
        providerAssistantMessageId: 'native-assistant',
      }),
    ]);
    expect(conversation.lastActivityAt).toBe(record.timestamp);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      lastActivityAt: record.timestamp,
    }));
    expect(persistence.saveInputLedger).toHaveBeenCalledTimes(3);

    const second = createInputRecord({ id: 'input-2', userTurnOrdinal: 2 });
    await repository.stageConversationInput(conversation.id, second);
    await repository.discardStagedConversationInput(conversation.id, second.id);
    ledger = await repository.getConversationInputLedger(conversation.id);
    expect(ledger?.records.map(({ id }) => id)).toEqual([record.id]);
  });

  it('attaches an accepted input without native IDs to its local user message', async () => {
    const conversation = createConversation();
    conversation.messages = [
      { id: 'older-local', role: 'user', content: 'Older', timestamp: 1 },
      { id: 'current-local', role: 'user', content: 'Current', timestamp: 2 },
    ];
    const { repository } = createRepository(conversation);
    const record = createInputRecord({
      localMessageId: 'current-local',
      rawDisplayText: '/current',
      canonicalText: 'Current canonical input',
    });

    await repository.stageConversationInput(conversation.id, record);
    await repository.acceptConversationInput(conversation.id, record.id);

    expect(conversation.messages[0].executionInput).toBeUndefined();
    expect(conversation.messages[1]).toMatchObject({
      displayContent: '/current',
      executionInput: {
        schemaVersion: 1,
        canonicalText: 'Current canonical input',
      },
    });
  });

  it('removes an accepted image input that has no assistant checkpoint', async () => {
    const conversation = createConversation();
    const incompleteImage = createInputRecord({
      state: 'accepted',
      providerUserMessageId: 'native-user-image',
      images: [{
        id: 'image-1',
        name: 'image.png',
        mediaType: 'image/png',
        data: 'aW1hZ2U=',
        size: 5,
        source: 'paste',
      }],
    });
    const completeText = createInputRecord({
      id: 'input-2',
      userTurnOrdinal: 2,
      state: 'accepted',
      providerUserMessageId: 'native-user-text',
      providerAssistantMessageId: 'native-assistant-text',
    });
    const persistence = createPersistence({
      status: 'loaded',
      ledger: createLedger(conversation.id, [incompleteImage, completeText]),
    });
    const { repository } = createRepository(conversation, persistence);

    await repository.discardIncompleteConversationInput(
      conversation.id,
      incompleteImage.id,
    );

    expect(await repository.getConversationInputLedger(conversation.id)).toEqual(
      expect.objectContaining({
        records: [expect.objectContaining({ id: completeText.id })],
      }),
    );
    expect(persistence.saveInputLedger).toHaveBeenLastCalledWith(
      conversation.id,
      expect.objectContaining({
        records: [expect.objectContaining({ id: completeText.id })],
      }),
    );
  });

  it('rolls back only a newly inserted record when its initial stage write fails', async () => {
    const conversation = createConversation();
    const existing = createInputRecord({
      id: 'existing-input',
      state: 'staged',
      localMessageId: 'existing-local',
    });
    const ledger = createLedger(conversation.id, [existing]);
    const persistence = createPersistence({ status: 'loaded', ledger });
    const { repository } = createRepository(conversation, persistence);

    persistence.saveInputLedger.mockRejectedValueOnce(
      new Error('acceptance write failed'),
    );
    await expect(repository.acceptConversationInput(
      conversation.id,
      existing.id,
    )).rejects.toThrow('acceptance write failed');

    const unsent = createInputRecord({
      id: 'unsent-input',
      localMessageId: 'unsent-local',
    });
    persistence.saveInputLedger.mockRejectedValueOnce(
      new Error('initial stage failed'),
    );
    await expect(repository.stageConversationInput(
      conversation.id,
      unsent,
    )).rejects.toThrow('initial stage failed');

    expect(await repository.getConversationInputLedger(conversation.id)).toEqual(
      expect.objectContaining({
        records: [expect.objectContaining({
          id: existing.id,
          state: 'accepted',
        })],
      }),
    );

    await repository.acceptConversationInput(conversation.id, existing.id);
    expect(persistence.saveInputLedger).toHaveBeenLastCalledWith(
      conversation.id,
      expect.objectContaining({
        records: [expect.objectContaining({
          id: existing.id,
          state: 'accepted',
        })],
      }),
    );
  });

  it('re-evaluates a concurrent idempotent stage after the first insertion rolls back', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);
    const record = createInputRecord({ localMessageId: 'local-1' });
    persistence.saveInputLedger.mockRejectedValueOnce(
      new Error('first stage failed'),
    );

    const firstStage = repository.stageConversationInput(
      conversation.id,
      record,
    );
    const secondStage = repository.stageConversationInput(
      conversation.id,
      record,
    );

    await expect(firstStage).rejects.toThrow('first stage failed');
    await expect(secondStage).resolves.toBeUndefined();
    expect(persistence.saveInputLedger).toHaveBeenCalledTimes(2);
    expect((await repository.getConversationInputLedger(conversation.id))?.records)
      .toEqual([expect.objectContaining({
        id: record.id,
        localMessageId: record.localMessageId,
        state: 'staged',
      })]);
  });

  it('rejects initial staging when a durable deletion wins while ledger loading is held', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const ledgerLoad = deferred<ConversationInputLedgerReadResult>();
    persistence.loadInputLedger.mockReturnValue(ledgerLoad.promise);
    const { repository } = createRepository(conversation, persistence);
    const stage = repository.stageConversationInput(
      conversation.id,
      createInputRecord(),
    );
    const stageResult = stage.then(
      () => null,
      (error: unknown) => error,
    );

    await repository.delete(conversation.id);
    ledgerLoad.resolve({ status: 'missing' });

    expect(await stageResult).toMatchObject({
      name: 'ConversationInputStageRejectedError',
      conversationId: conversation.id,
    });
    expect(persistence.saveInputLedger).not.toHaveBeenCalled();
    expect(persistence.deleteInputLedger).toHaveBeenCalledWith(conversation.id);
    expect(repository.getCachedConversation(conversation.id)).toBeNull();
  });

  it('durably stages after a held ledger load when deletion-marker creation rolls back', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const ledgerLoad = deferred<ConversationInputLedgerReadResult>();
    const marker = deferred<void>();
    persistence.loadInputLedger.mockReturnValue(ledgerLoad.promise);
    persistence.markDeleted.mockReturnValue(marker.promise);
    const { repository } = createRepository(conversation, persistence);
    const record = createInputRecord({ localMessageId: 'restored-local' });

    const stage = repository.stageConversationInput(conversation.id, record);
    const deletion = repository.delete(conversation.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(persistence.markDeleted).toHaveBeenCalledTimes(1);

    ledgerLoad.resolve({ status: 'missing' });
    marker.reject(new Error('marker failed'));

    await expect(deletion).rejects.toThrow('marker failed');
    await expect(stage).resolves.toBeUndefined();
    expect(persistence.saveInputLedger).toHaveBeenCalledWith(
      conversation.id,
      expect.objectContaining({
        records: [expect.objectContaining({ id: record.id })],
      }),
    );
  });

  it('rejects staging when deletion begins during the durable-marker check', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const deletionCheckStarted = deferred<void>();
    const deletionCheck = deferred<boolean>();
    persistence.isDeleted.mockImplementationOnce(async () => {
      deletionCheckStarted.resolve();
      return deletionCheck.promise;
    });
    const { repository } = createRepository(conversation, persistence);
    const stage = repository.stageConversationInput(
      conversation.id,
      createInputRecord(),
    );
    const stageResult = stage.then(
      () => null,
      (error: unknown) => error,
    );
    await deletionCheckStarted.promise;

    const deletion = repository.delete(conversation.id);
    deletionCheck.resolve(false);

    expect(await stageResult).toMatchObject({
      name: 'ConversationInputStageRejectedError',
      conversationId: conversation.id,
    });
    await deletion;
    expect(persistence.saveInputLedger).not.toHaveBeenCalled();
  });

  it('rejects staging when its loaded ledger is stale at queued commit time', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const metadataWriteStarted = deferred<void>();
    const metadataWrite = deferred<void>();
    persistence.saveMetadata.mockImplementationOnce(async () => {
      metadataWriteStarted.resolve();
      return metadataWrite.promise;
    });
    const { repository } = createRepository(conversation, persistence);
    const blockingSave = repository.rename(conversation.id, 'Blocking save');
    await metadataWriteStarted.promise;

    const stage = repository.stageConversationInput(
      conversation.id,
      createInputRecord(),
    );
    const stageResult = stage.then(
      () => null,
      (error: unknown) => error,
    );
    await Promise.resolve();
    await Promise.resolve();
    repository.replaceAll([conversation]);
    metadataWrite.resolve();

    await blockingSave;
    expect(await stageResult).toMatchObject({
      name: 'ConversationInputStageRejectedError',
      conversationId: conversation.id,
    });
    expect(persistence.saveInputLedger).not.toHaveBeenCalled();
  });

  it('keeps a stage that owns the FIFO durable before later deletion cleanup', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const ledgerWriteStarted = deferred<void>();
    const ledgerWrite = deferred<void>();
    const calls: string[] = [];
    persistence.saveInputLedger.mockImplementationOnce(async () => {
      calls.push('ledger');
      ledgerWriteStarted.resolve();
      await ledgerWrite.promise;
    });
    persistence.markDeleted.mockImplementation(async () => {
      calls.push('marker');
    });
    const { repository } = createRepository(conversation, persistence);

    const stage = repository.stageConversationInput(
      conversation.id,
      createInputRecord(),
    );
    await ledgerWriteStarted.promise;
    const deletion = repository.delete(conversation.id);
    ledgerWrite.resolve();

    await expect(stage).resolves.toBeUndefined();
    await deletion;
    expect(calls).toEqual(['ledger', 'marker']);
  });

  it('keeps a failed first stage out of retry correlation and fork copies', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    let durableLedger = createLedger(conversation.id);
    persistence.saveInputLedger.mockImplementation(async (_id, ledger) => {
      durableLedger = JSON.parse(JSON.stringify(ledger)) as ConversationInputLedger;
    });
    persistence.saveInputLedger.mockRejectedValueOnce(
      new Error('initial stage failed'),
    );
    const { repository } = createRepository(conversation, persistence);
    const image = {
      id: 'retry-image',
      name: 'retry.png',
      mediaType: 'image/png' as const,
      data: 'cmV0cnk=',
      size: 5,
      source: 'paste' as const,
    };
    const failedInput = createInputRecord({
      id: 'failed-input',
      localMessageId: 'failed-local-message',
      rawDisplayText: '/retry',
      canonicalText: 'Failed canonical input',
      context: { currentNote: { path: 'Notes/failed.md' } },
      images: [image],
      contentDigest: computeConversationInputDigest({
        visibleText: '/retry',
        images: [image],
      }),
    });
    const retryInput = createInputRecord({
      id: 'retry-input',
      localMessageId: 'retry-local-message',
      rawDisplayText: '/retry',
      canonicalText: 'Retry canonical input',
      context: { currentNote: { path: 'Notes/retry.md' } },
      images: [image],
      contentDigest: failedInput.contentDigest,
    });

    await expect(repository.stageConversationInput(
      conversation.id,
      failedInput,
    )).rejects.toThrow('initial stage failed');
    await repository.stageConversationInput(conversation.id, retryInput);
    await repository.acceptConversationInput(conversation.id, retryInput.id, {
      providerAssistantMessageId: 'retry-checkpoint',
    });

    expect(durableLedger?.records).toEqual([
      expect.objectContaining({
        id: retryInput.id,
        localMessageId: retryInput.localMessageId,
        state: 'accepted',
      }),
    ]);
    expect(durableLedger?.records[0].providerUserMessageId).toBeUndefined();

    const coldConversation = createConversation(conversation.id);
    const coldPersistence = createPersistence({
      status: 'loaded',
      ledger: JSON.parse(JSON.stringify(durableLedger)) as ConversationInputLedger,
    });
    const { repository: coldRepository } = createRepository(
      coldConversation,
      coldPersistence,
    );
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: async (target: Conversation) => {
        target.messages = [
          {
            id: 'native-user-without-id',
            role: 'user',
            content: '/retry',
            timestamp: 20,
            images: [image],
          },
          {
            id: 'native-assistant',
            role: 'assistant',
            content: 'Done',
            timestamp: 21,
            assistantMessageId: 'retry-checkpoint',
          },
        ];
      },
    } as any);

    await coldRepository.ensureHydrated(coldConversation.id);

    expect(coldConversation.messages[0]).toMatchObject({
      displayContent: '/retry',
      images: [image],
      executionInput: {
        schemaVersion: 1,
        canonicalText: 'Retry canonical input',
        context: { currentNote: { path: 'Notes/retry.md' } },
      },
    });

    const fork = createConversation('fork');
    coldRepository.mergeMetadataConversations([fork]);
    await coldRepository.copyConversationInputsForFork(
      coldConversation.id,
      fork.id,
      'retry-checkpoint',
    );
    expect((await coldRepository.getConversationInputLedger(fork.id))?.records)
      .toEqual([
        expect.objectContaining({
          id: retryInput.id,
          localMessageId: retryInput.localMessageId,
          state: 'accepted',
        }),
      ]);
  });

  it('writes ledger before metadata and leaves a failed ledger mutation dirty for retry', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    const record = createInputRecord({ localMessageId: 'local-1' });
    await repository.stageConversationInput(conversation.id, record);
    persistence.saveInputLedger.mockClear();
    persistence.saveMetadata.mockClear();
    persistence.saveInputLedger.mockRejectedValueOnce(new Error('ledger full'));

    await expect(
      repository.acceptConversationInput(conversation.id, record.id),
    ).rejects.toThrow('ledger full');
    expect(persistence.saveMetadata).not.toHaveBeenCalled();
    expect(
      (await repository.getConversationInputLedger(conversation.id))
        ?.records[0].state,
    ).toBe('accepted');

    await repository.acceptConversationInput(conversation.id, record.id);
    expect(persistence.saveInputLedger).toHaveBeenCalledTimes(2);
    expect(persistence.saveMetadata).toHaveBeenCalledTimes(1);
  });

  it('keeps an accepted ledger durable when metadata fails and permits a later metadata-only save', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    const record = createInputRecord();
    await repository.stageConversationInput(conversation.id, record);
    persistence.saveMetadata.mockRejectedValueOnce(new Error('metadata full'));

    await expect(
      repository.acceptConversationInput(conversation.id, record.id),
    ).rejects.toThrow('metadata full');
    expect(persistence.saveInputLedger).toHaveBeenLastCalledWith(
      conversation.id,
      expect.objectContaining({
        records: [expect.objectContaining({ state: 'accepted' })],
      }),
    );

    await repository.rename(conversation.id, 'Metadata retry');
    expect(persistence.saveMetadata).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Metadata retry' }),
    );
  });
});

describe('ConversationRepository persistence queue and binding fences', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('persists only the latest eligible snapshot revision at queued commit time', async () => {
    const conversation = {
      ...createConversation(),
      providerState: { retainedFutureField: 'preserve-me' },
    };
    const persistence = createPersistence();
    const barrier = deferred<void>();
    persistence.saveMetadata.mockImplementationOnce(async () => {
      await barrier.promise;
    });
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 4);
    const revision1: ProviderSessionSnapshot = {
      providerId: 'claude',
      revision: 1,
      providerSessionId: 'native-1',
      providerState: { cursor: 1 },
      status: 'executing',
    };
    const revision2: ProviderSessionSnapshot = {
      providerId: 'claude',
      revision: 2,
      providerSessionId: 'native-2',
      providerState: { cursor: 2 },
      status: 'idle',
    };

    const blockingSave = repository.rename(conversation.id, 'Queued title');
    const first = repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      revision1,
    );
    const second = repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      revision2,
    );
    await Promise.resolve();
    barrier.resolve();

    await Promise.all([blockingSave, first, second]);

    const snapshots = persistence.saveMetadata.mock.calls
      .map(([metadata]) => metadata)
      .filter(({ sessionId }) => sessionId === 'native-2');
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0].providerState).toEqual({
      retainedFutureField: 'preserve-me',
      cursor: 2,
    });
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        ...revision1,
        providerStateDeletes: ['retainedFutureField'],
      },
    )).resolves.toBe(false);
    expect(conversation.providerState).toEqual({
      retainedFutureField: 'preserve-me',
      cursor: 2,
    });
  });

  it('persists a final snapshot before release and rejects later submissions', async () => {
    const conversation = {
      ...createConversation(),
      providerState: { retainedFutureField: 'preserve-me' },
    };
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 3);
    const snapshot: ProviderSessionSnapshot = {
      providerId: 'claude',
      revision: 1,
      providerSessionId: 'native-1',
      status: 'idle',
    };
    const staleStateSnapshot: ProviderSessionSnapshot = {
      ...snapshot,
      providerStateDeletes: ['retainedFutureField'],
    };

    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'other-binding',
      3,
      staleStateSnapshot,
    )).resolves.toBe(false);
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      2,
      staleStateSnapshot,
    )).resolves.toBe(false);

    const accepted = repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      3,
      snapshot,
    );
    await expect(accepted).resolves.toBe(true);
    repository.releaseExecutionBinding(conversation.id, 'binding-1');
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      3,
      {
        ...snapshot,
        revision: 2,
        providerStateDeletes: ['retainedFutureField'],
      },
    )).resolves.toBe(false);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'native-1',
        providerState: { retainedFutureField: 'preserve-me' },
      }),
    );
  });

  it.each(['queued', 'checking-storage'] as const)(
    'rejects an unapplied snapshot when its binding closes while %s',
    async (phase) => {
      const conversation = createConversation();
      const persistence = createPersistence();
      const entered = deferred<void>();
      const barrier = deferred<boolean>();
      persistence.isDeleted.mockImplementationOnce(async () => {
        entered.resolve();
        return barrier.promise;
      });
      const { repository } = createRepository(conversation, persistence);
      repository.registerExecutionBinding(conversation.id, 'binding-1', 3);
      const pending = repository.persistExecutionSnapshot(conversation.id, 'binding-1', 3, {
        providerId: 'claude',
        revision: 1,
        providerSessionId: 'stale-native',
        status: 'idle',
      });
      if (phase === 'checking-storage') await entered.promise;
      repository.releaseExecutionBinding(conversation.id, 'binding-1');
      barrier.resolve(false);

      await expect(pending).resolves.toBe(false);
      expect(conversation.sessionId).toBe('session-1');
      expect(persistence.saveMetadata).not.toHaveBeenCalled();
    },
  );

  it('applies duplicate and absent state deletions before updates while preserving unknown fields', async () => {
    const conversation = {
      ...createConversation(),
      providerState: {
        consumedSeed: 'pending-fork',
        replaced: 'old-value',
        retainedFutureField: { nested: true },
      },
    };
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 3);

    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      3,
      {
        providerId: 'claude',
        revision: 1,
        providerStateDeletes: [
          'consumedSeed',
          'absentKey',
          'consumedSeed',
          'replaced',
        ],
        providerState: {
          cursor: 2,
          replaced: 'new-value',
        },
        status: 'idle',
      },
    )).resolves.toBe(true);

    expect(persistence.saveMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        providerState: {
          retainedFutureField: { nested: true },
          cursor: 2,
          replaced: 'new-value',
        },
      }),
    );
    expect(conversation.providerState).toEqual({
      retainedFutureField: { nested: true },
      cursor: 2,
      replaced: 'new-value',
    });
  });

  it('persists consumed seed deletion before later invalidation clears session state', async () => {
    const conversation = {
      ...createConversation(),
      providerState: {
        consumedSeed: { source: 'checkpoint' },
        retainedFutureField: 'preserve-me',
      },
    };
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 3);

    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      3,
      {
        providerId: 'claude',
        revision: 1,
        providerSessionId: 'native-after-seed',
        providerStateDeletes: ['consumedSeed'],
        providerState: { activeCursor: 'cursor-1' },
        status: 'idle',
      },
    )).resolves.toBe(true);

    expect(persistence.saveMetadata).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        sessionId: 'native-after-seed',
        providerState: {
          retainedFutureField: 'preserve-me',
          activeCursor: 'cursor-1',
        },
      }),
    );

    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      3,
      {
        providerId: 'claude',
        revision: 2,
        providerStateDeletes: ['activeCursor'],
        status: 'invalidated',
        invalidation: {
          reason: 'provider-session-missing',
          recoverable: true,
        },
      },
    )).resolves.toBe(true);

    expect(persistence.saveMetadata).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        sessionId: null,
        providerState: {
          retainedFutureField: 'preserve-me',
        },
      }),
    );
    expect(conversation).toMatchObject({
      sessionId: null,
      providerState: {
        retainedFutureField: 'preserve-me',
      },
    });
  });

  it('canonicalizes provider state to absent when a snapshot consumes its final key', async () => {
    const conversation = {
      ...createConversation(),
      providerState: { consumedSeed: 'pending-fork' },
    };
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 3);

    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      3,
      {
        providerId: 'claude',
        revision: 1,
        providerStateDeletes: ['consumedSeed'],
        status: 'idle',
      },
    )).resolves.toBe(true);

    expect(conversation.providerState).toBeUndefined();
    expect(persistence.saveMetadata).toHaveBeenCalledWith(
      expect.not.objectContaining({ providerState: expect.anything() }),
    );
  });

  it('supersedes queued snapshots when a newer binding is registered', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const barrier = deferred<void>();
    persistence.saveMetadata.mockImplementationOnce(async () => {
      await barrier.promise;
    });
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'old-binding', 1);
    const blockingSave = repository.rename(conversation.id, 'Block');
    const stale = repository.persistExecutionSnapshot(
      conversation.id,
      'old-binding',
      1,
      {
        providerId: 'claude',
        revision: 1,
        providerSessionId: 'stale-native',
        status: 'idle',
      },
    );
    repository.registerExecutionBinding(conversation.id, 'new-binding', 2);
    barrier.resolve();

    await Promise.all([blockingSave, stale]);

    expect(persistence.saveMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'stale-native' }),
    );
  });

  it('serializes legacy migration and projects latest conversation state', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const calls: string[] = [];
    persistence.saveMetadata.mockImplementation(async (metadata) => {
      calls.push(`save:${metadata.title}`);
    });
    persistence.deleteLegacyMetadata.mockImplementation(async () => {
      calls.push('delete-legacy');
    });
    const { repository } = createRepository(conversation, persistence);
    conversation.title = 'Latest title';

    await repository.adoptMetadataConversations([
      { conversation, needsMigration: false, source: 'legacy' },
    ]);

    expect(calls).toEqual(['save:Latest title', 'delete-legacy']);
  });

  it('rewrites current metadata after timestamp schema migration', async () => {
    const conversation = createConversation();
    conversation.lastActivityAt = 42;
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);

    await repository.adoptMetadataConversations([
      { conversation, needsMigration: true, source: 'current' },
    ]);

    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      lastActivityAt: 42,
    }));
    expect(persistence.saveMetadata.mock.calls[0][0]).not.toHaveProperty('updatedAt');
    expect(persistence.saveMetadata.mock.calls[0][0]).not.toHaveProperty('lastResponseAt');
    expect(persistence.deleteLegacyMetadata).not.toHaveBeenCalled();
  });

  it('preserves provider state while migrating an unhydrated metadata shell', async () => {
    const conversation = createConversation();
    conversation.providerState = {
      providerSessionId: 'native-session',
      subagentData: {
        'task-1': {
          id: 'task-1',
          description: 'Completed background task',
          status: 'completed',
          result: 'Recovered result',
          toolCalls: [],
          isExpanded: false,
        },
      },
    };
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);

    await repository.adoptMetadataConversations([
      { conversation, needsMigration: true, source: 'current' },
    ]);

    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: conversation.id,
      providerState: conversation.providerState,
    }));
  });

  it('applies note renames to metadata adopted after the rename event', async () => {
    const existing = createConversation('existing');
    const persistence = createPersistence();
    const { repository } = createRepository(existing, persistence);
    await repository.rewriteCurrentNotePaths('Notes/Old.md', 'Notes/New.md');
    persistence.saveMetadata.mockClear();

    const deferredConversation = createConversation('deferred');
    deferredConversation.currentNote = 'Notes/Old.md';
    repository.mergeMetadataConversations([deferredConversation]);
    await repository.adoptMetadataConversations([
      { conversation: deferredConversation, needsMigration: false, source: 'current' },
    ]);

    expect(deferredConversation.currentNote).toBe('Notes/New.md');
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id: 'deferred',
      currentNote: 'Notes/New.md',
    }));
  });
});

describe('ConversationRepository deletion, fork, and rewind persistence', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('marks deletion durably before ordered cleanup and never invokes provider-native deletion', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const calls: string[] = [];
    persistence.markDeleted.mockImplementation(async () => {
      calls.push('marker');
    });
    persistence.deleteCurrentMetadata.mockImplementation(async () => {
      calls.push('current');
    });
    persistence.deleteLegacyMetadata.mockImplementation(async () => {
      calls.push('legacy');
    });
    persistence.deleteInputLedger.mockImplementation(async () => {
      calls.push('ledger');
    });
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: jest.fn(),
    } as any);
    const { repository, onConversationDeleted } = createRepository(
      conversation,
      persistence,
    );

    await repository.delete(conversation.id);

    expect(calls).toEqual(['marker', 'current', 'legacy', 'ledger']);
    expect(onConversationDeleted).toHaveBeenCalledWith(conversation.id);
    expect(repository.getCachedConversation(conversation.id)).toBeNull();
  });

  it('rolls back in-memory deletion when marker creation fails without removing durable data', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    persistence.markDeleted.mockRejectedValue(new Error('marker failed'));
    const { repository, onConversationDeleted } = createRepository(
      conversation,
      persistence,
    );

    await expect(repository.delete(conversation.id)).rejects.toThrow(
      'marker failed',
    );

    expect(repository.getCachedConversation(conversation.id)).toBe(conversation);
    expect(persistence.deleteCurrentMetadata).not.toHaveBeenCalled();
    expect(persistence.deleteLegacyMetadata).not.toHaveBeenCalled();
    expect(persistence.deleteInputLedger).not.toHaveBeenCalled();
    expect(onConversationDeleted).not.toHaveBeenCalled();
  });

  it('restores the exact live binding and replays the newest snapshot after marker failure', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const marker = deferred<void>();
    persistence.markDeleted.mockReturnValue(marker.promise);
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 4);

    const deletion = repository.delete(conversation.id);
    await Promise.resolve();
    await Promise.resolve();
    expect(persistence.markDeleted).toHaveBeenCalledTimes(1);

    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 1,
        providerSessionId: 'superseded-during-delete',
        status: 'executing',
      },
    )).resolves.toBe(false);
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 2,
        providerSessionId: 'native-during-delete',
        providerState: { cursor: 2 },
        status: 'idle',
      },
    )).resolves.toBe(false);
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      5,
      {
        providerId: 'claude',
        revision: 3,
        providerSessionId: 'wrong-generation-during-delete',
        status: 'idle',
      },
    )).resolves.toBe(false);
    marker.reject(new Error('marker failed'));

    await expect(deletion).rejects.toThrow('marker failed');
    expect(repository.getCachedConversation(conversation.id)).toBe(conversation);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'native-during-delete',
        providerState: { cursor: 2 },
      }),
    );
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 3,
        providerSessionId: 'native-after-rollback',
        status: 'idle',
      },
    )).resolves.toBe(true);
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      5,
      {
        providerId: 'claude',
        revision: 4,
        providerSessionId: 'wrong-generation',
        status: 'idle',
      },
    )).resolves.toBe(false);
  });

  it('does not replay a transient-deletion snapshot over a replacement binding', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const marker = deferred<void>();
    const replayCheckStarted = deferred<void>();
    const replayDeletionCheck = deferred<boolean>();
    persistence.markDeleted.mockReturnValue(marker.promise);
    persistence.isDeleted
      .mockImplementationOnce(async () => {
        replayCheckStarted.resolve();
        return replayDeletionCheck.promise;
      })
      .mockResolvedValue(false);
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'old-binding', 4);

    const deletion = repository.delete(conversation.id);
    await Promise.resolve();
    await Promise.resolve();
    await repository.persistExecutionSnapshot(
      conversation.id,
      'old-binding',
      4,
      {
        providerId: 'claude',
        revision: 2,
        providerSessionId: 'obsolete-native',
        status: 'idle',
      },
    );
    marker.reject(new Error('marker failed'));
    await replayCheckStarted.promise;

    repository.registerExecutionBinding(conversation.id, 'new-binding', 5);
    replayDeletionCheck.resolve(false);

    await expect(deletion).rejects.toThrow('marker failed');
    expect(persistence.saveMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'obsolete-native' }),
    );
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'new-binding',
      5,
      {
        providerId: 'claude',
        revision: 1,
        providerSessionId: 'replacement-native',
        status: 'idle',
      },
    )).resolves.toBe(true);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'replacement-native' }),
    );
  });

  it('does not replay a transient-deletion snapshot after its binding is released', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const marker = deferred<void>();
    persistence.markDeleted.mockReturnValue(marker.promise);
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 4);

    const deletion = repository.delete(conversation.id);
    await Promise.resolve();
    await Promise.resolve();
    await repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 2,
        providerSessionId: 'released-native',
        status: 'idle',
      },
    );
    repository.releaseExecutionBinding(conversation.id, 'binding-1');
    marker.reject(new Error('marker failed'));

    await expect(deletion).rejects.toThrow('marker failed');
    expect(persistence.saveMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'released-native' }),
    );
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 3,
        providerSessionId: 'released-native-later',
        status: 'idle',
      },
    )).resolves.toBe(false);
  });

  it('keeps a racing snapshot fenced when the deletion marker succeeds', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const marker = deferred<void>();
    persistence.markDeleted.mockReturnValue(marker.promise);
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding-1', 4);

    const deletion = repository.delete(conversation.id);
    await Promise.resolve();
    await Promise.resolve();
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 2,
        providerSessionId: 'must-stay-deleted',
        status: 'idle',
      },
    )).resolves.toBe(false);
    marker.resolve();

    await expect(deletion).resolves.toBeUndefined();
    expect(repository.getCachedConversation(conversation.id)).toBeNull();
    expect(persistence.saveMetadata).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'must-stay-deleted' }),
    );
    await expect(repository.persistExecutionSnapshot(
      conversation.id,
      'binding-1',
      4,
      {
        providerId: 'claude',
        revision: 3,
        providerSessionId: 'must-stay-deleted-later',
        status: 'idle',
      },
    )).resolves.toBe(false);
  });

  it('retries the UI association callback and cleanup after a post-marker callback failure', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const calls: string[] = [];
    persistence.markDeleted.mockImplementation(async () => {
      calls.push('marker');
    });
    persistence.deleteCurrentMetadata.mockImplementation(async () => {
      calls.push('current');
    });
    persistence.deleteLegacyMetadata.mockImplementation(async () => {
      calls.push('legacy');
    });
    persistence.deleteInputLedger.mockImplementation(async () => {
      calls.push('ledger');
    });
    const { repository, onConversationDeleted } = createRepository(
      conversation,
      persistence,
    );
    onConversationDeleted
      .mockImplementationOnce(async () => {
        calls.push('callback');
        throw new Error('tab cleanup failed');
      })
      .mockImplementation(async () => {
        calls.push('callback');
      });

    await expect(repository.delete(conversation.id)).rejects.toThrow(
      'tab cleanup failed',
    );

    expect(calls).toEqual([
      'marker',
      'callback',
      'current',
      'legacy',
      'ledger',
    ]);
    expect(repository.getCachedConversation(conversation.id)).toBeNull();
    expect(repository.mergeMetadataConversations([
      createConversation(conversation.id),
    ])).toEqual([]);

    await repository.retryDeletedConversationCleanup(conversation.id);

    expect(calls).toEqual([
      'marker',
      'callback',
      'current',
      'legacy',
      'ledger',
      'callback',
      'current',
      'legacy',
      'ledger',
    ]);
    expect(persistence.markDeleted).toHaveBeenCalledTimes(1);
    expect(onConversationDeleted).toHaveBeenCalledTimes(2);
  });

  it('keeps a tombstoned conversation invisible after cleanup failure and allows retry', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    persistence.deleteLegacyMetadata.mockRejectedValueOnce(
      new Error('legacy cleanup failed'),
    );
    const { repository, onConversationDeleted } = createRepository(
      conversation,
      persistence,
    );

    await expect(repository.delete(conversation.id)).rejects.toThrow(
      'legacy cleanup failed',
    );
    expect(repository.getCachedConversation(conversation.id)).toBeNull();
    expect(repository.mergeMetadataConversations([
      createConversation(conversation.id),
    ])).toEqual([]);

    await repository.retryDeletedConversationCleanup(conversation.id);
    expect(onConversationDeleted).toHaveBeenCalledTimes(2);
    expect(persistence.deleteCurrentMetadata).toHaveBeenCalledTimes(2);
    expect(persistence.deleteLegacyMetadata).toHaveBeenCalledTimes(2);
    expect(persistence.deleteInputLedger).toHaveBeenCalledTimes(1);
    expect(onConversationDeleted.mock.invocationCallOrder[1]).toBeLessThan(
      persistence.deleteCurrentMetadata.mock.invocationCallOrder[1],
    );
  });

  it('fences a late snapshot and queued save so deletion cannot recreate metadata', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const barrier = deferred<void>();
    persistence.saveMetadata.mockImplementationOnce(async () => {
      await barrier.promise;
    });
    const { repository } = createRepository(conversation, persistence);
    repository.registerExecutionBinding(conversation.id, 'binding', 1);
    const firstSave = repository.rename(conversation.id, 'In flight');
    const snapshot = repository.persistExecutionSnapshot(
      conversation.id,
      'binding',
      1,
      {
        providerId: 'claude',
        revision: 1,
        providerSessionId: 'late-native',
        status: 'idle',
      },
    );
    const deletion = repository.delete(conversation.id);
    barrier.resolve();

    await Promise.all([firstSave, snapshot, deletion]);

    const markerCall = persistence.markDeleted.mock.invocationCallOrder[0];
    const laterMetadataWrite = persistence.saveMetadata.mock.invocationCallOrder
      .find((order) => order > markerCall);
    expect(laterMetadataWrite).toBeUndefined();
  });

  it('fences an in-flight legacy migration before writing the deletion marker', async () => {
    const conversation = createConversation();
    const persistence = createPersistence();
    const { repository } = createRepository(conversation, persistence);

    const migration = repository.adoptMetadataConversations([
      { conversation, needsMigration: false, source: 'legacy' },
    ]);
    const deletion = repository.delete(conversation.id);
    await Promise.all([migration, deletion]);

    const markerOrder = persistence.markDeleted.mock.invocationCallOrder[0];
    expect(
      persistence.saveMetadata.mock.invocationCallOrder.some(
        (order) => order > markerOrder,
      ),
    ).toBe(false);
    expect(
      persistence.deleteLegacyMetadata.mock.invocationCallOrder.some(
        (order) => order > markerOrder,
      ),
    ).toBe(true);
  });

  it.each([
    ['current metadata', 'deleteCurrentMetadata'],
    ['input ledger', 'deleteInputLedger'],
  ] as const)(
    'keeps deletion semantic and retryable when %s cleanup fails',
    async (_label, method) => {
      const conversation = createConversation();
      const persistence = createPersistence();
      persistence[method].mockRejectedValueOnce(new Error(`${method} failed`));
      const { repository } = createRepository(conversation, persistence);

      await expect(repository.delete(conversation.id)).rejects.toThrow(
        `${method} failed`,
      );
      expect(repository.getCachedConversation(conversation.id)).toBeNull();

      await repository.retryDeletedConversationCleanup(conversation.id);
      expect(persistence[method]).toHaveBeenCalledTimes(2);
      expect(persistence.deleteInputLedger).toHaveBeenCalled();
    },
  );

  it('copies fork inputs through a checkpoint without sharing mutable records', async () => {
    const source = createConversation('source');
    const target = createConversation('target');
    const sourceLedger = createLedger(source.id, [
      createInputRecord({
        id: 'source-1',
        providerAssistantMessageId: 'checkpoint-1',
      }),
      createInputRecord({
        id: 'source-2',
        userTurnOrdinal: 2,
        providerAssistantMessageId: 'checkpoint-2',
      }),
    ]);
    const persistence = createPersistence();
    persistence.loadInputLedger.mockImplementation(async (id) => (
      id === source.id
        ? { status: 'loaded', ledger: sourceLedger }
        : { status: 'missing' }
    ));
    const { repository } = createRepository(source, persistence);
    repository.mergeMetadataConversations([target]);

    await repository.copyConversationInputsForFork(
      source.id,
      target.id,
      'checkpoint-1',
    );
    const targetLedger = await repository.getConversationInputLedger(target.id);

    expect(targetLedger?.records.map(({ id }) => id)).toEqual(['source-1']);
    expect(targetLedger?.records[0]).not.toBe(sourceLedger.records[0]);
    targetLedger!.records[0].canonicalText = 'Changed target';
    expect(sourceLedger.records[0].canonicalText).toBe('Hello');
  });

  it('rewind truncation removes the selected input and every later record', async () => {
    const conversation = createConversation();
    const ledger = createLedger(conversation.id, [
      createInputRecord({ id: 'input-1' }),
      createInputRecord({ id: 'input-2', userTurnOrdinal: 2 }),
      createInputRecord({ id: 'input-3', userTurnOrdinal: 3 }),
    ]);
    const persistence = createPersistence({ status: 'loaded', ledger });
    const { repository } = createRepository(conversation, persistence);

    await repository.truncateConversationInputsFrom(
      conversation.id,
      'input-2',
    );

    expect(ledger.records.map(({ id }) => id)).toEqual(['input-1']);
    expect(persistence.saveInputLedger).toHaveBeenCalledWith(
      conversation.id,
      ledger,
    );
  });

  it('never reuses a durable tombstoned conversation ID', async () => {
    const persistence = createPersistence();
    persistence.isDeleted.mockResolvedValue(true);
    const { repository } = createRepository(
      createConversation('existing'),
      persistence,
    );

    await expect(repository.create({
      providerId: 'claude',
      sessionId: 'tombstoned',
    })).rejects.toThrow('Conversation ID is permanently deleted');
  });
});

it('passes native history context lazily to the provider save projection', async () => {
  const conversation = createConversation();
  const projected = { providerSessionId: 'native-session' };
  const buildPersistedProviderState = jest.fn((_conversation, options) => {
    expect(options.getNativeHistory()).toMatchObject({ vaultPath: '/vault' });
    return projected;
  });
  const spy = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
    hydrateConversationHistory: jest.fn(), buildPersistedProviderState,
    resolveSessionIdForConversation: jest.fn(),
    isPendingForkConversation: jest.fn(),
    buildForkProviderState: jest.fn(),
  });
  try {
    const { repository, persistence } = createRepository(conversation);
    await repository.persistConversations([conversation]);
    expect(buildPersistedProviderState).toHaveBeenCalledTimes(1);
    expect(persistence.saveMetadata).toHaveBeenCalledWith(expect.objectContaining({ providerState: projected }));
  } finally { spy.mockRestore(); }
});

describe('committed conversation mutations', () => {
  it('does not expose or re-save a rejected rename through a queued pin', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    const started = deferred();
    const write = deferred();
    persistence.saveMetadata.mockImplementationOnce(() => { started.resolve(); return write.promise; });
    const rename = repository.rename(conversation.id, 'Failed');
    await started.promise;
    const pin = repository.setPinned(conversation.id, true);
    const pendingTitle = repository.getMetadata(conversation.id)?.title;
    write.reject(new Error('disk'));
    await expect(rename).rejects.toThrow('disk');
    await pin;
    expect(pendingTitle).toBe('Conversation');
    expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Conversation', isPinned: true }));
  });

  it('keeps the first durable title and original fields when the next write fails', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    persistence.saveMetadata.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('disk'));
    const first = repository.rename(conversation.id, 'First');
    const next = repository.update(conversation.id, { title: 'Second', sessionId: 'bad', currentNote: 'bad.md' });
    await first;
    await expect(next).rejects.toThrow('disk');
    expect(conversation.title).toBe('First');
    expect(conversation.sessionId).toBe('session-1');
    expect(conversation.currentNote).toBeUndefined();
    expect(persistence.saveMetadata.mock.calls[0][0].title).toBe('First');
  });

  it.each(['id', 'providerId', 'createdAt', 'origin', 'turnModels', 'isUnread', 'modelRecoverySource'])(
    'rejects the entire patch containing %s', async field => {
      const conversation = createConversation();
      const { repository, persistence } = createRepository(conversation);
      await expect(repository.update(conversation.id, { title: 'bad', [field]: 'invalid' })).rejects.toThrow(field);
      expect(conversation.title).toBe('Conversation');
      expect(persistence.saveMetadata).not.toHaveBeenCalled();
    },
  );

  it('does not retain an uncommitted conversation after creation fails', async () => {
    const { repository, persistence } = createRepository();
    persistence.saveMetadata.mockRejectedValueOnce(new Error('disk'));
    await expect(repository.create({ sessionId: 'failed-create' })).rejects.toThrow('disk');
    expect(repository.getSync('failed-create')).toBeNull();
  });

  it('does not leak a failed execution snapshot through a later rename', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    repository.registerExecutionBinding(conversation.id, 'b', 1);
    persistence.saveMetadata.mockRejectedValueOnce(new Error('disk'));
    await expect(repository.persistExecutionSnapshot(conversation.id, 'b', 1, {
      providerId: 'claude', providerSessionId: 'new', status: 'idle', revision: 1,
    })).rejects.toThrow('disk');
    await repository.rename(conversation.id, 'Later');
    expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'session-1' }));
  });
});

it('keeps the committed note path when its metadata write fails', async () => {
  const conversation = createConversation();
  conversation.currentNote = 'first.md';
  const { repository, persistence } = createRepository(conversation);
  persistence.saveMetadata.mockRejectedValueOnce(new Error('disk'));
  await expect(repository.rewriteCurrentNotePaths('first.md', 'next.md')).rejects.toThrow('disk');
  expect(conversation.currentNote).toBe('first.md');
});

it('isolates failed session resets from the live provider binding', async () => {
  const conversation = createConversation();
  const { repository, persistence } = createRepository(conversation);
  const service = ProviderRegistry.getConversationHistoryService('claude');
  const reset = jest.spyOn(service, 'resolveMissingConversationSession').mockImplementation(async draft => {
    draft.sessionId = null;
    return 'reset' as const;
  });
  try {
    persistence.saveMetadata.mockRejectedValueOnce(new Error('disk'));
    await expect(repository.handleMissingProviderSession(conversation.id)).rejects.toThrow('disk');
    expect(conversation.sessionId).toBe('session-1');
  } finally {
    reset.mockRestore();
  }
});

describe('title generation ownership', () => {
  it('commits title and status together and rejects a late completion after a same-text manual rename', async () => {
    const { repository, persistence } = createRepository();
    const token = await repository.beginTitleGeneration('conversation-1', 'Conversation');
    expect(token).not.toBeNull();
    const manual = repository.rename('conversation-1', 'Conversation');
    const late = repository.completeTitleGeneration('conversation-1', token!, 'Stale');
    await manual;
    await expect(late).resolves.toBe(false);
    expect(repository.getSync('conversation-1')?.titleGenerationStatus).toBeUndefined();
    expect(persistence.saveMetadata).toHaveBeenCalledTimes(2);
  });

  it('only publishes the newest generation and never applies it to a replacement record', async () => {
    const { repository, persistence } = createRepository();
    const id = 'conversation-1';
    const older = await repository.beginTitleGeneration(id, 'Conversation');
    const latest = await repository.beginTitleGeneration(id, 'Conversation');
    await expect(repository.completeTitleGeneration(id, older!, null)).resolves.toBe(false);
    await expect(repository.completeTitleGeneration(id, latest!, 'Latest')).resolves.toBe(true);
    expect(persistence.saveMetadata).toHaveBeenCalledTimes(3);
    expect(persistence.saveMetadata).toHaveBeenLastCalledWith(expect.objectContaining({
      title: 'Latest', titleGenerationStatus: 'success',
    }));
    await expect(repository.completeTitleGeneration(id, latest!, 'Again')).resolves.toBe(false);
    const replacement = await repository.beginTitleGeneration(id, 'Latest');
    repository.replaceAll([createConversation()]);
    await expect(repository.completeTitleGeneration(id, replacement!, 'Late')).resolves.toBe(false);
    expect(repository.getSync(id)?.title).toBe('Conversation');
  });

  it('keeps ownership after a failed rename and refuses to resurrect deleted conversations', async () => {
    const { repository, persistence } = createRepository();
    const id = 'conversation-1';
    await expect(repository.beginTitleGeneration(id, 'Old title')).resolves.toBeNull();
    const token = await repository.beginTitleGeneration(id, 'Conversation');
    persistence.saveMetadata.mockRejectedValueOnce(new Error('disk'));
    await expect(repository.rename(id, 'Manual')).rejects.toThrow('disk');
    await expect(repository.completeTitleGeneration(id, token!, 'AI')).resolves.toBe(true);
    const late = await repository.beginTitleGeneration(id, 'AI');
    await repository.delete(id);
    await expect(repository.completeTitleGeneration(id, late!, 'Late')).resolves.toBe(false);
  });
});

describe('releasing idle history', () => {
  afterEach(() => jest.restoreAllMocks());

  it('releases and lazily reloads a native transcript without losing list metadata', async () => {
    const conversation = createConversation();
    const { repository, persistence } = createRepository(conversation);
    const hydrate = jest.fn(async (target: Conversation) => {
      target.messages = [{ id: 'u', role: 'user', timestamp: 1, content: 'History' }];
    });
    jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
      hydrateConversationHistory: hydrate,
      resolveSessionIdForConversation: target => target?.sessionId ?? null,
      isPendingForkConversation: () => false,
      buildForkProviderState: () => ({}),
    });
    await repository.getById(conversation.id);
    const before = repository.list();
    await expect(repository.releaseHistory(conversation.id, () => true)).resolves.toBe(true);
    expect(conversation.messages).toHaveLength(0);
    expect(repository.list()).toEqual(before);
    expect(repository.getMetadata(conversation.id)).toEqual(before[0]);
    expect(repository.findEmpty()).toBeNull();
    await repository.rename(conversation.id, 'New');
    const restored = await repository.getById(conversation.id);
    expect(restored?.messages[0].content).toBe('History');
    expect(restored?.title).toBe('New');
    expect(hydrate).toHaveBeenCalledTimes(2);
    expect(persistence.loadInputLedger).toHaveBeenCalledTimes(2);
  });

  it('preserves a seed without a native transcript, including local content and turn models', async () => {
    const conversation = createConversation();
    conversation.sessionId = null;
    const messages: Conversation['messages'] = [
      { role: 'user', id: 'u', content: 'draft', timestamp: 1 },
      { role: 'assistant', id: 'a', content: 'reply', timestamp: 2, modelName: 'test-model' },
    ];
    conversation.messages = structuredClone(messages);
    const { repository } = createRepository(conversation);
    await expect(repository.releaseHistory(conversation.id, () => false)).resolves.toBe(false);
    expect(conversation.messages).toEqual(messages);
    await expect(repository.releaseHistory(conversation.id, () => true)).resolves.toBe(true);
    expect(conversation.messages).toHaveLength(0);
    expect(repository.getMetadata(conversation.id)?.messageCount).toBe(2);
    await repository.setPinned(conversation.id, true);
    const [first, second] = await Promise.all([repository.getById(conversation.id), repository.getById(conversation.id)]);
    expect(first?.messages).toEqual(messages);
    expect(first).toBe(second);
  });

  it('cannot release a reattached session while queued behind a write', async () => {
    const conversation = createConversation();
    conversation.messages = [{ role: 'user', id: 'u', content: 'keep', timestamp: 1 }];
    const { repository, persistence } = createRepository(conversation);
    const save = deferred();
    persistence.saveMetadata.mockReturnValueOnce(save.promise);
    const renaming = repository.rename(conversation.id, 'Busy');
    let attached = false;
    const releasing = repository.releaseHistory(conversation.id, () => !attached);
    attached = true;
    save.resolve();
    await renaming;
    await expect(releasing).resolves.toBe(false);
    expect(conversation.messages).toHaveLength(1);
  });
});

it('preserves the last transcript when a provider binding is cleared before eviction', async () => {
  const conversation = createConversation();
  const { repository } = createRepository(conversation);
  const history = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
    hydrateConversationHistory: async target => {
      if (target.sessionId) target.messages = [{ id: 'u', role: 'user', timestamp: 1, content: 'keep' }];
    },
    resolveSessionIdForConversation: target => target?.sessionId ?? null,
    isPendingForkConversation: () => false,
    buildForkProviderState: () => ({}),
  });
  try {
    await repository.getById(conversation.id);
    await repository.update(conversation.id, { sessionId: null, providerState: undefined });
    await expect(repository.releaseHistory(conversation.id, () => true)).resolves.toBe(true);
    await expect(repository.reloadNativeHistory(conversation.id)).rejects.toThrow('Native history');
    expect((await repository.getById(conversation.id))?.messages[0].content).toBe('keep');
  } finally {
    history.mockRestore();
  }
});
