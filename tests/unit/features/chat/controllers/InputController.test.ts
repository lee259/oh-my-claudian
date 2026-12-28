import { createMockEl } from '@test/helpers/MockElement';
import { Notice } from 'obsidian';

import type { ProviderExecutionEvent } from '@/core/execution';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ImageAttachment } from '@/core/types';
import {
  InputController,
  type InputControllerDeps,
} from '@/features/chat/controllers/InputController';
import {
  ChatExecutionPreHandoffError,
  type ChatTurnSubmission,
} from '@/features/chat/execution/ChatExecutionCoordinator';
import { RuntimeComposer } from '@/features/chat/sessions/RuntimeComposer';
import { ChatState } from '@/features/chat/state/ChatState';
import type { AsyncQuestionInteractionRequest, ChatInteractionPresentation } from '@/features/chat/state/PendingChatInteractions';
import { ComposerEditor } from '@/features/chat/ui/ComposerEditor';
import { CODEX_PROVIDER_CAPABILITIES } from '@/providers/codex/capabilities';
import { getGrokConversationCapabilities } from '@/providers/grok/capabilities';
import { getOpencodeConversationCapabilities } from '@/providers/opencode/capabilities';

jest.mock('@/core/providers/ProviderRegistry', () => ({
  ProviderRegistry: {
    getCapabilities: jest.fn().mockReturnValue({
      providerId: 'claude',
      supportsFork: true,
      supportsNativeHistory: true,
      supportsUnansweredPromptWithdrawal: true,
      supportsPlanMode: true,
      supportsTurnSteer: true,
    }),
    formatQuestionReply: jest.fn().mockReturnValue({ content: 'Selected: Blue', displayContent: '' }),
  },
}));

jest.mock('@/core/providers/ProviderSettingsCoordinator', () => ({
  ProviderSettingsCoordinator: {
    getProviderSettingsSnapshot: jest.fn().mockReturnValue({
      effortLevel: 'high',
      model: 'claude-model',
      permissionMode: 'normal',
      serviceTier: 'standard',
    }),
  },
}));

function createInput(): HTMLTextAreaElement {
  return {
    dispatchEvent: jest.fn().mockReturnValue(true),
    focus: jest.fn(),
    value: '',
  } as unknown as HTMLTextAreaElement;
}

function deferred<T>(): {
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
  return { promise, reject, resolve };
}

async function waitForCall(mock: jest.Mock): Promise<void> {
  for (let attempt = 0; attempt < 20 && mock.mock.calls.length === 0; attempt++) {
    await Promise.resolve();
  }
  expect(mock).toHaveBeenCalled();
}

function requestedUserMessageStarted(
  content: string,
  sequence: number,
  nativeUserMessageId?: string,
): ProviderExecutionEvent {
  return {
    content,
    ...(nativeUserMessageId ? { nativeUserMessageId } : {}),
    scope: {
      executionId: 'execution-1',
      kind: 'requested',
      sequence,
      sessionInstanceId: 'session-1',
      turnId: 'turn-1',
    },
    type: 'user_message_started',
  };
}

function createFixture(overrides: Record<string, unknown> = {}) {
  const {
    onReviewableSettlement,
    ...dependencyOverrides
  } = overrides;
  const state = new ChatState();
  state.currentConversationId = 'conversation-1';
  const input = createInput();
  const queueIndicator = createMockEl();
  state.queueIndicatorEl = queueIndicator as any;
  let id = 0;
  const coordinator = {
    acceptSteerFromProviderEvent: jest.fn().mockResolvedValue(true),
    cancel: jest.fn().mockResolvedValue(undefined),
    execute: jest.fn().mockResolvedValue({
      accepted: true,
      planCompleted: false,
      status: 'completed',
    }),
    releaseSteerCorrelation: jest.fn(),
    state: 'idle',
    steer: jest.fn().mockResolvedValue(true),
  };
  const plugin = {
    createConversation: jest.fn(),
    getConversationById: jest.fn().mockResolvedValue(null),
    getConversationList: jest.fn().mockReturnValue([]),
    getConversationSync: jest.fn().mockReturnValue({
      id: 'conversation-1',
      providerId: 'claude',
    }),
    beginTitleGeneration: jest.fn().mockResolvedValue(Symbol()),
      completeTitleGeneration: jest.fn().mockResolvedValue(true),
      renameConversation: jest.fn().mockResolvedValue(undefined),
    settings: {
      enableAutoTitleGeneration: false,
      permissionMode: 'normal',
      systemPrompt: '',
      useClaudianSystemPrompt: false,
    },
    updateConversation: jest.fn().mockResolvedValue(undefined),
  };
  const deps = {
    plugin,
    state,
    renderer: {
      addMessage: jest.fn().mockImplementation(() => {
        const el = createMockEl();
        el.createDiv({ cls: 'claudian-message-content' });
        return el;
      }),
      appendInterruptIndicator: jest.fn(),
      refreshActionButtons: jest.fn(),
      removeMessage: jest.fn(),
      setTranscriptExecutionScope: jest.fn(),
      updateLiveUserMessage: jest.fn(),
    },
    streamController: {
      appendText: jest.fn(),
      clearToolActivities: jest.fn(),
      finalizeCurrentTextBlock: jest.fn(),
      finalizeCurrentThinkingBlock: jest.fn(),
      flushPendingTools: jest.fn(),
      handleStreamChunk: jest.fn(),
      hideThinkingIndicator: jest.fn(),
      showThinkingIndicator: jest.fn(),
      updateUsage: jest.fn(),
    },
    selectionController: {
      getContext: jest.fn().mockReturnValue(null),
    },
    browserSelectionController: {
      getContext: jest.fn().mockReturnValue(null),
    },
    canvasSelectionController: {
      getContext: jest.fn().mockReturnValue(null),
    },
    conversationController: {
      clearTerminalSubagentsFromMessages: jest.fn(),
      createNew: jest.fn().mockResolvedValue(undefined),
      generateFallbackTitle: jest.fn().mockReturnValue('Fallback title'),
      save: jest.fn().mockResolvedValue(undefined),
      updateHistoryDropdown: jest.fn(),
      withdrawStoppedPrompt: jest.fn().mockResolvedValue(false),
    },
    getInputEl: () => input,
    getInputContainerEl: () => createMockEl() as any,
    getWelcomeEl: () => null,
    getMessagesEl: () => createMockEl() as any,
    getFileContextManager: () => ({
      getCurrentNotePath: jest.fn().mockReturnValue(null),
      markCurrentNoteSent: jest.fn(),
      refreshFocusedNote: jest.fn(),
      shouldSendCurrentNote: jest.fn().mockReturnValue(false),
      startSession: jest.fn(),
      transformContextMentions: jest.fn((text: string) => text),
    }) as any,
    getImageContextManager: () => ({
      clearImages: jest.fn(),
      getAttachedImages: jest.fn().mockReturnValue([]),
      hasImages: jest.fn().mockReturnValue(false),
      setImages: jest.fn(),
    }) as any,
    getMcpServerSelector: () => null,
    getExternalContextSelector: () => null,
    getInstructionModeManager: () => null,
    getInstructionRefineService: () => null,
    getTitleGenerationService: () => null,
    getStatusPanel: () => null,
    generateId: () => `id-${++id}`,
    getAuxiliaryModel: () => 'claude-model',
    getExecutionCoordinator: () => coordinator,
    getSubagentManager: () => ({
      resetSpawnedCount: jest.fn(),
      resetStreamingState: jest.fn(),
    }) as any,
    getTabProviderId: () => 'claude',
    ensureExecutionInitialized: jest.fn().mockResolvedValue(true),
    ...dependencyOverrides,
    ...(typeof onReviewableSettlement === 'function'
      ? { captureReviewableSettlement: () => onReviewableSettlement as () => void }
      : {}),
  } as unknown as InputControllerDeps;
  return {
    controller: new InputController(deps),
    coordinator,
    deps,
    input,
    plugin,
    state,
  };
}

function presentAsyncQuestion(fixture: ReturnType<typeof createFixture>) {
  let request!: AsyncQuestionInteractionRequest;
  fixture.state.interactions.attachPresentation({
    requestAsyncQuestion: (value: AsyncQuestionInteractionRequest) => {
      request = value;
      return new Promise(() => undefined);
    },
    dismissInteraction: () => undefined,
  } as unknown as ChatInteractionPresentation);
  const tool = {
    id: 'question-1', name: 'AskUserQuestion', status: 'completed' as const,
    input: { replyMode: 'user-message', questions: [{ question: 'Color', options: [{ label: 'Blue' }] }] },
    resolvedAnswers: undefined as Record<string, string | string[]> | undefined,
  };
  fixture.state.addMessage({ id: 'question-message', role: 'assistant', content: '', timestamp: 1, toolCalls: [tool] });
  fixture.controller.updateAsyncQuestion(tool);
  return { request, tool };
}

describe('Side chat commands', () => {
  it('routes either alias outside the active provider turn', async () => {
    const openSideChat = jest.fn().mockResolvedValue(true);
    const fixture = createFixture({ openSideChat });
    fixture.state.isStreaming = true;
    fixture.input.value = '/btw What about this?\nAnd this?';
    await fixture.controller.sendMessage({ deliveryMode: 'steer' });
    expect(openSideChat).toHaveBeenLastCalledWith('What about this?\nAnd this?');
    expect(fixture.input.value).toBe('');
    fixture.input.value = '/side ';
    await fixture.controller.sendMessage();
    expect(openSideChat).toHaveBeenLastCalledWith('');
    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
    expect(fixture.coordinator.steer).not.toHaveBeenCalled();
  });

  it('preserves unavailable side commands while keeping explicit submissions literal', async () => {
    const openSideChat = jest.fn().mockResolvedValue(false);
    const fixture = createFixture({ openSideChat });
    fixture.input.value = '/side keep this';
    await fixture.controller.sendMessage();
    expect(fixture.input.value).toBe('/side keep this');
    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
    await fixture.controller.sendMessage({ content: '/side valid literal question' });
    expect(openSideChat).toHaveBeenCalledTimes(1);
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
  });

  it('deduplicates pending side chats and preserves newer parent input', async () => {
    const pending = deferred<boolean>();
    const openSideChat = jest.fn().mockReturnValue(pending.promise);
    const fixture = createFixture({ openSideChat });
    fixture.input.value = '/side question';
    const opening = fixture.controller.sendMessage();
    await fixture.controller.sendMessage();
    fixture.input.value = 'A new parent draft';
    pending.resolve(true);
    await opening;
    expect(openSideChat).toHaveBeenCalledTimes(1);
    expect(fixture.input.value).toBe('A new parent draft');
  });
});

describe('InputController coordinator execution', () => {
  it('preserves an unsent draft when restoring a prompt after rewind', () => {
    const { controller, input, state } = createFixture();
    state.isRewinding = true;
    input.value = 'unsent';
    controller.restoreRewoundMessageToComposer({ content: 'original' });
    expect(input.value).toBe('original\n\nunsent');
  });

  it.each([undefined, 1, 2])('projects live provider capabilities before persistence for version %s', nativeVersion => {
    const fixture = createFixture({ getTabProviderId: () => 'opencode' });
    fixture.state.isStreaming = true;
    fixture.plugin.getConversationSync.mockReturnValue({
      id: 'conversation-1', providerId: 'opencode', providerState: { nativeVersion: 1 },
    } as any);
    Object.assign(fixture.coordinator, { snapshot: { providerId: 'opencode', providerState: { nativeVersion } } });
    jest.mocked(ProviderRegistry.getCapabilities).mockImplementation((providerId, providerState) => ({
      providerId, supportsTurnSteer: providerState?.nativeVersion === 2,
    }) as any);
    expect(fixture.controller.canSteerFollowUp()).toBe(nativeVersion === 2);
    expect(ProviderRegistry.getCapabilities).toHaveBeenLastCalledWith('opencode', { nativeVersion });
  });

  it('keeps a failed queued answer retryable without retaining a duplicate for later delivery', async () => {
    jest.useFakeTimers();
    const fixture = createFixture();
    const execution = deferred<any>();
    fixture.coordinator.execute.mockReturnValueOnce(execution.promise);
    fixture.coordinator.steer.mockResolvedValueOnce(false);
    const turn = fixture.controller.sendMessage({ content: 'Generate a cover' });
    try {
      await waitForCall(fixture.coordinator.execute);
      const { request, tool } = presentAsyncQuestion(fixture);
      const submission = request.onSubmit({ Color: 'Blue' });
      const rejected = submission.catch((error: Error) => error);
      await waitForCall(fixture.coordinator.steer);
      fixture.coordinator.execute.mockResolvedValueOnce({ accepted: false, status: 'completed', planCompleted: false });
      execution.resolve({ accepted: true, status: 'completed', planCompleted: false });
      await turn;
      await jest.runOnlyPendingTimersAsync();
      expect(await rejected).toEqual(new Error('The answer was not sent. Please try again.'));
      expect(tool.resolvedAnswers).toBeUndefined();
      expect(fixture.state.requiresAction).toBe(true);
      expect(fixture.state.followUps.items).toEqual([]);
      await request.onSubmit({ Color: 'Blue' });
      expect(fixture.coordinator.execute).toHaveBeenCalledTimes(3);
    } finally {
      fixture.state.followUps.clear();
      execution.resolve({ accepted: true, status: 'completed', planCompleted: false });
      await turn;
      jest.useRealTimers();
    }
  });

  it('drains a question answer after steering is rejected while unrelated work remains gated', async () => {
    jest.useFakeTimers();
    const fixture = createFixture();
    const execution = deferred<any>();
    fixture.coordinator.execute.mockReturnValueOnce(execution.promise);
    fixture.coordinator.steer.mockResolvedValueOnce(false);
    const turn = fixture.controller.sendMessage({ content: 'Generate a cover' });
    try {
      await waitForCall(fixture.coordinator.execute);
      fixture.state.followUps.enqueue('ordinary', { content: 'Later request', editorContext: null, canvasContext: null });
      fixture.state.beginActionRequired('unrelated-approval');
      const { request, tool } = presentAsyncQuestion(fixture);
      const submission = request.onSubmit({ Color: 'Blue' });
      await waitForCall(fixture.coordinator.steer);
      execution.resolve({ accepted: true, status: 'completed', planCompleted: false });
      await turn;
      await jest.runOnlyPendingTimersAsync();
      expect(fixture.coordinator.execute.mock.calls.map(([value]) => value.canonicalText))
        .toEqual(['Generate a cover', 'Selected: Blue']);
      await submission;
      expect(tool.resolvedAnswers).toEqual({ Color: 'Blue' });
      expect(fixture.state.requiresAction).toBe(true);
      expect(fixture.state.followUps.items.map(item => item.id)).toEqual(['ordinary']);
    } finally {
      fixture.state.followUps.clear();
      execution.resolve({ accepted: true, status: 'completed', planCompleted: false });
      await turn;
      jest.useRealTimers();
    }
  });

  it('delivers an async question answer to the active turn without waiting behind ordinary follow-ups', async () => {
    const fixture = createFixture();
    const execution = deferred<any>();
    fixture.coordinator.execute.mockReturnValueOnce(execution.promise);
    const turn = fixture.controller.sendMessage({ content: 'Generate a cover' });
    await waitForCall(fixture.coordinator.execute);
    fixture.state.followUps.enqueue('ordinary', { content: 'Later request', editorContext: null, canvasContext: null });
    const { request, tool } = presentAsyncQuestion(fixture);
    const submission = request.onSubmit({ Color: 'Blue' });
    try {
      await waitForCall(fixture.coordinator.steer);
      await submission;
      for (let i = 0; i < 8; i++) await Promise.resolve();
      expect(fixture.coordinator.steer.mock.calls[0][0].canonicalText).toBe('Selected: Blue');
      expect(tool.resolvedAnswers).toEqual({ Color: 'Blue' });
      expect(fixture.state.requiresAction).toBe(false);
      expect(fixture.state.followUps.items.find(item => item.id === 'ordinary')?.status).toBe('queued');
    } finally {
      fixture.state.followUps.clear();
      execution.resolve({ accepted: true, status: 'completed', planCompleted: false });
      await turn;
    }
  });

  it('submits full reference paths from the short-name editor without using display labels', async () => {
    const editor = new ComposerEditor(createMockEl() as any, {
      vault: { getAbstractFileByPath: (path: string) => ({ path, name: 'plan.md', extension: 'md' }) },
    } as any);
    const fixture = createFixture({ getInputEl: () => editor.element });
    const canonical = 'Compare @one/plan.md and @two/plan.md';
    editor.element.value = canonical;
    await fixture.controller.sendMessage();
    expect(fixture.coordinator.execute.mock.calls[0][0].canonicalText).toBe(canonical);
    expect(editor.element.value).toBe('');
    editor.destroy();
  });

  it('clears all waiting input and withdrawn context when the conversation resets', () => {
    const fixture = createFixture();
    const observers = [jest.fn(), jest.fn(), jest.fn()];
    for (const [index, id] of ['editing', 'first', 'second'].entries()) {
      fixture.state.followUps.enqueue(id, {
        content: id, editorContext: null, canvasContext: null, onDelivery: observers[index],
      });
    }
    fixture.controller.editQueuedMessage('editing');
    fixture.state.followUps.pause();
    fixture.controller.clearQueuedMessage();
    expect(fixture.state.followUps.items).toEqual([]);
    expect(fixture.state.followUps.editingMessage).toBeNull();
    expect(fixture.state.followUps.paused).toBe(false);
    for (const observer of observers) {
      expect(observer).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledWith(false);
    }
  });

  it('ends the withdrawn editing context when the draft becomes a local command', async () => {
    const fixture = createFixture();
    const onDelivery = jest.fn();
    fixture.state.followUps.enqueue('edit', {
      content: 'Fix CSS', editorContext: null, canvasContext: null, onDelivery,
      turnRequest: { text: 'Fix CSS', contextFiles: ['original.md'] },
    });
    fixture.controller.editQueuedMessage('edit');
    fixture.input.value = '/add-dir Projects';
    await fixture.controller.sendMessage();
    expect(fixture.state.followUps.editingMessage).toBeNull();
    expect(onDelivery).toHaveBeenCalledTimes(1);
    expect(onDelivery).toHaveBeenCalledWith(false);
    fixture.input.value = 'Review the current note';
    await fixture.controller.sendMessage();
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
    expect(fixture.coordinator.execute.mock.calls[0][0].context?.contextFiles).toBeUndefined();
  });

  it('withdraws an edited item to the composer without losing its context or the existing draft', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.state.followUps.enqueue('edit', {
      content: 'Fix CSS', editorContext: null, canvasContext: null,
      turnRequest: { text: 'Fix CSS', contextFiles: ['original.md'], editorSelection: {
        mode: 'selection', notePath: 'original.md', selectedText: 'Original selection',
      } },
    });
    fixture.input.value = 'Run tests later';
    fixture.controller.editQueuedMessage('edit');
    expect(fixture.input.value).toBe('Fix CSS');
    expect(fixture.input.focus).toHaveBeenCalled();
    expect(fixture.state.followUps.items.map(item => item.message.content)).toEqual(['Run tests later']);
    fixture.input.value = 'Fix CSS only';
    jest.mocked(fixture.deps.selectionController.getContext).mockReturnValue({
      mode: 'selection', notePath: 'later.md', selectedText: 'Later selection',
    });
    await fixture.controller.sendMessage();
    expect(fixture.state.followUps.items[1].message.turnRequest).toEqual(expect.objectContaining({
      text: 'Fix CSS only', contextFiles: ['original.md'],
      editorSelection: expect.objectContaining({ selectedText: 'Original selection' }),
    }));
    expect(fixture.state.followUps.editingMessage).toBeNull();
    expect(fixture.input.value).toBe('');
  });

  it('restores an edited context after a definite pre-handoff rejection', async () => {
    const fixture = createFixture();
    fixture.state.followUps.enqueue('edit', { content: 'Fix', editorContext: null, canvasContext: null,
      turnRequest: { text: 'Fix', contextFiles: ['original.md'] } });
    fixture.controller.editQueuedMessage('edit');
    fixture.input.value = 'Fix only CSS';
    fixture.coordinator.execute.mockRejectedValueOnce(new ChatExecutionPreHandoffError(new Error('Not sent')));
    await fixture.controller.sendMessage();
    expect(fixture.input.value).toBe('Fix only CSS');
    expect(fixture.state.followUps.editingMessage?.turnRequest?.contextFiles).toEqual(['original.md']);
  });

  it('retains the withdrawn context when readiness fails before consuming the composer', async () => {
    const fixture = createFixture({ preflightExecution: jest.fn().mockResolvedValue('Not ready') });
    fixture.state.followUps.enqueue('edit', { content: 'Fix', editorContext: null, canvasContext: null,
      turnRequest: { text: 'Fix', contextFiles: ['original.md'] } });
    fixture.controller.editQueuedMessage('edit');
    fixture.input.value = 'Fix only CSS';
    await fixture.controller.sendMessage();
    expect(fixture.state.followUps.editingMessage?.turnRequest?.contextFiles).toEqual(['original.md']);
    expect(fixture.input.value).toBe('Fix only CSS');
  });

  it('does not queue the same composer draft twice while readiness is pending', async () => {
    const readiness = deferred<null>();
    const fixture = createFixture({ preflightExecution: jest.fn(() => readiness.promise) });
    fixture.input.value = 'Run tests';
    const first = fixture.controller.sendMessage();
    await fixture.controller.sendMessage();
    expect(fixture.state.followUps.items).toHaveLength(0);
    readiness.resolve(null);
    await first;
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
  });

  it('reports readiness rejections and releases the composer guard so the unchanged draft can retry', async () => {
    const onDiagnosticError = jest.fn();
    const fixture = createFixture({
      onDiagnosticError,
      preflightExecution: jest.fn()
        .mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValue(null),
    });
    fixture.input.value = 'Run tests';
    await fixture.controller.sendMessage();
    expect(onDiagnosticError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Unavailable' }));
    expect(fixture.input.value).toBe('Run tests');
    await fixture.controller.sendMessage();
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
  });

  it('captures queued input immediately without waiting for provider readiness', async () => {
    const preflight = jest.fn().mockReturnValue(new Promise(() => undefined));
    const fixture = createFixture({ preflightExecution: preflight });
    fixture.state.isStreaming = true;
    fixture.input.value = 'Run tests';
    await fixture.controller.sendMessage();
    expect(fixture.state.followUps.items[0].message.content).toBe('Run tests');
    expect(preflight).not.toHaveBeenCalled();
  }, 300);
  it('cancels an approved plan continuation that has not started when Stop is requested', async () => {
    jest.useFakeTimers();
    try {
      const fixture = createFixture();
      fixture.coordinator.execute.mockResolvedValueOnce({ accepted: true, planCompleted: true, status: 'completed' });
      jest.spyOn(fixture.controller as any, 'showPlanApproval').mockResolvedValue({
        decision: { type: 'implement' }, invalidated: false,
      });
      await fixture.controller.sendMessage({ content: 'Make a plan' });
      fixture.controller.cancelStreaming();
      await jest.runOnlyPendingTimersAsync();
      expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
    } finally { jest.useRealTimers(); }
  });
  it('settles only the discarded item observer and retains other queued input', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    const first = jest.fn();
    const second = jest.fn();
    await fixture.controller.sendMessage({ content: 'Fix', onDelivery: first });
    await fixture.controller.sendMessage({ content: 'Review', onDelivery: second });
    const id = fixture.state.followUps.items[0].id;
    fixture.controller.clearQueuedMessage(id);
    fixture.controller.clearQueuedMessage(id);
    expect(first).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith(false);
    expect(second).not.toHaveBeenCalled();
    expect(fixture.state.followUps.items.map(item => item.message.content)).toEqual(['Review']);
  });

  it('retains an unconfirmed direct steer without allowing it to be edited or resent', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.coordinator.steer.mockRejectedValueOnce(new Error('Acknowledgement lost'));
    await fixture.controller.sendMessage({ content: 'Keep it in CSS', deliveryMode: 'steer' });
    const item = fixture.state.followUps.items[0];
    fixture.controller.editQueuedMessage(item.id);
    expect(fixture.state.followUps.editingMessage).toBeNull();
    await fixture.controller.steerQueuedMessage(item.id);
    expect(fixture.state.followUps.items[0].message.content).toBe('Keep it in CSS');
    expect(fixture.state.followUps.items[0].status).toBe('uncertain');
    expect(fixture.state.followUps.paused).toBe(true);
    expect(fixture.coordinator.steer).toHaveBeenCalledTimes(1);
  });
  it('drains independent follow-ups in order without submitting the composer draft', async () => {
    jest.useFakeTimers();
    try {
      const fixture = createFixture();
      for (const [id, content] of [['test', 'Run tests'], ['review', 'Review changes']]) {
        fixture.state.followUps.enqueue(id, { content, editorContext: null, canvasContext: null });
      }
      fixture.input.value = 'Unfinished draft';
      await fixture.controller.sendMessage({ content: 'Fix' });
      await jest.runOnlyPendingTimersAsync();
      await jest.runOnlyPendingTimersAsync();
      expect(fixture.coordinator.execute.mock.calls.map(([submission]) => submission.canonicalText))
        .toEqual(['Fix', 'Run tests', 'Review changes']);
      expect(fixture.input.value).toBe('Unfinished draft');
      expect(fixture.state.followUps.items).toEqual([]);
    } finally { jest.useRealTimers(); }
  });

  it('keeps a queued turn paused when its handoff cannot be recorded', async () => {
    jest.useFakeTimers();
    try {
      const flushFollowUps = jest.fn().mockRejectedValue(new Error('disk unavailable'));
      const fixture = createFixture({ flushFollowUps });
      fixture.state.followUps.enqueue('waiting', { content: 'Update the note', editorContext: null, canvasContext: null });
      fixture.controller.resumeQueuedMessages();
      await jest.runOnlyPendingTimersAsync();
      expect(flushFollowUps).toHaveBeenCalled();
      expect(fixture.coordinator.execute).not.toHaveBeenCalled();
      expect(fixture.state.followUps.paused).toBe(true);
      expect(fixture.state.followUps.next?.id).toBe('waiting');
    } finally { jest.useRealTimers(); }
  });

  it('fences a scheduled queue submission when the runtime stops before its timer runs', async () => {
    jest.useFakeTimers();
    try {
      const fixture = createFixture();
      fixture.state.followUps.enqueue('test', { content: 'Run tests', editorContext: null, canvasContext: null });
      await fixture.controller.sendMessage({ content: 'Fix' });
      fixture.controller.cancelStreaming();
      await jest.runOnlyPendingTimersAsync();
      expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
      expect(fixture.state.followUps.items[0].status).toBe('queued');
      expect(fixture.state.followUps.paused).toBe(true);
    } finally { jest.useRealTimers(); }
  });
  it('fences a scheduled post-stop priority submission when another Stop occurs', async () => {
    jest.useFakeTimers();
    try {
      const fixture = createFixture();
      fixture.state.followUps.pause();
      fixture.state.followUps.enqueuePriority('after-stop', {
        content: 'Run this after Stop',
        editorContext: null,
        canvasContext: null,
      });

      fixture.controller.resumeQueuedMessages();
      expect(fixture.state.followUps.items[0].status).toBe('sending');
      fixture.controller.cancelStreaming();
      await jest.runOnlyPendingTimersAsync();

      expect(fixture.coordinator.execute).not.toHaveBeenCalled();
      expect(fixture.state.followUps.items[0].status).toBe('queued');
      expect(fixture.state.followUps.paused).toBe(true);
    } finally { jest.useRealTimers(); }
  });
  it('retains active turn ownership while follow-ups are submitted', async () => {
    const owner = { activeTurn: null as Promise<void> | null };
    const fixture = createFixture({ turnOwner: owner });
    const result = deferred<{ accepted: boolean; planCompleted: boolean; status: 'completed' }>();
    fixture.coordinator.execute.mockReturnValueOnce(result.promise);
    const main = fixture.controller.sendMessage({ content: 'Fix' });
    await waitForCall(fixture.coordinator.execute);
    const active = owner.activeTurn;
    await fixture.controller.sendMessage({ content: 'Test' });
    expect(owner.activeTurn).toBe(active);
    expect(owner.activeTurn).not.toBeNull();
    fixture.controller.cancelStreaming();
    result.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await main;
  });
  it('keeps a failed queued submission out of the current composer draft', async () => {
    const fixture = createFixture();
    fixture.state.followUps.enqueue('waiting', { content: 'Run tests', editorContext: null, canvasContext: null });
    fixture.input.value = 'Unfinished draft';
    fixture.coordinator.execute.mockRejectedValueOnce(new ChatExecutionPreHandoffError('No handoff'));
    jest.useFakeTimers();
    fixture.controller.resumeQueuedMessages();
    await jest.advanceTimersByTimeAsync(0);
    expect(fixture.input.value).toBe('Unfinished draft');
    expect(fixture.state.followUps.paused).toBe(true);
    expect(fixture.state.followUps.items).toHaveLength(1);
    expect(fixture.state.followUps.items[0].message.content).toBe('Run tests');
  });
  it('stops without merging waiting instructions into an unfinished draft', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'Run tests';
    await fixture.controller.sendMessage();
    fixture.input.value = 'Unfinished draft';
    fixture.controller.cancelStreaming();
    expect(fixture.input.value).toBe('Unfinished draft');
    expect(fixture.state.followUps.paused).toBe(true);
    expect(fixture.state.followUps.items[0].message.content).toBe('Run tests');
    expect(fixture.coordinator.cancel).toHaveBeenCalledTimes(1);
  });

  it('runs a new message entered after Stop without resuming older queued work', async () => {
    jest.useFakeTimers();
    try {
      const turnOwner = { activeTurn: null as Promise<void> | null };
      const fixture = createFixture({ turnOwner });
      fixture.state.followUps.enqueue('older-waiting', {
        content: 'older queued work',
        editorContext: null,
        canvasContext: null,
      });
      const cancelledResult = deferred<{
        accepted: boolean;
        planCompleted: boolean;
        status: 'cancelled';
      }>();
      const save = deferred<void>();
      fixture.coordinator.execute.mockReturnValueOnce(cancelledResult.promise);
      jest.mocked(fixture.deps.conversationController.save).mockReturnValueOnce(save.promise);

      const firstTurn = fixture.controller.sendMessage({ content: 'stop this run' });
      await waitForCall(fixture.coordinator.execute);
      fixture.controller.cancelStreaming();
      cancelledResult.resolve({ accepted: true, planCompleted: false, status: 'cancelled' });
      await waitForCall(fixture.deps.conversationController.save as jest.Mock);
      expect(fixture.state.isStreaming).toBe(false);
      expect(turnOwner.activeTurn).not.toBeNull();

      fixture.input.value = 'run this next';
      await fixture.controller.sendMessage();
      save.resolve();
      await firstTurn;
      await jest.runOnlyPendingTimersAsync();

      expect(fixture.coordinator.execute.mock.calls.map(([submission]) => submission.canonicalText))
        .toEqual(['stop this run', 'run this next']);
      expect(fixture.state.followUps.items.map(item => [item.id, item.status]))
        .toEqual([['older-waiting', 'queued']]);
      expect(fixture.state.followUps.paused).toBe(true);
    } finally { jest.useRealTimers(); }
  });

  it('pauses queued work when the current execution fails', async () => {
    const fixture = createFixture();
    fixture.state.followUps.enqueue('waiting', { content: 'Review', editorContext: null, canvasContext: null });
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true, planCompleted: false, status: 'error', error: new Error('Provider failed'),
    });
    await fixture.controller.sendMessage({ content: 'Fix' });
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
    expect(fixture.state.followUps.paused).toBe(true);
    expect(fixture.state.followUps.items[0].status).toBe('queued');
  });
  it('steers the new instruction directly and leaves earlier queued work alone', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'Run tests later';
    await fixture.controller.sendMessage();
    fixture.input.value = 'Keep the fix in CSS';
    await fixture.controller.sendMessage({ deliveryMode: 'steer' });
    expect(fixture.coordinator.steer).toHaveBeenCalledWith(expect.objectContaining({
      canonicalText: 'Keep the fix in CSS',
    }));
    expect(fixture.state.followUps.items.map(item => [item.message.content, item.status])).toEqual([
      ['Run tests later', 'queued'], ['Keep the fix in CSS', 'accepted'],
    ]);
    expect(fixture.input.value).toBe('');
  });
  it('queues separate follow-ups without mixing their selections', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'Fix CSS';
    jest.mocked(fixture.deps.selectionController.getContext).mockReturnValueOnce({
      mode: 'selection', notePath: 'styles.md', selectedText: 'first selection', startLine: 1,
    });
    await fixture.controller.sendMessage();
    fixture.input.value = 'Run tests';
    await fixture.controller.sendMessage();
    expect(fixture.state.followUps.items.map(item => item.message.content)).toEqual(['Fix CSS', 'Run tests']);
    expect(fixture.state.followUps.items[0].message.turnRequest?.editorSelection?.selectedText).toBe('first selection');
    expect(fixture.state.followUps.items[1].message.turnRequest?.editorSelection).toBeNull();
    expect(fixture.coordinator.steer).not.toHaveBeenCalled();
  });
  it('initializes without a composer element and keeps a pending plan in the model', async () => {
    const fixture = createFixture({ composer: new RuntimeComposer(), getInputEl: () => null,
      getInputContainerEl: () => null, getMessagesEl: () => null });
    const pending = fixture.state.interactions.requestLocalPlanApproval(
      { kind: 'local-plan', interactionId: 'headless-plan' }, new AbortController().signal,
    );
    expect(fixture.state.interactions.pending).toHaveLength(1);
    fixture.controller.detachInteractionPresentation();
    fixture.state.dismissInteractions('cancelled');
    await expect(pending).resolves.toMatchObject({ decision: null });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({
      providerId: 'claude',
      supportsFork: true,
      supportsNativeHistory: true,
      supportsUnansweredPromptWithdrawal: true,
      supportsPlanMode: true,
      supportsTurnSteer: true,
    } as any);
    jest.mocked(ProviderSettingsCoordinator.getProviderSettingsSnapshot).mockReturnValue({
      effortLevel: 'high',
      model: 'claude-model',
      permissionMode: 'normal',
      serviceTier: 'standard',
    });
  });

  it('delegates /clear to the layout-owned New action when it handles the command', async () => {
    const handleNewConversationCommand = jest.fn().mockResolvedValue(true);
    const fixture = createFixture({ handleNewConversationCommand });
    fixture.input.value = '/clear';

    await fixture.controller.sendMessage();

    expect(handleNewConversationCommand).toHaveBeenCalledTimes(1);
    expect(fixture.deps.conversationController.createNew).not.toHaveBeenCalled();
  });

  it('clears the current tab in place when the layout does not handle /clear', async () => {
    const handleNewConversationCommand = jest.fn().mockResolvedValue(false);
    const fixture = createFixture({ handleNewConversationCommand });
    fixture.input.value = '/clear';

    await fixture.controller.sendMessage();

    expect(handleNewConversationCommand).toHaveBeenCalledTimes(1);
    expect(fixture.deps.conversationController.createNew).toHaveBeenCalledTimes(1);
  });

  it('routes /clear to the local action even when the composer has a quoted reply', async () => {
    const handleNewConversationCommand = jest.fn().mockResolvedValue(true);
    const preflightExecution = jest.fn();
    const fixture = createFixture({
      getQuotedMessageTexts: () => ['Quoted reply'],
      handleNewConversationCommand,
      preflightExecution,
    });
    fixture.input.value = '/clear ';

    await fixture.controller.sendMessage();

    expect(handleNewConversationCommand).toHaveBeenCalledTimes(1);
    expect(preflightExecution).not.toHaveBeenCalled();
    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
  });

  it('submits first and continued turns through the coordinator', async () => {
    const fixture = createFixture();
    fixture.input.value = 'first';

    await fixture.controller.sendMessage();
    fixture.input.value = 'second';
    await fixture.controller.sendMessage();

    const first = fixture.coordinator.execute.mock.calls[0][0] as ChatTurnSubmission;
    const second = fixture.coordinator.execute.mock.calls[1][0] as ChatTurnSubmission;
    expect(first).toMatchObject({
      canonicalText: 'first',
      rawDisplayText: 'first',
      userTurnOrdinal: 1,
      toolPolicy: { kind: 'provider-default' },
    });
    expect(first.conversationHistory).toEqual([]);
    expect(second.userTurnOrdinal).toBe(2);
    expect(second.conversationHistory).toHaveLength(2);
    expect(fixture.deps.conversationController.save).toHaveBeenCalledTimes(2);
  });

  it('reports a completed compact turn that has no compaction confirmation', async () => {
    const fixture = createFixture();
    fixture.input.value = '/compact';

    await fixture.controller.sendMessage();

    expect(fixture.deps.streamController.appendText).toHaveBeenCalledWith(
      '\n\n**Error:** Compaction finished without a confirmation. Please try again.',
    );
  });

  it('does not report an error when compact emits its confirmation block', async () => {
    const fixture = createFixture();
    fixture.coordinator.execute.mockImplementationOnce(async (submission: ChatTurnSubmission) => {
      submission.messages?.assistant.contentBlocks?.push({ type: 'context_compacted' });
      return {
        accepted: true,
        planCompleted: false,
        status: 'completed',
      };
    });
    fixture.input.value = '/compact';

    await fixture.controller.sendMessage();

    expect(fixture.deps.streamController.appendText).not.toHaveBeenCalledWith(
      '\n\n**Error:** Compaction finished without a confirmation. Please try again.',
    );
  });

  it('does not report an error when compact has streamed assistant output', async () => {
    const fixture = createFixture();
    fixture.coordinator.execute.mockImplementationOnce(async () => {
      fixture.state.currentTextContent = 'Provider summary';
      return {
        accepted: true,
        planCompleted: false,
        status: 'completed',
      };
    });
    fixture.input.value = '/compact';

    await fixture.controller.sendMessage();

    expect(fixture.deps.streamController.appendText).not.toHaveBeenCalledWith(
      '\n\n**Error:** Compaction finished without a confirmation. Please try again.',
    );
  });

  it('notifies composer observers after clearing a sent message', async () => {
    const fixture = createFixture();
    fixture.input.value = '@notes/plan.md review this';

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('');
    expect(fixture.input.dispatchEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'input' }),
    );
  });

  it('does not add the Claudian default system instructions when no custom prompt is configured', async () => {
    const fixture = createFixture();
    fixture.input.value = 'first';

    await fixture.controller.sendMessage();

    const submission = fixture.coordinator.execute.mock.calls[0][0] as ChatTurnSubmission;
    expect(submission.configuration.systemInstructions).toEqual({ kind: 'none' });
  });

  it('uses the Claudian system instructions only when the user enables them', async () => {
    const fixture = createFixture();
    fixture.plugin.settings.useClaudianSystemPrompt = true;
    fixture.input.value = 'first';

    await fixture.controller.sendMessage();

    const submission = fixture.coordinator.execute.mock.calls[0][0] as ChatTurnSubmission;
    expect(submission.configuration.systemInstructions).toEqual({ kind: 'provider-default' });
  });

  it('passes a configured custom prompt as explicit system instructions', async () => {
    const fixture = createFixture();
    fixture.plugin.settings.systemPrompt = 'Use concise answers.';
    fixture.input.value = 'first';

    await fixture.controller.sendMessage();

    const submission = fixture.coordinator.execute.mock.calls[0][0] as ChatTurnSubmission;
    expect(submission.configuration.systemInstructions).toEqual({
      instructions: 'Use concise answers.',
      kind: 'explicit',
    });
  });

  it('blocks the first turn when provider preflight reports a blocking error', async () => {
    const onDiagnosticError = jest.fn();
    const preflightExecution = jest.fn().mockResolvedValue(new Error('Provider CLI not found.'));
    const fixture = createFixture({ preflightExecution, onDiagnosticError });
    fixture.input.value = 'first';

    await fixture.controller.sendMessage();

    expect(preflightExecution).toHaveBeenCalledTimes(1);
    expect(onDiagnosticError).toHaveBeenCalledWith(expect.any(Error));
    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
    expect(fixture.input.value).toBe('first');
  });

  it('numbers canonical submissions without counting interrupt markers', async () => {
    const fixture = createFixture({
      getFileContextManager: () => ({
        getCurrentNotePath: () => 'note.md',
        markCurrentNoteSent: jest.fn(),
        refreshFocusedNote: jest.fn(),
        shouldSendCurrentNote: () => true,
        startSession: jest.fn(),
        transformContextMentions: (text: string) => `canonical:${text}`,
      }),
    });
    const editorContext = {
      mode: 'selection' as const,
      notePath: 'note.md',
      selectedText: 'selected text',
      startLine: 4,
    };
    const browserContext = {
      selectedText: 'browser text',
      source: 'browser',
      url: 'https://example.com',
    };
    const canvasContext = {
      canvasPath: 'map.canvas',
      nodeIds: ['node-1'],
    };
    const image: ImageAttachment = {
      data: 'aGVsbG8=',
      id: 'image-b',
      mediaType: 'image/png',
      name: 'b.png',
      size: 5,
      source: 'paste',
    };
    const priorMessages = [
      { id: 'user-a', role: 'user' as const, content: 'A', timestamp: 1 },
      { id: 'assistant-a', role: 'assistant' as const, content: 'reply', timestamp: 2 },
      {
        id: 'interrupt-a',
        role: 'user' as const,
        content: 'interrupted',
        isInterrupt: true,
        timestamp: 3,
      },
    ];
    priorMessages.forEach(message => fixture.state.addMessage(message));

    await fixture.controller.sendMessage({
      browserContextOverride: browserContext,
      canvasContextOverride: canvasContext,
      content: 'B',
      editorContextOverride: editorContext,
      images: [image],
    });

    const submission = fixture.coordinator.execute.mock.calls[0][0] as ChatTurnSubmission;
    expect(submission).toMatchObject({
      canonicalText: 'canonical:B',
      context: {
        browserSelection: browserContext,
        canvasSelection: canvasContext,
        currentNote: { path: 'note.md' },
        editorSelection: editorContext,
      },
      rawDisplayText: 'B',
      userTurnOrdinal: 2,
    });
    expect(submission.conversationHistory?.map(message => message.id)).toEqual([
      'user-a',
      'assistant-a',
      'interrupt-a',
    ]);
    expect(submission.images).toEqual([image]);
    expect(submission.images[0]).toBe(image);
    expect(fixture.deps.renderer.addMessage).toHaveBeenCalledWith(expect.objectContaining({
      role: 'user',
      executionInput: expect.objectContaining({ context: expect.objectContaining({
        currentNote: { path: 'note.md' }, editorSelection: editorContext, browserSelection: browserContext,
      }) }),
    }));
  });

  it('keeps context feature-owned in the normalized submission', async () => {
    const fixture = createFixture({
      getExternalContextSelector: () => ({
        addExternalContext: jest.fn(),
        getExternalContexts: () => ['/external/project'],
      }),
      getFileContextManager: () => ({
        getCurrentNotePath: () => 'note.md',
        markCurrentNoteSent: jest.fn(),
        refreshFocusedNote: jest.fn(),
        shouldSendCurrentNote: () => true,
        startSession: jest.fn(),
        transformContextMentions: (text: string) => text,
      }),
    });

    await fixture.controller.sendMessage({
      content: 'use context',
      editorContextOverride: {
        mode: 'selection',
        notePath: 'note.md',
        selectedText: 'selection',
        startLine: 1,
      },
    });

    expect(fixture.coordinator.execute).toHaveBeenCalledWith(expect.objectContaining({
      canonicalText: 'use context',
      configuration: expect.objectContaining({
        externalWorkspaceRoots: ['/external/project'],
        model: 'claude-model',
      }),
      context: expect.objectContaining({
        currentNote: { path: 'note.md' },
        externalContextPaths: ['/external/project'],
      }),
    }));
  });

  it('projects toolbar plan selection into provider mode only when plan mode is supported', async () => {
    jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({
      providerId: 'grok',
      supportsPlanMode: true,
    } as any);
    jest.mocked(ProviderSettingsCoordinator.getProviderSettingsSnapshot).mockReturnValue({
      effortLevel: 'high',
      model: 'grok/model',
      permissionMode: 'plan',
    });
    const grokFixture = createFixture({
      getAuxiliaryModel: () => 'grok/model',
      getTabProviderId: () => 'grok',
    });

    await grokFixture.controller.sendMessage({ content: 'make a plan' });

    expect(grokFixture.coordinator.execute).toHaveBeenCalledWith(expect.objectContaining({
      configuration: expect.objectContaining({
        mode: 'plan',
        permissionMode: 'plan',
      }),
    }));

    jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({
      providerId: 'pi',
      supportsPlanMode: false,
    } as any);
    const piFixture = createFixture({
      getAuxiliaryModel: () => 'pi/model',
      getTabProviderId: () => 'pi',
    });

    await piFixture.controller.sendMessage({ content: 'do not project a synthetic mode' });

    const piSubmission = piFixture.coordinator.execute.mock.calls[0][0] as ChatTurnSubmission;
    expect(piSubmission.configuration.permissionMode).toBe('plan');
    expect(piSubmission.configuration.mode).toBeUndefined();
  });

  it('preserves selected skill identity when a failed turn is restored ahead of a newer draft', async () => {
    const composer = new RuntimeComposer();
    const picked = { providerId: 'codex' as const, id: 'notes', token: '$notes', from: 1, to: 7 };
    composer.snapshot = { text: ' $notes $notes ', pickedSkills: [picked] };
    const fixture = createFixture({ composer });
    const pending = deferred<never>();
    fixture.coordinator.execute.mockReturnValueOnce(pending.promise);
    const sending = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    composer.value = 'newer draft';
    pending.reject(new ChatExecutionPreHandoffError(new Error('ledger unavailable')));
    await sending;
    expect(composer.snapshot).toEqual({
      text: '$notes $notes\n\nnewer draft',
      pickedSkills: [{ ...picked, from: 0, to: 6 }],
    });
  });

  it('restores composer input and rolls back the local turn on definite pre-handoff failure', async () => {
    const image: ImageAttachment = {
      id: 'image-1',
      name: 'image.png',
      mediaType: 'image/png',
      data: 'aGVsbG8=',
      size: 5,
      source: 'paste',
    };
    let attachedImages: ImageAttachment[] = [image];
    const imageContextManager = {
      clearImages: jest.fn(() => {
        attachedImages = [];
      }),
      getAttachedImages: jest.fn(() => attachedImages),
      hasImages: jest.fn(() => attachedImages.length > 0),
      setImages: jest.fn((images: ImageAttachment[]) => {
        attachedImages = images;
      }),
    };
    const fixture = createFixture({
      getImageContextManager: () => imageContextManager,
    });
    fixture.input.value = 'retry this';
    fixture.coordinator.execute.mockRejectedValueOnce(
      new ChatExecutionPreHandoffError(new Error('ledger unavailable')),
    );

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('retry this');
    expect(imageContextManager.setImages).toHaveBeenCalledWith([image]);
    expect(fixture.state.messages).toEqual([]);
    expect(fixture.deps.renderer.removeMessage).toHaveBeenCalledTimes(2);
    expect(fixture.deps.conversationController.save).not.toHaveBeenCalled();
    expect(fixture.deps.streamController.appendText).not.toHaveBeenCalled();
  });

  it.each(['Revised', 'my new draft'])('leaves the staged edit composer intact on failed delivery (%s)', async draft => {
    const fixture = createFixture();
    fixture.input.value = 'Revised';
    const submission = deferred<never>();
    fixture.coordinator.execute.mockReturnValueOnce(submission.promise);
    const onDelivery = jest.fn();
    const sending = fixture.controller.sendMessage({
      content: 'Revised', literalContent: true, turnRequestOverride: { text: 'Revised' }, onDelivery,
    });
    await waitForCall(fixture.coordinator.execute);
    fixture.input.value = draft;
    submission.reject(new ChatExecutionPreHandoffError(new Error('Not sent')));
    await sending;

    expect(onDelivery).toHaveBeenCalledWith(false);
    expect(fixture.input.value).toBe(draft);
    expect(fixture.state.messages).toEqual([]);
  });

  it.each([
    ['    keepIndented()\n', 'Retry request\n\n    keepIndented()\n'],
    ['\n\nDraft with trailing spaces  \n', 'Retry request\n\n\n\nDraft with trailing spaces  \n'],
    [' \n\t', 'Retry request'],
  ])('preserves the current draft %j when an unsent request is restored', async (draft, expected) => {
    const fixture = createFixture();
    const submission = deferred<never>();
    fixture.coordinator.execute.mockReturnValueOnce(submission.promise);
    fixture.input.value = 'Retry request';

    const sending = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    fixture.input.value = draft;
    submission.reject(new ChatExecutionPreHandoffError(new Error('Request was not accepted')));
    await sending;

    expect(fixture.input.value).toBe(expected);
    expect(fixture.state.messages).toEqual([]);
  });

  it('restores the unsent turn after an asynchronous unaccepted configuration rejection', async () => {
    const fixture = createFixture();
    const rejection: ProviderExecutionEvent = {
      type: 'execution_error',
      category: 'configuration',
      message: 'No enabled model is available.',
      recoverable: false,
      scope: {
        kind: 'requested',
        sessionInstanceId: 'session-1',
        executionId: 'execution-1',
        turnId: 'turn-1',
        sequence: 2,
      },
    };
    fixture.input.value = 'retry after configuration';
    fixture.coordinator.execute.mockRejectedValueOnce(
      new ChatExecutionPreHandoffError(rejection),
    );

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('retry after configuration');
    expect(fixture.state.messages).toEqual([]);
    expect(fixture.deps.renderer.removeMessage).toHaveBeenCalledTimes(2);
    expect(fixture.deps.conversationController.save).not.toHaveBeenCalled();
    expect(fixture.deps.streamController.appendText).not.toHaveBeenCalled();
  });

  it('does not restore input after an ambiguous post-handoff rejection', async () => {
    const fixture = createFixture();
    fixture.input.value = 'possibly sent';
    fixture.coordinator.execute.mockRejectedValueOnce(new Error('stream failed'));

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('');
    expect(fixture.state.messages).toHaveLength(2);
    expect(fixture.deps.conversationController.save).toHaveBeenCalledTimes(1);
    expect(fixture.deps.streamController.appendText).toHaveBeenCalledWith(
      '\n\n**Error:** stream failed',
    );
  });

  it('routes normalized requested output to StreamController', async () => {
    const fixture = createFixture();
    fixture.coordinator.execute.mockImplementationOnce(async () => {
      await fixture.controller.handleExecutionEvent({
        type: 'text_delta',
        text: 'world',
      } as ProviderExecutionEvent);
      return { accepted: true, planCompleted: false, status: 'completed' };
    });

    await fixture.controller.sendMessage({ content: 'hello' });

    expect(fixture.deps.streamController.handleStreamChunk).toHaveBeenCalledWith(
      { content: 'world', type: 'text' },
      expect.objectContaining({ role: 'assistant' }),
    );
  });

  it('persists provider throughput before finalizing the completed assistant message', async () => {
    const fixture = createFixture();
    const finalizeCompletedWork = jest.fn();
    (fixture.deps.renderer as any).finalizeCompletedWork = finalizeCompletedWork;
    fixture.coordinator.execute.mockImplementationOnce(async () => {
      await fixture.controller.handleExecutionEvent({
        scope: {
          executionId: 'execution-1',
          kind: 'requested',
          sequence: 1,
          sessionInstanceId: 'session-1',
          turnId: 'turn-1',
        },
        turnStats: { outputTokens: 125, durationMs: 2_500 },
        type: 'turn_completed',
        reason: 'completed',
      });
      return { accepted: true, planCompleted: false, status: 'completed' };
    });

    await fixture.controller.sendMessage({ content: 'hello' });

    expect(fixture.state.messages.at(-1)?.turnStats).toEqual({
      outputTokens: 125,
      durationMs: 2_500,
    });
    expect(finalizeCompletedWork).toHaveBeenCalledWith(
      expect.objectContaining({ turnStats: { outputTokens: 125, durationMs: 2_500 } }),
      true,
    );
    expect(fixture.deps.renderer.setTranscriptExecutionScope).toHaveBeenCalledWith(
      expect.any(String),
      { executionId: 'execution-1', turnId: 'turn-1' },
    );
  });

  it('keeps earlier assistant runs expanded until their transcript turn completes', async () => {
    const fixture = createFixture();
    const finalizeCompletedWork = jest.fn();
    (fixture.deps.renderer as any).finalizeCompletedWork = finalizeCompletedWork;
    fixture.coordinator.execute.mockImplementationOnce(async () => {
      await fixture.controller.handleExecutionEvent({ type: 'assistant_message_started' } as ProviderExecutionEvent);
      await fixture.controller.handleExecutionEvent({ type: 'text_delta', text: 'First run.' } as ProviderExecutionEvent);
      await fixture.controller.handleExecutionEvent({ type: 'assistant_message_started' } as ProviderExecutionEvent);
      await fixture.controller.handleExecutionEvent({ type: 'text_delta', text: 'Final run.' } as ProviderExecutionEvent);
      return { accepted: true, planCompleted: false, status: 'completed' };
    });

    await fixture.controller.sendMessage({ content: 'hello' });

    const assistants = fixture.state.messages.filter((message) => message.role === 'assistant');
    expect(assistants).toHaveLength(2);
    expect(finalizeCompletedWork.mock.calls).toEqual([
      [assistants[0], false, false],
      [assistants[0], false],
      [assistants[1], true],
    ]);
  });

  it('flushes buffered tools before finalizing a requested turn', async () => {
    const fixture = createFixture();
    fixture.coordinator.execute.mockImplementationOnce(async () => {
      await fixture.controller.handleExecutionEvent({
        scope: {
          executionId: 'execution-1',
          kind: 'requested',
          sequence: 1,
          sessionInstanceId: 'session-1',
          turnId: 'turn-1',
        },
        toolCallId: 'plan-1',
        toolScope: { kind: 'main' },
        name: 'EnterPlanMode',
        input: {},
        type: 'tool_started',
      } as ProviderExecutionEvent);
      return { accepted: true, planCompleted: false, status: 'completed' };
    });

    await fixture.controller.sendMessage({ content: 'make a plan' });

    expect(fixture.deps.streamController.flushPendingTools).toHaveBeenCalledTimes(1);
  });

  it('routes usage updates after the assistant stream has finished', async () => {
    const fixture = createFixture();
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      planCompleted: false,
      status: 'completed',
    });

    await fixture.controller.sendMessage({ content: 'hello' });
    await fixture.controller.handleExecutionEvent({
      scope: {
        executionId: 'execution-1',
        kind: 'requested',
        sequence: 1,
        sessionInstanceId: 'session-1',
        turnId: 'turn-1',
      },
      type: 'usage_updated',
      usage: {
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        contextTokens: 50_000,
        contextWindow: 200_000,
        inputTokens: 50_000,
        model: 'claude-model',
        percentage: 25,
      },
    });

    expect(fixture.deps.streamController.updateUsage).toHaveBeenCalledWith(
      expect.objectContaining({ contextTokens: 50_000 }),
    );
  });

  it('cancels active execution through the coordinator', () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;

    fixture.controller.cancelStreaming();

    expect(fixture.coordinator.cancel).toHaveBeenCalledTimes(1);
    expect(fixture.state.cancelRequested).toBe(true);
  });

  it.each(['claude', 'codex', 'grok', 'opencode'] as const)('%s restores an unanswered stopped prompt ahead of the draft and keeps queued input paused', async providerId => {
    if (providerId === 'codex') jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(CODEX_PROVIDER_CAPABILITIES);
    if (providerId === 'grok') {
      jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(getGrokConversationCapabilities({ nativeBuild: 'unified' }));
    }
    if (providerId === 'opencode') {
      jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue(getOpencodeConversationCapabilities({ nativeVersion: 2 }));
    }
    const fixture = createFixture({ getTabProviderId: () => providerId });
    const execution = deferred<{ accepted: boolean; planCompleted: boolean; status: 'cancelled' }>();
    const withdrawal = deferred<void>();
    fixture.coordinator.execute.mockReturnValueOnce(execution.promise);
    jest.mocked(fixture.deps.conversationController.withdrawStoppedPrompt).mockImplementation(async (message, restore) => {
      fixture.state.isRewinding = true;
      await withdrawal.promise;
      fixture.state.truncateAt(message.id);
      restore();
      fixture.state.isRewinding = false;
      return true;
    });

    fixture.input.value = 'withdraw me';
    const sending = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    fixture.state.messages[0].userMessageId = 'native-prompt';
    await fixture.controller.sendMessage({ content: 'existing follow-up' });
    fixture.controller.cancelStreaming({ withdrawUnansweredPrompt: true });
    execution.resolve({ accepted: true, planCompleted: false, status: 'cancelled' });
    try {
      await waitForCall(fixture.deps.conversationController.withdrawStoppedPrompt as jest.Mock);
      await fixture.controller.sendMessage({ content: 'sent while stopping' });
      fixture.input.value = 'new draft';
    } finally {
      withdrawal.resolve();
      await sending;
    }

    expect(fixture.input.value).toBe('withdraw me\n\nnew draft');
    expect(fixture.state.messages).toEqual([]);
    expect(fixture.state.followUps.items.map(item => item.message.content)).toEqual([
      'sent while stopping', 'existing follow-up',
    ]);
    expect(fixture.state.followUps.paused).toBe(true);
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
    expect(fixture.deps.conversationController.save).not.toHaveBeenCalled();
  });

  it.each(['output', 'native-decline', 'internal-stop', 'missing-id', 'compaction', 'unsupported-provider'] as const)(
    'keeps the stopped turn for %s',
    async reason => {
      const fixture = createFixture();
      const execution = deferred<{ accepted: boolean; planCompleted: boolean; status: 'cancelled' }>();
      fixture.coordinator.execute.mockReturnValueOnce(execution.promise);
      if (reason === 'unsupported-provider') {
        jest.mocked(ProviderRegistry.getCapabilities).mockReturnValue({
          ...ProviderRegistry.getCapabilities('claude'),
          providerId: 'codex',
          supportsUnansweredPromptWithdrawal: false,
        });
      }
      fixture.input.value = reason === 'compaction' ? '/compact' : 'keep me';
      const sending = fixture.controller.sendMessage();
      await waitForCall(fixture.coordinator.execute);
      if (reason !== 'missing-id') fixture.state.messages[0].userMessageId = 'native-prompt';
      if (reason === 'output') {
        await fixture.controller.handleExecutionEvent({
          type: 'thinking_delta',
          text: 'Already thinking',
          scope: {
            kind: 'requested', executionId: 'run', sessionInstanceId: 'session', turnId: 'turn', sequence: 1,
          },
        });
      }
      fixture.controller.cancelStreaming({ withdrawUnansweredPrompt: reason !== 'internal-stop' });
      execution.resolve({ accepted: true, planCompleted: false, status: 'cancelled' });
      await sending;

      expect(fixture.input.value).toBe('');
      expect(fixture.state.messages).toHaveLength(2);
      expect(fixture.state.messages[1].isInterrupt).toBe(true);
      expect(fixture.deps.conversationController.save).toHaveBeenCalledTimes(1);
      expect(fixture.deps.conversationController.withdrawStoppedPrompt).toHaveBeenCalledTimes(reason === 'native-decline' ? 1 : 0);
    },
  );

  it('prevents provider execution when Stop arrives during initialization', async () => {
    const initialization = deferred<boolean>();
    const ensureExecutionInitialized = jest.fn(() => initialization.promise);
    const fixture = createFixture({ ensureExecutionInitialized });
    const sending = fixture.controller.sendMessage({ content: 'keep this unsent' });
    await waitForCall(ensureExecutionInitialized);

    const draining = fixture.controller.cancelStreamingAndWait();
    initialization.resolve(true);
    await Promise.all([sending, draining]);

    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
    expect(fixture.state.messages).toEqual([]);
    expect(fixture.input.value).toBe('keep this unsent');
    expect(fixture.state.isStreaming).toBe(false);
  });

  it('settles unanswered tool rows when their turn is cancelled', async () => {
    const fixture = createFixture();
    const earlierTool = { id: 'old', name: 'Bash', input: {}, status: 'running' as const };
    fixture.state.addMessage({ id: 'earlier', role: 'assistant', content: '', timestamp: 1, toolCalls: [earlierTool] });
    const result = deferred<{ accepted: boolean; planCompleted: boolean; status: 'cancelled' }>();
    fixture.coordinator.execute.mockReturnValueOnce(result.promise);
    const sending = fixture.controller.sendMessage({ content: 'cancel pending tools' });
    await waitForCall(fixture.coordinator.execute);
    const assistant = fixture.state.messages.find(message => message.role === 'assistant' && message.id !== 'earlier')!;
    assistant.toolCalls!.push(
      { id: 'question', name: 'AskUserQuestion', input: {}, status: 'running', startedAt: 1 },
      { id: 'sleep', name: 'sleep', input: {}, status: 'running', startedAt: 1, result: 'partial output' },
      { id: 'done', name: 'Bash', input: {}, status: 'completed', result: 'ok' },
      { id: 'background', name: 'Bash', input: { run_in_background: true }, status: 'running' },
      { id: 'yielded', name: 'Bash', input: {}, status: 'running', continuesInBackground: true },
    );
    fixture.controller.cancelStreaming();
    result.resolve({ accepted: true, planCompleted: false, status: 'cancelled' });
    await sending;
    expect(assistant.isInterrupt).toBe(true);
    expect(assistant.toolCalls!.map(tool => tool.status)).toEqual(['cancelled', 'cancelled', 'completed', 'running', 'running']);
    expect(assistant.toolCalls![1].result).toBe('partial output');
    expect(earlierTool.status).toBe('running');
  });

  it('settles a cancelled turn before rendering the next turn', async () => {
    const fixture = createFixture();
    const cancelledResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'cancelled';
    }>();
    fixture.coordinator.execute.mockReturnValueOnce(cancelledResult.promise);

    const firstTurn = fixture.controller.sendMessage({ content: 'cancel me' });
    await waitForCall(fixture.coordinator.execute);
    fixture.controller.cancelStreaming();
    cancelledResult.resolve({ accepted: true, planCompleted: false, status: 'cancelled' });
    await firstTurn;

    expect(fixture.state.isStreaming).toBe(false);
    expect(fixture.state.cancelRequested).toBe(false);
    expect(fixture.deps.streamController.clearToolActivities).toHaveBeenCalledTimes(1);

    const secondResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    fixture.coordinator.execute.mockReturnValueOnce(secondResult.promise);
    const secondTurn = fixture.controller.sendMessage({ content: 'render next turn' });
    await waitForCall(fixture.coordinator.execute);
    await fixture.controller.handleExecutionEvent({
      text: 'next response',
      scope: {
        executionId: 'execution-2',
        kind: 'requested',
        sequence: 1,
        sessionInstanceId: 'session-2',
        turnId: 'turn-2',
      },
      type: 'text_delta',
    });
    secondResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await secondTurn;

    expect(fixture.deps.streamController.handleStreamChunk).toHaveBeenCalledWith(
      { content: 'next response', type: 'text' },
      expect.objectContaining({ role: 'assistant' }),
    );
    expect(fixture.state.isStreaming).toBe(false);
  });

  it('queues while streaming and steers through the coordinator', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'follow up';

    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();

    expect(fixture.coordinator.steer).toHaveBeenCalledWith(expect.objectContaining({
      canonicalText: 'follow up',
      rawDisplayText: 'follow up',
    }));
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
  });

  it('steers the queued follow-up from an empty steer chord', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'queued follow-up';
    await fixture.controller.sendMessage();
    fixture.input.value = '';

    await fixture.controller.sendMessage({ deliveryMode: 'steer' });

    expect(fixture.coordinator.steer).toHaveBeenCalledWith(expect.objectContaining({
      canonicalText: 'queued follow-up',
    }));
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
  });

  it('restores a queued message only after definite steer rejection', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'definitely unsent';
    fixture.coordinator.steer.mockResolvedValueOnce(false);

    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();

    expect((fixture.state.followUps.next?.message ?? null)).toMatchObject({
      content: 'definitely unsent',
    });
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    expect((fixture.controller as any).pendingProviderUserMessages).toEqual([]);
  });

  it('restores a queued message after typed definite pre-handoff steer failure', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'staging failed';
    fixture.coordinator.steer.mockRejectedValueOnce(
      new ChatExecutionPreHandoffError(new Error('ledger unavailable')),
    );

    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();

    expect((fixture.state.followUps.next?.message ?? null)).toMatchObject({ content: 'staging failed' });
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    expect((fixture.controller as any).pendingProviderUserMessages).toEqual([]);
    expect(Notice).toHaveBeenCalledWith(
      'Message was not sent; it remains in the queue.',
    );
  });

  it('does not requeue an ambiguously delivered steer and retains provider correlation', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'possibly delivered';
    fixture.coordinator.steer.mockRejectedValueOnce(new Error('transport closed'));

    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    await fixture.controller.steerQueuedMessage();

    expect(fixture.coordinator.steer).toHaveBeenCalledTimes(1);
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect(fixture.input.value).toBe('');
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        correlationState: 'pending',
        expectedProviderMessage: expect.objectContaining({ displayContent: 'possibly delivered' }),
        providerDisposition: 'ambiguous-awaiting-reconciliation',
        retryState: 'blocked',
        uiState: 'cleared',
      });
    expect(Notice).toHaveBeenCalledWith(
      'Delivery could not be confirmed. The message will not be resent automatically.',
    );
  });

  it('does not make a definitely accepted steer retryable while provider correlation is pending', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'accepted before binding changed';
    fixture.coordinator.steer.mockResolvedValueOnce(true);

    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();

    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect(fixture.input.value).toBe('');
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        correlationState: 'pending',
        expectedProviderMessage: expect.objectContaining({
          displayContent: 'accepted before binding changed',
        }),
        providerDisposition: 'accepted-awaiting-correlation',
      });
  });

  it('does not restore an awaiting steer when cancellation races definite acceptance', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'accepted while cancelling';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.controller.cancelStreaming();

    expect(fixture.input.value).toBe('');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();

    nativeResult.resolve(true);
    await steer;

    expect(fixture.input.value).toBe('');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        correlationState: 'pending',
        providerDisposition: 'accepted-awaiting-correlation',
        retryState: 'blocked',
        uiState: 'cleared',
      });
  });

  it('restores an awaiting steer exactly once when cancellation races definite rejection', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'rejected while cancelling';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.controller.cancelStreaming();
    nativeResult.resolve(false);
    await steer;
    fixture.controller.cancelStreaming();

    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.filter(item => item.message.content === 'rejected while cancelling')).toHaveLength(1);
    expect(fixture.state.followUps.paused).toBe(true);
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
  });

  it('does not restore an awaiting steer when cancellation races ambiguous rejection', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'unknown while cancelling';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.controller.cancelStreaming();
    nativeResult.reject(new Error('transport closed'));
    await steer;

    expect(fixture.input.value).toBe('');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        correlationState: 'pending',
        providerDisposition: 'ambiguous-awaiting-reconciliation',
        retryState: 'blocked',
        uiState: 'cleared',
      });
  });

  it('keeps stale definite acceptance non-retryable in its originating conversation', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'accepted before switch';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.state.currentConversationId = 'conversation-2';
    nativeResult.resolve(true);
    await steer;

    expect(fixture.input.value).toBe('');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        providerDisposition: 'accepted-awaiting-correlation',
        retryState: 'blocked',
        uiState: 'cleared',
      });
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-2'))
      .toBe(false);
  });

  it('parks stale definite rejection with conversation A until A is active again', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'conversation A retry';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.state.currentConversationId = 'conversation-2';
    fixture.state.isStreaming = false;
    fixture.input.value = 'conversation B draft';
    nativeResult.resolve(false);
    await steer;

    expect(fixture.input.value).toBe('conversation B draft');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        providerDisposition: 'definitely-unsent',
        retryState: 'parked',
      });

    fixture.state.currentConversationId = 'conversation-1';
    fixture.input.value = '';
    fixture.controller.onConversationActivated();
    fixture.controller.onConversationActivated();

    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.some(item => item.message.content === 'conversation A retry')).toBe(true);
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
  });

  it('parks a definite rejection that settles inside the conversation switch window', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'conversation A retry';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.state.isSwitchingConversation = true;
    nativeResult.resolve(false);
    await steer;

    expect(fixture.input.value).toBe('');
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({ retryState: 'parked' });

    fixture.state.isSwitchingConversation = false;
    fixture.state.isStreaming = false;
    fixture.controller.onConversationActivated();
    fixture.controller.onConversationActivated();
    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.some(item => item.message.content === 'conversation A retry')).toBe(true);
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
  });

  it('keeps B queue independent while typed pre-handoff retry for A is parked', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'conversation A typed retry';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.state.currentConversationId = 'conversation-2';
    fixture.input.value = 'conversation B queued';
    await fixture.controller.sendMessage();
    nativeResult.reject(new ChatExecutionPreHandoffError(new Error('A cleanup failed')));
    await steer;

    expect((fixture.state.followUps.next?.message ?? null)).toMatchObject({ content: 'conversation B queued' });
    expect(fixture.input.value).toBe('');
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({ retryState: 'parked' });

    fixture.controller.cancelStreaming();
    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.some(item => item.message.content === 'conversation B queued')).toBe(true);
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({ retryState: 'parked' });

    fixture.state.currentConversationId = 'conversation-1';
    fixture.state.isStreaming = false;
    fixture.input.value = '';
    fixture.controller.onConversationActivated();
    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.some(item => item.message.content === 'conversation A typed retry')).toBe(true);
  });

  it('does not let stale accepted A mark conversation B file context as sent', async () => {
    const fileContextManager = {
      getCurrentNotePath: jest.fn().mockReturnValue(null),
      markCurrentNoteSent: jest.fn(),
      refreshFocusedNote: jest.fn(),
      shouldSendCurrentNote: jest.fn().mockReturnValue(false),
      startSession: jest.fn(),
      transformContextMentions: jest.fn((text: string) => text),
    };
    const fixture = createFixture({
      getFileContextManager: () => fileContextManager,
    });
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'accepted A';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.state.currentConversationId = 'conversation-2';
    nativeResult.resolve(true);
    await steer;

    expect(fileContextManager.markCurrentNoteSent).not.toHaveBeenCalled();
    expect(fixture.input.value).toBe('');
  });

  it.each([
    ['accepted', true],
    ['ambiguous', new Error('steer response lost')],
  ])('does not schedule a retry when the main turn completes before a %s steer result', async (
    _label,
    steerOutcome,
  ) => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    const nativeResult = deferred<boolean>();
    const timeoutSpy = jest.spyOn(window, 'setTimeout').mockImplementation(
      () => 0 as unknown as ReturnType<typeof window.setTimeout>,
    );
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    fixture.input.value = `${_label} steer`;
    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);

    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;
    if (steerOutcome instanceof Error) {
      nativeResult.reject(steerOutcome);
    } else {
      nativeResult.resolve(steerOutcome);
    }
    await steer;

    expect(fixture.input.value).toBe('');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    timeoutSpy.mockRestore();
  });

  it('restores exactly once when turn completion races definite steer rejection', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    const nativeResult = deferred<boolean>();
    const timeoutSpy = jest.spyOn(window, 'setTimeout').mockImplementation(
      () => 0 as unknown as ReturnType<typeof window.setTimeout>,
    );
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    fixture.input.value = 'definitely rejected steer';
    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;
    nativeResult.resolve(false);
    await steer;

    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.filter(item => item.message.content === 'definitely rejected steer')).toHaveLength(1);
    expect(fixture.state.followUps.paused).toBe(true);
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    timeoutSpy.mockRestore();
  });

  it('blocks queued steer B while ambiguous steer A still owns provider correlation', async () => {
    const fixture = createFixture();
    fixture.state.isStreaming = true;
    fixture.input.value = 'ambiguous A';
    fixture.coordinator.steer.mockRejectedValueOnce(new Error('A response lost'));

    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    fixture.input.value = 'queued B';
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();

    expect(fixture.coordinator.steer).toHaveBeenCalledTimes(1);
    expect((fixture.state.followUps.next?.message ?? null)).toMatchObject({ content: 'queued B' });
    expect((fixture.controller as any).pendingSteersByConversation.get('conversation-1'))
      .toMatchObject({
        expectedProviderMessage: expect.objectContaining({ displayContent: 'ambiguous A' }),
        providerDisposition: 'ambiguous-awaiting-reconciliation',
      });
  });

  it('releases an ambiguous steer lane to durable history at the fenced turn boundary', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockRejectedValueOnce(new Error('A response lost'));
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    fixture.input.value = 'ambiguous A';
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();

    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(true);

    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;

    expect(fixture.input.value).toBe('');
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);

    fixture.state.isStreaming = true;
    fixture.input.value = 'later steer B';
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    expect(fixture.coordinator.steer).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'keeps early live acceptance authoritative across delayed %s and cancellation',
    async (nativeAccepted) => {
      const fixture = createFixture();
      const mainResult = deferred<{
        accepted: boolean;
        planCompleted: boolean;
        status: 'completed';
      }>();
      const nativeResult = deferred<boolean>();
      fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
      fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
      fixture.input.value = 'main turn';
      const mainTurn = fixture.controller.sendMessage();
      await waitForCall(fixture.coordinator.execute);
      await fixture.controller.handleExecutionEvent(requestedUserMessageStarted('main turn', 1));
      fixture.input.value = 'early accepted steer';

      await fixture.controller.sendMessage();
      const steer = fixture.controller.steerQueuedMessage();
      await waitForCall(fixture.coordinator.steer);
      const submission = fixture.coordinator.steer.mock.calls[0][0] as ChatTurnSubmission;
      await fixture.controller.handleExecutionEvent(requestedUserMessageStarted(
        'provider-formatted steer',
        2,
        'native-steer-user',
      ));
      fixture.controller.cancelStreaming();
      nativeResult.resolve(nativeAccepted);
      mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
      await steer;
      await mainTurn;

      expect(fixture.coordinator.acceptSteerFromProviderEvent).toHaveBeenCalledWith(
        submission.inputRecordId,
        'native-steer-user',
      );
      expect(fixture.state.messages.filter(message => (
        message.role === 'user' && message.displayContent === 'early accepted steer'
      ))).toHaveLength(1);
      expect(fixture.state.messages.find(message => (
        message.role === 'user' && message.displayContent === 'early accepted steer'
      ))).toMatchObject({ userMessageId: 'native-steer-user' });
      expect(fixture.input.value).toBe('');
      expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
      expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
        .toBe(false);
      expect(fixture.coordinator.releaseSteerCorrelation).toHaveBeenCalledWith(
        submission.inputRecordId,
      );
    },
  );

  it('enriches ack-before-live persistence and canonical message identity', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockResolvedValueOnce(true);
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted('main turn', 1));
    fixture.input.value = 'acknowledged before live event';
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    const submission = fixture.coordinator.steer.mock.calls[0][0] as ChatTurnSubmission;

    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted(
      'provider-formatted steer',
      2,
      'native-after-ack',
    ));

    expect(fixture.coordinator.acceptSteerFromProviderEvent).toHaveBeenCalledWith(
      submission.inputRecordId,
      'native-after-ack',
    );
    expect(fixture.state.messages.find(message => (
      message.role === 'user' && message.displayContent === 'acknowledged before live event'
    ))).toMatchObject({
      content: 'acknowledged before live event',
      userMessageId: 'native-after-ack',
    });
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);

    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;
  });

  it('releases ack-before-live correlation to history when no live event arrives', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockResolvedValueOnce(true);
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    fixture.input.value = 'accepted without live event';
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    const submission = fixture.coordinator.steer.mock.calls[0][0] as ChatTurnSubmission;

    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;

    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    expect(fixture.coordinator.releaseSteerCorrelation).toHaveBeenCalledWith(
      submission.inputRecordId,
    );
  });

  it.each([
    ['raw acknowledgement loss', new Error('acknowledgement lost')],
    [
      'typed pre-handoff failure',
      new ChatExecutionPreHandoffError(new Error('late cleanup failed')),
    ],
  ])('does not let %s downgrade early acceptance after a stale binding', async (
    _label,
    nativeError,
  ) => {
    let activeCoordinator: ReturnType<typeof createFixture>['coordinator'];
    const fixture = createFixture({
      getExecutionCoordinator: () => activeCoordinator,
    });
    activeCoordinator = fixture.coordinator;
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.input.value = 'main turn';
    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted('main turn', 1));
    fixture.input.value = 'accepted before switch';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    const replacementCoordinator = {
      ...fixture.coordinator,
      acceptSteerFromProviderEvent: jest.fn().mockResolvedValue(true),
      releaseSteerCorrelation: jest.fn(),
    };
    activeCoordinator = replacementCoordinator;
    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted(
      'provider-formatted steer',
      2,
    ));
    fixture.state.currentConversationId = 'conversation-2';
    fixture.input.value = 'conversation B draft';
    nativeResult.reject(nativeError);
    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await steer;
    await mainTurn;

    expect(fixture.input.value).toBe('conversation B draft');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    expect(fixture.coordinator.acceptSteerFromProviderEvent).toHaveBeenCalledTimes(1);
    expect(replacementCoordinator.acceptSteerFromProviderEvent).not.toHaveBeenCalled();
    expect(Notice).not.toHaveBeenCalledWith(
      'Message was not sent; it remains in the queue.',
    );
  });

  it('admits a later steer after terminal cleanup when an early-accepted result never settles', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer
      .mockReturnValueOnce(nativeResult.promise)
      .mockResolvedValueOnce(true);
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted('main turn', 1));
    fixture.input.value = 'never-settling accepted steer';
    await fixture.controller.sendMessage();
    void fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted(
      'provider-formatted steer',
      2,
    ));

    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);

    fixture.state.isStreaming = true;
    fixture.input.value = 'later steer';
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    expect(fixture.coordinator.steer).toHaveBeenCalledTimes(2);
  });

  it('renders accepted live input once and remains non-retryable when acceptance persistence fails', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.coordinator.acceptSteerFromProviderEvent.mockRejectedValueOnce(
      new Error('accept save failed'),
    );
    fixture.input.value = 'main turn';
    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    await fixture.controller.handleExecutionEvent(requestedUserMessageStarted('main turn', 1));
    fixture.input.value = 'accepted despite save failure';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    await expect(fixture.controller.handleExecutionEvent(requestedUserMessageStarted(
      'provider-formatted steer',
      2,
      'native-steer-user',
    ))).rejects.toThrow('accept save failed');
    nativeResult.resolve(false);
    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await steer;
    await mainTurn;

    expect(fixture.state.messages.filter(message => (
      message.role === 'user' && message.displayContent === 'accepted despite save failure'
    ))).toHaveLength(1);
    expect(fixture.input.value).toBe('');
    expect((fixture.state.followUps.next?.message ?? null)).toBeNull();
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
  });

  it('uses a matching live steer boundary before releasing its provider correlation', async () => {
    const fixture = createFixture();
    const mainResult = deferred<{
      accepted: boolean;
      planCompleted: boolean;
      status: 'completed';
    }>();
    fixture.coordinator.execute.mockReturnValueOnce(mainResult.promise);
    fixture.coordinator.steer.mockRejectedValueOnce(new Error('steer acknowledgement lost'));
    fixture.input.value = 'main turn';

    const mainTurn = fixture.controller.sendMessage();
    await waitForCall(fixture.coordinator.execute);
    await fixture.controller.handleExecutionEvent({
      content: 'main turn',
      scope: {
        executionId: 'execution-1',
        kind: 'requested',
        sequence: 1,
        sessionInstanceId: 'session-1',
        turnId: 'turn-1',
      },
      type: 'user_message_started',
    });

    fixture.input.value = 'ambiguous live steer';
    jest.mocked(fixture.deps.selectionController.getContext).mockReturnValueOnce({
      mode: 'selection', notePath: 'Notes/steer.md', selectedText: 'steer snapshot',
    });
    await fixture.controller.sendMessage();
    await fixture.controller.steerQueuedMessage();
    await fixture.controller.handleExecutionEvent({
      content: 'provider-formatted steer',
      scope: {
        executionId: 'execution-1',
        kind: 'requested',
        sequence: 2,
        sessionInstanceId: 'session-1',
        turnId: 'turn-1',
      },
      type: 'user_message_started',
    });

    expect(fixture.state.messages.filter(message => message.role === 'user').at(-1))
      .toMatchObject({
        content: 'ambiguous live steer',
        displayContent: 'ambiguous live steer',
        executionInput: { context: { editorSelection: {
          mode: 'selection', notePath: 'Notes/steer.md', selectedText: 'steer snapshot',
        } } },
      });
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);

    mainResult.resolve({ accepted: true, planCompleted: false, status: 'completed' });
    await mainTurn;
  });

  it('restores once and removes impossible correlation after typed rejected-steer cleanup failure', async () => {
    const fixture = createFixture();
    const nativeResult = deferred<boolean>();
    fixture.coordinator.steer.mockReturnValueOnce(nativeResult.promise);
    fixture.state.isStreaming = true;
    fixture.input.value = 'retry after cleanup failure';

    await fixture.controller.sendMessage();
    const steer = fixture.controller.steerQueuedMessage();
    await waitForCall(fixture.coordinator.steer);
    fixture.controller.cancelStreaming();
    nativeResult.reject(new ChatExecutionPreHandoffError(new Error('discard save failed')));
    await steer;
    fixture.controller.cancelStreaming();

    expect(fixture.coordinator.steer).toHaveBeenCalledTimes(1);
    expect(fixture.input.value).toBe('');
    expect(fixture.state.followUps.items.some(item => item.message.content === 'retry after cleanup failure')).toBe(true);
    expect((fixture.controller as any).pendingSteersByConversation.has('conversation-1'))
      .toBe(false);
    expect((fixture.controller as any).pendingProviderUserMessages).toEqual([]);
  });

  it.each(['reset', 'deleted'] as const)('preserves a newer draft after staged edit session recovery (%s)', async resolution => {
    const fixture = createFixture();
    fixture.input.value = 'Revised';
    fixture.coordinator.execute.mockImplementationOnce(async () => {
      fixture.input.value = 'new draft';
      return { accepted: false, missingSessionResolution: resolution, planCompleted: false, status: 'missing-session' };
    });

    await fixture.controller.sendMessage({
      content: 'Revised', literalContent: true, turnRequestOverride: { text: 'Revised' }, onDelivery: jest.fn(),
    });

    expect(fixture.input.value).toBe('new draft');
    expect(fixture.state.isStreaming).toBe(false);
  });

  it('restores pending input when the coordinator reports a missing session', async () => {
    const fixture = createFixture();
    fixture.input.value = 'retry me';
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: false,
      missingSessionResolution: 'reset',
      planCompleted: false,
      status: 'missing-session',
    });

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('retry me');
    expect(fixture.state.messages).toEqual([]);
    expect(fixture.deps.conversationController.save).not.toHaveBeenCalled();
  });

  it.each([false, true])('offers bounded handoff context after a missing session (accepted: %s)', async (accepted) => {
    const offerSessionHandoff = jest.fn<boolean, [string]>().mockReturnValue(true);
    const fixture = createFixture({ offerSessionHandoff });
    fixture.state.messages = [
      { id: 'original', timestamp: 1, role: 'user', content: 'Organize my research notes', currentNote: 'Research/Index.md' },
      { id: 'progress', timestamp: 2, role: 'assistant', content: 'I grouped the papers by subject. '.repeat(5000) },
      { id: 'private', timestamp: 3, role: 'user', content: 'Native continuation payload', isProviderContinuation: true },
    ];
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted,
      missingSessionResolution: 'preserved',
      planCompleted: false,
      status: 'missing-session',
    });

    await fixture.controller.sendMessage({
      content: 'Keep the existing headings',
      turnRequestOverride: {
        text: 'Keep the existing headings',
        contextFiles: ['Research/Papers.md'],
        externalContextPaths: ['/private/credentials'],
      },
    });

    expect(offerSessionHandoff).toHaveBeenCalledTimes(1);
    const preview = offerSessionHandoff.mock.calls[0][0];
    expect(preview).toContain('Organize my research notes');
    expect(preview).toContain('I grouped the papers by subject.');
    expect(preview).toContain('Keep the existing headings');
    expect(preview).toContain('[[Research/Index.md]]');
    expect(preview).toContain('[[Research/Papers.md]]');
    expect(preview).toContain(accepted ? '(delivery uncertain)' : '(not sent)');
    expect(preview.length).toBeLessThan(2000);
    expect(preview).not.toMatch(/Native continuation payload|\/private\/credentials/);
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
    expect(fixture.input.value).toBe(accepted ? '' : 'Keep the existing headings');
  });

  it('keeps an accepted missing-session turn non-retryable while resetting recovery state', async () => {
    const fixture = createFixture();
    fixture.input.value = 'already handed off';
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      missingSessionResolution: 'reset',
      planCompleted: false,
      status: 'missing-session',
    });

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('');
    expect(fixture.state.messages).toHaveLength(2);
    expect(fixture.state.isStreaming).toBe(false);
    expect(fixture.deps.renderer.removeMessage).not.toHaveBeenCalled();
    expect(fixture.deps.conversationController.save).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith(
      'The provider session no longer exists. Oh My Claudian preserved the recoverable history; send again to rebuild the session.',
    );
  });

  it('does not restore accepted input after missing-session deletion recovery', async () => {
    const fixture = createFixture();
    fixture.input.value = 'accepted before deletion';
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      missingSessionResolution: 'deleted',
      planCompleted: false,
      status: 'missing-session',
    });

    await fixture.controller.sendMessage();

    expect(fixture.input.value).toBe('');
    expect(fixture.deps.renderer.removeMessage).not.toHaveBeenCalled();
    expect(fixture.deps.conversationController.save).not.toHaveBeenCalled();
    expect(Notice).toHaveBeenCalledWith(
      'The provider session no longer exists. Its Oh My Claudian record was removed; send again to start a new session.',
    );
  });

  it('keeps pending input intact when execution preparation fails', async () => {
    const fixture = createFixture({
      ensureExecutionInitialized: jest.fn().mockResolvedValue(false),
    });
    fixture.input.value = 'not sent';

    await fixture.controller.sendMessage();

    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
    expect(fixture.input.value).toBe('not sent');
    expect(fixture.state.messages).toEqual([]);
  });

  it('preserves plan completion flow after coordinator execution', async () => {
    const restoreMode = jest.fn();
    const fixture = createFixture({
      restorePrePlanPermissionModeIfNeeded: restoreMode,
    });
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      planCompleted: true,
      status: 'completed',
    });
    jest.spyOn(fixture.controller as any, 'showPlanApproval').mockResolvedValue({
      decision: { type: 'cancel' },
      invalidated: false,
    });

    await fixture.controller.sendMessage({ content: 'make a plan' });

    expect(restoreMode).toHaveBeenCalledTimes(1);
    expect(fixture.deps.conversationController.save).toHaveBeenCalled();
  });

  it('reports a terminal completed turn as reviewable', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });

    await fixture.controller.sendMessage({ content: 'finish this' });

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('stores and renders response duration footer on ordinary success when elapsed time exceeds one second', async () => {
    let currentTime = 1000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => currentTime);
    try {
      const fixture = createFixture();
      fixture.coordinator.execute.mockImplementationOnce(async () => {
        currentTime += 1500;
        return { accepted: true, planCompleted: false, status: 'completed' };
      });

      await fixture.controller.sendMessage({ content: 'test request' });

      const assistantMessage = fixture.state.messages[1];
      expect(assistantMessage.durationSeconds).toBe(1);
      expect(assistantMessage.durationFlavorWord).toBeDefined();

      const assistantMsgEl = jest.mocked(fixture.deps.renderer.addMessage).mock.results.at(-1)?.value;
      expect(assistantMsgEl?.querySelector('.claudian-response-footer')).not.toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('suppresses response duration and DOM footer on normalized execution errors when elapsed time exceeds one second', async () => {
    let currentTime = 1000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => currentTime);
    try {
      const fixture = createFixture();
      fixture.coordinator.execute.mockImplementationOnce(async () => {
        currentTime += 1500;
        return {
          accepted: true,
          error: new Error('Model overloaded'),
          planCompleted: false,
          status: 'error',
        };
      });

      await fixture.controller.sendMessage({ content: 'test request' });

      expect(fixture.deps.streamController.appendText).toHaveBeenCalledWith(
        '\n\n**Error:** Model overloaded',
      );
      const assistantMessage = fixture.state.messages[1];
      expect(assistantMessage.durationSeconds).toBeUndefined();
      expect(assistantMessage.durationFlavorWord).toBeUndefined();

      const assistantMsgEl = jest.mocked(fixture.deps.renderer.addMessage).mock.results.at(-1)?.value;
      expect(assistantMsgEl?.querySelector('.claudian-response-footer')).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps response duration when compaction continues the completed turn', async () => {
    let currentTime = 1000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => currentTime);
    try {
      const fixture = createFixture();
      fixture.coordinator.execute.mockImplementationOnce(async (submission: ChatTurnSubmission) => {
        currentTime += 1500;
        submission.messages?.assistant.contentBlocks?.push({ type: 'context_compacted' });
        return { accepted: true, planCompleted: false, status: 'completed' };
      });

      await fixture.controller.sendMessage({ content: 'continue after compaction' });

      expect(fixture.state.messages[1].durationSeconds).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('suppresses response duration and DOM footer on catch-path rejections when elapsed time exceeds one second', async () => {
    let currentTime = 1000;
    const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => currentTime);
    try {
      const fixture = createFixture();
      fixture.coordinator.execute.mockImplementationOnce(async () => {
        currentTime += 1500;
        throw new Error('stream failed');
      });

      await fixture.controller.sendMessage({ content: 'test request' });

      expect(fixture.deps.streamController.appendText).toHaveBeenCalledWith(
        '\n\n**Error:** stream failed',
      );
      const assistantMessage = fixture.state.messages[1];
      expect(assistantMessage.durationSeconds).toBeUndefined();
      expect(assistantMessage.durationFlavorWord).toBeUndefined();

      const assistantMsgEl = jest.mocked(fixture.deps.renderer.addMessage).mock.results.at(-1)?.value;
      expect(assistantMsgEl?.querySelector('.claudian-response-footer')).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('reports a terminal accepted error as reviewable', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    const captureReviewableSettlement = jest.fn(() => onReviewableSettlement);
    fixture.deps.captureReviewableSettlement = captureReviewableSettlement as any;
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      error: new Error('provider failed'),
      planCompleted: false,
      status: 'error',
    });

    await fixture.controller.sendMessage({ content: 'finish this' });

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
    expect(captureReviewableSettlement).toHaveBeenCalledWith('error', {
      messageId: fixture.state.messages[1].id,
      nativeMessageId: undefined,
    });
  });

  it.each(['cancelled', 'invalidated', 'missing-session'] as const)(
    'does not report a %s turn as reviewable',
    async (status) => {
      const onReviewableSettlement = jest.fn();
      const fixture = createFixture({ onReviewableSettlement });
      fixture.coordinator.execute.mockResolvedValueOnce({
        accepted: status !== 'missing-session',
        missingSessionResolution: status === 'missing-session' ? 'reset' : undefined,
        planCompleted: false,
        status,
      });

      await fixture.controller.sendMessage({ content: 'finish this' });

      expect(onReviewableSettlement).not.toHaveBeenCalled();
    },
  );

  it('does not report a definite pre-handoff failure as reviewable', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.coordinator.execute.mockRejectedValueOnce(
      new ChatExecutionPreHandoffError('not handed off'),
    );

    await fixture.controller.sendMessage({ content: 'finish this' });

    expect(onReviewableSettlement).not.toHaveBeenCalled();
  });

  it('defers review attention while a queued turn continuation is scheduled', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: 'continue',
      editorContext: null,
    });
    jest.spyOn(fixture.controller as any, 'processQueuedMessage').mockReturnValue(true);

    await fixture.controller.sendMessage({ content: 'first turn' });

    expect(onReviewableSettlement).not.toHaveBeenCalled();
  });

  it('reports deferred review when the continuation fails before handoff', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: 'continue',
      editorContext: null,
    });
    jest.spyOn(fixture.controller as any, 'processQueuedMessage').mockReturnValue(true);

    await fixture.controller.sendMessage({ content: 'first turn' });
    fixture.state.followUps.clear();
    fixture.coordinator.execute.mockRejectedValueOnce(
      new ChatExecutionPreHandoffError('continuation not handed off'),
    );

    await fixture.controller.sendMessage({ content: 'continue' });

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('reports deferred review when continuation initialization fails', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: 'continue',
      editorContext: null,
    });
    jest.spyOn(fixture.controller as any, 'processQueuedMessage').mockReturnValue(true);

    await fixture.controller.sendMessage({ content: 'first turn' });
    fixture.state.followUps.clear();
    jest.mocked(fixture.deps.ensureExecutionInitialized!).mockResolvedValueOnce(false);

    await fixture.controller.sendMessage({ content: 'continue' });

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('reports deferred review when continuation exits during preflight', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: 'continue',
      editorContext: null,
    });
    jest.spyOn(fixture.controller as any, 'processQueuedMessage').mockReturnValue(true);

    await fixture.controller.sendMessage({ content: 'first turn' });
    fixture.state.followUps.clear();
    fixture.state.isRewinding = true;

    await fixture.controller.sendMessage({ content: 'continue' });

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('reports completed work when terminal persistence fails', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    jest.mocked(fixture.deps.conversationController.save).mockRejectedValueOnce(
      new Error('save failed'),
    );

    await expect(fixture.controller.sendMessage({ content: 'finish this' }))
      .rejects.toThrow('save failed');

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
    expect(fixture.state.followUps.paused).toBe(false);
  });

  it('pauses unsent follow-ups after terminal persistence fails', async () => {
    const fixture = createFixture();
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: 'follow up',
      editorContext: null,
    });
    fixture.input.value = 'newer draft';
    jest.mocked(fixture.deps.conversationController.save).mockRejectedValueOnce(new Error('save failed'));
    await expect(fixture.controller.sendMessage({ content: 'first turn' })).rejects.toThrow('save failed');
    expect(fixture.state.followUps.paused).toBe(true);
    expect(fixture.state.followUps.items).toEqual([expect.objectContaining({ id: 'waiting', status: 'queued' })]);
    expect(fixture.input.value).toBe('newer draft');
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
  });

  it('keeps newer draft text when initial conversation creation fails', async () => {
    const firstImage: ImageAttachment = { id: 'first', name: 'first.png', mediaType: 'image/png', data: 'YQ==', size: 1, source: 'paste' };
    const newerImage: ImageAttachment = { ...firstImage, id: 'newer', name: 'newer.png' };
    let images = [firstImage];
    const manager = {
      clearImages: jest.fn(() => { images = []; }),
      getAttachedImages: jest.fn(() => images),
      hasImages: jest.fn(() => images.length > 0),
      setImages: jest.fn((next: ImageAttachment[]) => { images = next; }),
    };
    const fixture = createFixture({ getImageContextManager: () => manager });
    const creation = deferred<any>();
    fixture.state.currentConversationId = null;
    fixture.plugin.createConversation.mockReturnValueOnce(creation.promise);
    fixture.input.value = 'first prompt';
    const sending = fixture.controller.sendMessage();
    await waitForCall(fixture.plugin.createConversation);
    fixture.input.value = '    newer draft\n';
    images = [newerImage];
    creation.reject(new Error('creation failed'));
    await expect(sending).rejects.toThrow('creation failed');
    expect(fixture.input.value).toBe('first prompt\n\n    newer draft\n');
    expect(images).toEqual([firstImage, newerImage]);
    expect(fixture.coordinator.execute).not.toHaveBeenCalled();
  });

  it('preserves review when auto-implement cannot initialize', async () => {
    const reviewed = deferred<void>();
    const onReviewableSettlement = jest.fn(() => reviewed.resolve());
    const ensureExecutionInitialized = jest.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const fixture = createFixture({
      ensureExecutionInitialized,
      onReviewableSettlement,
    });
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      planCompleted: true,
      status: 'completed',
    });
    jest.spyOn(fixture.controller as any, 'showPlanApproval').mockResolvedValue({
      decision: { type: 'implement' },
      invalidated: false,
    });

    await fixture.controller.sendMessage({ content: 'make a plan' });
    await reviewed.promise;

    expect(ensureExecutionInitialized).toHaveBeenCalledTimes(2);
    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('reports deferred review before a non-replacing built-in command', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: '/add-dir Projects',
      editorContext: null,
    });
    jest.spyOn(fixture.controller as any, 'processQueuedMessage').mockReturnValue(true);

    await fixture.controller.sendMessage({ content: 'first turn' });
    fixture.state.followUps.clear();
    await fixture.controller.sendMessage({ content: '/add-dir Projects' });

    expect(onReviewableSettlement).toHaveBeenCalledTimes(1);
  });

  it('discards deferred review when clear replaces the conversation', async () => {
    const onReviewableSettlement = jest.fn();
    const fixture = createFixture({ onReviewableSettlement });
    fixture.state.followUps.enqueue('waiting', {
      canvasContext: null,
      content: '/clear',
      editorContext: null,
    });
    jest.spyOn(fixture.controller as any, 'processQueuedMessage').mockReturnValue(true);

    await fixture.controller.sendMessage({ content: 'first turn' });
    fixture.state.followUps.clear();
    await fixture.controller.sendMessage({ content: '/clear' });

    expect(onReviewableSettlement).not.toHaveBeenCalled();
  });

  it('marks the local post-plan prompt action-required until it resolves', async () => {
    const fixture = createFixture();
    const planDecision = deferred<{
      decision: { type: 'cancel' };
      invalidated: boolean;
    }>();
    fixture.coordinator.execute.mockResolvedValueOnce({
      accepted: true,
      planCompleted: true,
      status: 'completed',
    });
    const showPlanApproval = jest.spyOn(fixture.controller as any, 'showPlanApproval')
      .mockReturnValue(planDecision.promise);

    const sendPromise = fixture.controller.sendMessage({ content: 'make a plan' });
    await waitForCall(showPlanApproval as unknown as jest.Mock);

    expect(fixture.state.requiresAction).toBe(true);

    planDecision.resolve({ decision: { type: 'cancel' }, invalidated: false });
    await sendPromise;

    expect(fixture.state.requiresAction).toBe(false);
  });

  it('acknowledges stale review when a new provider turn starts', async () => {
    const fixture = createFixture();
    fixture.state.markReviewRequired();

    await fixture.controller.sendMessage({ content: 'continue working' });

    expect(fixture.state.attention).toBeNull();
  });

  it('hands an approved new-session plan to the active layout', async () => {
    const handleNewSessionPlan = jest.fn().mockResolvedValue(true);
    const fixture = createFixture({ handleNewSessionPlan });
    fixture.state.pendingNewSessionPlan = 'Implement the plan';

    await fixture.controller.sendMessage({ content: 'make a plan' });

    expect(handleNewSessionPlan).toHaveBeenCalledWith('Implement the plan');
    expect(fixture.deps.conversationController.createNew).not.toHaveBeenCalled();
  });

  it('starts title generation independently of the execution session', async () => {
    const generateTitle = jest.fn().mockResolvedValue(undefined);
    const fixture = createFixture({
      getTitleGenerationService: () => ({ generateTitle }) as any,
    });
    fixture.plugin.settings.enableAutoTitleGeneration = true;

    await fixture.controller.sendMessage({ content: 'title this' });

    expect(generateTitle).toHaveBeenCalledWith(
      'conversation-1',
      'title this',
      expect.any(Function),
    );
    expect(fixture.coordinator.execute).toHaveBeenCalledTimes(1);
  });

  it('clears the pending title status when title generation rejects before its callback', async () => {
    const generateTitle = jest.fn().mockRejectedValue(new Error('Provider initialization failed'));
    const fixture = createFixture({
      getTitleGenerationService: () => ({ generateTitle }) as any,
    });
    fixture.plugin.settings.enableAutoTitleGeneration = true;
    fixture.plugin.getConversationById.mockResolvedValue({
      id: 'conversation-1',
      title: 'Fallback title',
    } as any);
    fixture.state.messages = [{
      id: 'user-1',
      role: 'user',
      content: 'title this',
      timestamp: 1,
    }];

    await (fixture.controller as any).triggerTitleGeneration();
    const updateHistoryDropdown = fixture.deps.conversationController.updateHistoryDropdown as jest.Mock;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(fixture.plugin.beginTitleGeneration).toHaveBeenCalledWith('conversation-1', 'Fallback title');
    expect(fixture.plugin.completeTitleGeneration).toHaveBeenCalledWith('conversation-1', expect.any(Symbol), null);
    expect(updateHistoryDropdown).toHaveBeenCalledTimes(2);
  });

  it('creates the first-turn conversation with its active note metadata', async () => {
    const fixture = createFixture({
      getFileContextManager: () => ({
        getCurrentNotePath: () => 'Projects/Plan.md',
      }) as any,
    });
    fixture.state.currentConversationId = null;
    fixture.state.messages = [{
      id: 'user-1',
      role: 'user',
      content: 'Start linked session',
      timestamp: 1,
    }];
    fixture.plugin.createConversation.mockResolvedValue({
      id: 'linked-conversation',
    });

    await (fixture.controller as any).triggerTitleGeneration();

    expect(fixture.plugin.createConversation).toHaveBeenCalledWith({
      providerId: 'claude',
      selectedModel: 'claude-model',
      currentNote: 'Projects/Plan.md',
    });
  });

  it('preserves scrolled-up reading position instead of forcing autoScrollEnabled on send', async () => {
    const messagesEl = {
      scrollHeight: 1600,
      clientHeight: 400,
      scrollTop: 200,
    } as unknown as HTMLElement;
    const fixture = createFixture({
      getMessagesEl: () => messagesEl,
    });
    // Even if autoScrollEnabled was still true (e.g. promptScroll stopped at an earlier turn),
    // sending while scrolled up must not yank the viewport.
    fixture.state.autoScrollEnabled = true;
    fixture.input.value = 'Follow up while reading earlier messages';

    await fixture.controller.sendMessage();

    expect(fixture.state.autoScrollEnabled).toBe(false);
  });

  it('re-enables autoScrollEnabled on send when the viewport is already near the bottom', async () => {
    const messagesEl = {
      scrollHeight: 1600,
      clientHeight: 400,
      scrollTop: 1180,
    } as unknown as HTMLElement;
    const fixture = createFixture({
      getMessagesEl: () => messagesEl,
    });
    fixture.state.autoScrollEnabled = false;
    fixture.input.value = 'Send while at bottom';

    await fixture.controller.sendMessage();

    expect(fixture.state.autoScrollEnabled).toBe(true);
  });

  it('shows the thinking indicator without waiting for fallback title persistence', async () => {
    let resolveRename!: () => void;
    const renamePromise = new Promise<void>(resolve => { resolveRename = resolve; });
    const fixture = createFixture();
    fixture.state.currentConversationId = 'conv-1';
    fixture.plugin.renameConversation.mockReturnValue(renamePromise);
    fixture.input.value = 'First message';

    const sendPromise = fixture.controller.sendMessage();
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(fixture.deps.streamController.showThinkingIndicator).toHaveBeenCalledTimes(1);
    resolveRename();
    await sendPromise;
  });
});

afterEach(() => { jest.useRealTimers(); });
