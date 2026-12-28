/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { createMockEl } from '@test/helpers/MockElement';
import { Menu, Notice } from 'obsidian';

import type { ChatMessage } from '@/core/types';
import { ConversationController, type ConversationControllerDeps } from '@/features/chat/controllers/ConversationController';
import { OPEN_SUBAGENT_TRANSCRIPT_EVENT, type OpenSubagentTranscriptDetail } from '@/features/chat/OpenSubagentTranscriptEvent';
import { ChatState } from '@/features/chat/state/ChatState';
import { getLocale, setLocale } from '@/i18n/i18n';
import { confirm } from '@/shared/modals/ConfirmModal';

jest.mock('@/shared/modals/ConfirmModal', () => ({
  confirm: jest.fn().mockResolvedValue(true),
}));

const mockNotice = Notice as jest.Mock;

function createMockDeps(overrides: Record<string, unknown> = {}): ConversationControllerDeps {
  const state = new ChatState();
  const inputEl = { value: '', focus: jest.fn() } as unknown as HTMLTextAreaElement;
  const historyDropdown = createMockEl();
  let welcomeEl: any = document.createElement('div');
  const messagesEl = createMockEl();
  const createDiv = messagesEl.createDiv.bind(messagesEl);
  messagesEl.createDiv = (options?: any) => {
    if (options?.cls === 'claudian-welcome') {
      const element = document.createElement('div');
      element.className = options.cls;
      return element as any;
    }
    return createDiv(options);
  };

  const fileContextManager = {
    resetForNewConversation: jest.fn(),
    resetForLoadedConversation: jest.fn(),
    autoAttachActiveFile: jest.fn(),
    setCurrentNote: jest.fn(),
    getCurrentNotePath: jest.fn().mockReturnValue(null),
  };

  return {
    plugin: {
      createConversation: jest.fn().mockResolvedValue({
        id: 'new-conv',
        title: 'New Conversation',
        messages: [],
        sessionId: null,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      }),
      switchConversation: jest.fn().mockResolvedValue({
        id: 'switched-conv',
        title: 'Switched Conversation',
        messages: [],
        sessionId: null,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      }),
      getConversationById: jest.fn().mockResolvedValue(null),
      getConversationSync: jest.fn().mockReturnValue(null),
      getConversationList: jest.fn().mockReturnValue([]),
      findEmptyConversation: jest.fn().mockResolvedValue(null),
      updateConversation: jest.fn().mockResolvedValue(undefined),
      beginTitleGeneration: jest.fn().mockResolvedValue(Symbol()),
      completeTitleGeneration: jest.fn().mockResolvedValue(true),
      renameConversation: jest.fn().mockResolvedValue(undefined),
      deleteConversation: jest.fn().mockResolvedValue(undefined),
      agentService: {
        getSessionId: jest.fn().mockResolvedValue(null),
        setSessionId: jest.fn(),
      },
      settings: {
        userName: '',
        enableAutoTitleGeneration: true,
        permissionMode: 'yolo',
      },
    } as any,
    state,
    renderer: {
      renderMessages: jest.fn().mockReturnValue(createMockEl()),
    } as any,
    subagentManager: {
      orphanAllActive: jest.fn(),
      clear: jest.fn(),
    } as any,
    getHistoryDropdown: () => historyDropdown as any,
    getWelcomeEl: () => welcomeEl,
    setWelcomeEl: (el: any) => { welcomeEl = el; },
    getMessagesEl: () => messagesEl as any,
    getInputEl: () => inputEl,
    getFileContextManager: () => fileContextManager as any,
    getImageContextManager: () => ({
      clearImages: jest.fn(),
    }) as any,
    getMcpServerSelector: () => ({
      clearEnabled: jest.fn(),
      getEnabledServers: jest.fn().mockResolvedValue(new Set()),
      setEnabledServers: jest.fn(),
    }) as any,
    getExternalContextSelector: () => ({
      getExternalContexts: jest.fn().mockReturnValue([]),
      setExternalContexts: jest.fn(),
      clearExternalContexts: jest.fn(),
    }) as any,
    clearQueuedMessage: jest.fn(),
    getTitleGenerationService: () => null,
    getStatusPanel: () => ({
      remount: jest.fn(),
    }) as any,
    getExecutionCoordinator: () => null,
    ...overrides,
  } as ConversationControllerDeps;
}

describe('ConversationController', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;

  beforeEach(() => {
    jest.clearAllMocks();
    (Menu as typeof Menu & { instances: unknown[] }).instances.length = 0;
    deps = createMockDeps();
    controller = new ConversationController(deps);
  });

  it('initializes and saves metadata without a message surface', async () => {
    const headless = createMockDeps({ getMessagesEl: () => null,
      getMetadataContext: () => ({ currentNote: 'Notes/retained.md', externalContextPaths: [], enabledMcpServers: [] }),
    });
    headless.state.currentConversationId = 'headless-conversation';
    const owner = new ConversationController(headless);
    await owner.save(false);
    expect(headless.plugin.updateConversation).toHaveBeenCalledWith('headless-conversation', expect.objectContaining({
      currentNote: 'Notes/retained.md',
    }));
  });

  describe('Pi branch preview', () => {
    it('previews a saved prompt in the composer and restores the prior draft on Escape', async () => {
      const inputEl = { value: '', focus: jest.fn() } as unknown as HTMLTextAreaElement;
      const restoreMessageToComposer = jest.fn();
      deps = createMockDeps({
        getInputEl: () => inputEl,
        getImageContextManager: () => ({ getAttachedImages: () => [], clearImages: jest.fn() }) as any,
        restoreMessageToComposer,
        getExecutionCoordinator: () => ({ supportsConversationBranches: true }) as any,
      });
      controller = new ConversationController(deps);
      deps.state.currentConversationId = 'current';
      deps.state.messages = [
        { id: 'u1', role: 'user', content: 'first', timestamp: 1, userMessageId: 'pi-u1' },
        { id: 'a1', role: 'assistant', content: 'reply', timestamp: 2 },
        { id: 'u2', role: 'user', content: 'second', timestamp: 3, userMessageId: 'pi-u2' },
      ];

      await controller.navigateBranch('u2');

      expect(deps.renderer.renderMessages).toHaveBeenLastCalledWith(
        deps.state.messages.slice(0, 2),
        expect.any(Function),
        { windowed: false },
      );
      expect(restoreMessageToComposer).toHaveBeenCalledWith({ content: 'second', images: undefined });
      expect(inputEl.focus).toHaveBeenCalled();
      expect(controller.hasBranchPreview).toBe(true);

      controller.cancelBranchPreview();

      expect(restoreMessageToComposer).toHaveBeenLastCalledWith({ content: '', images: [] });
      expect(deps.renderer.renderMessages).toHaveBeenLastCalledWith(
        deps.state.messages,
        expect.any(Function),
        { windowed: false },
      );
      expect(controller.hasBranchPreview).toBe(false);
    });
  });

  describe('Queue Management', () => {
    describe('Creating new conversation', () => {
      it('should clear queued message on new conversation', async () => {
        deps.state.followUps.enqueue('waiting', { content: 'test', images: undefined, editorContext: null, canvasContext: null });
        deps.state.isStreaming = false;

        await controller.createNew();

        expect(deps.clearQueuedMessage).toHaveBeenCalled();
      });

      it('should not create new conversation while streaming', async () => {
        deps.state.isStreaming = true;

        await controller.createNew();

        expect(deps.plugin.createConversation).not.toHaveBeenCalled();
      });

      it('should save current conversation before creating new one', async () => {
        deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];
        deps.state.currentConversationId = 'old-conv';
        deps.state.hasPendingConversationSave = true;

        await controller.createNew();

        expect(deps.plugin.updateConversation).toHaveBeenCalledWith('old-conv', expect.any(Object));
      });

      it('drains async completions and terminalizes tasks before saving', async () => {
        const awaitCompletion = jest.fn().mockResolvedValue(undefined);
        deps = createMockDeps({ awaitBackgroundWork: awaitCompletion });
        deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];
        deps.state.currentConversationId = 'old-conv';
        controller = new ConversationController(deps);

        await controller.createNew();

        expect(awaitCompletion.mock.invocationCallOrder[0])
          .toBeLessThan((deps.subagentManager.orphanAllActive as jest.Mock).mock.invocationCallOrder[0]);
        expect((deps.subagentManager.orphanAllActive as jest.Mock).mock.invocationCallOrder[0])
          .toBeLessThan((deps.plugin.updateConversation as jest.Mock).mock.invocationCallOrder[0]);
      });

      it('should reset file context for new conversation', async () => {
        const fileContextManager = deps.getFileContextManager()!;

        await controller.createNew();

        expect(fileContextManager.resetForNewConversation).toHaveBeenCalled();
        expect(fileContextManager.autoAttachActiveFile).toHaveBeenCalled();
      });

      it('should recreate the branded welcome for a new conversation', async () => {
        await controller.createNew();

        const welcomeEl = deps.getWelcomeEl()!;
        expect(welcomeEl.querySelector('.claudian-welcome-brand')?.textContent)
          .toBe('Oh My Claudian');
        expect(welcomeEl.querySelector('.claudian-welcome-greeting')).not.toBeNull();
      });

      it('should clear todos for new conversation', async () => {
        deps.state.currentTodos = [
          { content: 'Existing todo', status: 'pending', activeForm: 'Doing existing todo' }
        ];
        expect(deps.state.currentTodos).not.toBeNull();

        await controller.createNew();

        expect(deps.state.currentTodos).toBeNull();
      });

      it('should reset to entry point state (null conversationId) instead of creating conversation', async () => {
        // Entry point model: createNew() resets to blank state without creating conversation
        // Conversation is created lazily on first message send
        await controller.createNew();

        expect((deps.plugin as unknown as { findEmptyConversation: jest.Mock }).findEmptyConversation)
          .not.toHaveBeenCalled();
        expect(deps.plugin.createConversation).not.toHaveBeenCalled();
        expect(deps.plugin.switchConversation).not.toHaveBeenCalled();
        expect(deps.state.currentConversationId).toBeNull();
      });

      it('should clear messages and reset state when creating new', async () => {
        deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];
        deps.state.currentConversationId = 'old-conv';

        const clearMessagesSpy = jest.spyOn(deps.state, 'clearMessages');

        await controller.createNew();

        expect(clearMessagesSpy).toHaveBeenCalled();
        expect(deps.state.currentConversationId).toBeNull();

        clearMessagesSpy.mockRestore();
      });
    });

    describe('Switching conversations', () => {
      it('preserves the restored composer when hydrating its owning conversation', async () => {
        deps.getInputEl().value = 'Restored unsent draft';
        await controller.switchTo('switched-conv', { preserveComposer: true });
        expect(deps.getInputEl().value).toBe('Restored unsent draft');
        expect(deps.state.currentConversationId).toBe('switched-conv');
      });

      it('clears the composer for an ordinary conversation switch', async () => {
        deps.getInputEl().value = 'Old conversation draft';
        await controller.switchTo('switched-conv');
        expect(deps.getInputEl().value).toBe('');
      });
      it('should clear queued message on conversation switch', async () => {
        deps.state.currentConversationId = 'old-conv';
        deps.state.followUps.enqueue('waiting', { content: 'test', images: undefined, editorContext: null, canvasContext: null });

        await controller.switchTo('new-conv');

        expect(deps.clearQueuedMessage).toHaveBeenCalled();
      });

      it('does not touch session activity when switching away without pending messages', async () => {
        deps.state.currentConversationId = 'old-conv';
        deps.state.messages = [{ id: '1', role: 'user', content: 'Existing', timestamp: 1 }];
        deps.state.hasPendingConversationSave = false;

        await controller.switchTo('new-conv');

        expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
          'old-conv',
          expect.any(Object),
        );
      });

      it('should not switch while streaming', async () => {
        deps.state.isStreaming = true;
        deps.state.currentConversationId = 'old-conv';

        await controller.switchTo('new-conv');

        expect(deps.plugin.switchConversation).not.toHaveBeenCalled();
      });

      it('should not switch to current conversation', async () => {
        deps.state.currentConversationId = 'same-conv';

        await controller.switchTo('same-conv');

        expect(deps.plugin.switchConversation).not.toHaveBeenCalled();
      });

      it('should reset file context when switching conversations', async () => {
        deps.state.currentConversationId = 'old-conv';
        const fileContextManager = deps.getFileContextManager()!;

        await controller.switchTo('new-conv');

        expect(fileContextManager.resetForLoadedConversation).toHaveBeenCalled();
      });

      it('should clear input value on switch', async () => {
        deps.state.currentConversationId = 'old-conv';
        const inputEl = deps.getInputEl();
        inputEl.value = 'some input';

        await controller.switchTo('new-conv');

        expect(inputEl.value).toBe('');
      });

      it('should hide history dropdown after switch', async () => {
        deps.state.currentConversationId = 'old-conv';
        const dropdown = deps.getHistoryDropdown()!;
        dropdown.addClass('visible');

        await controller.switchTo('new-conv');

        expect(dropdown.hasClass('visible')).toBe(false);
      });
    });

    describe('Welcome visibility', () => {
      it('should hide welcome when messages exist', () => {
        deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];
        const welcomeEl = deps.getWelcomeEl()!;

        controller.updateWelcomeVisibility();

        expect(welcomeEl.classList.contains('claudian-hidden')).toBe(true);
      });

      it('should show welcome when no messages exist', () => {
        deps.state.messages = [];
        const welcomeEl = deps.getWelcomeEl()!;

        controller.updateWelcomeVisibility();

        // When no messages, welcome should not be 'none' (either 'block' or empty string)
        expect(welcomeEl.classList.contains('claudian-hidden')).toBe(false);
      });

      it('should update welcome visibility after switching to conversation with messages', async () => {
        deps.state.currentConversationId = 'old-conv';
        deps.state.messages = [];
        (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
          id: 'new-conv',
          messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
          sessionId: null,
        });

        await controller.switchTo('new-conv');

        expect(deps.state.messages.length).toBe(1);
        const welcomeEl = deps.getWelcomeEl()!;
        expect(welcomeEl.classList.contains('claudian-hidden')).toBe(true);
      });
    });
  });

  describe('initializeWelcome', () => {
    it('should initialize file context for new tab', () => {
      const fileContextManager = deps.getFileContextManager()!;

      controller.initializeWelcome();

      expect(fileContextManager.resetForNewConversation).toHaveBeenCalled();
      expect(fileContextManager.autoAttachActiveFile).toHaveBeenCalled();
    });

    it('should not throw if welcomeEl is null', () => {
      const depsWithNullWelcome = createMockDeps({
        getWelcomeEl: () => null,
      });
      const controllerWithNullWelcome = new ConversationController(depsWithNullWelcome);

      expect(() => controllerWithNullWelcome.initializeWelcome()).not.toThrow();
    });

    it('should only add greeting if not already present', () => {
      const welcomeEl = deps.getWelcomeEl()!;
      controller.initializeWelcome();
      const brand = welcomeEl.querySelector('.claudian-welcome-brand');
      expect(welcomeEl.querySelector('.claudian-welcome-brand')).not.toBeNull();
      expect(welcomeEl.querySelector('.claudian-welcome-greeting')).not.toBeNull();

      controller.initializeWelcome();
      expect(welcomeEl.querySelector('.claudian-welcome-brand')).toBe(brand);
    });

    it('refreshes an existing summary after the blank tab changes provider', () => {
      let providerName = 'Pi';
      const capabilities = {
        providerId: 'pi' as const,
        supportsNativeHistory: false,
        supportsPlanMode: false,
        supportsRewind: false,
        supportsFork: false,
        supportsProviderCommands: false,
        supportsImageAttachments: false,
        supportsInstructionMode: false,
        supportsMcpTools: false,
        supportsTurnSteer: false,
        reasoningControl: 'none' as const,
      };
      deps = createMockDeps({
        getWelcomeProviderSummary: () => ({ displayName: providerName, capabilities }),
      });
      controller = new ConversationController(deps);

      controller.initializeWelcome();
      providerName = 'OMP';
      controller.initializeWelcome();

      expect(deps.getWelcomeEl()?.querySelector('.claudian-welcome-provider-name')?.textContent)
        .toBe('OMP');
    });

    it('re-renders localized welcome links when the interface locale changes', () => {
      const previousLocale = getLocale();
      try {
        setLocale('zh-CN');
        controller.initializeWelcome();
        const initialLinks = [...(deps.getWelcomeEl()?.querySelectorAll('.claudian-project-links a') ?? [])]
          .map(link => link.textContent);
        expect(initialLinks).toEqual(['文档', '反馈', 'Star']);

        setLocale('en');
        controller.refreshWelcomeLocale();
        const updatedLinks = [...(deps.getWelcomeEl()?.querySelectorAll('.claudian-project-links a') ?? [])]
          .map(link => link.textContent);
        expect(updatedLinks).toEqual(['Docs', 'Feedback', 'Star']);
      } finally {
        setLocale(previousLocale);
      }
    });
  });

  describe('formatDate', () => {
    it('should return a compact recent-activity label', () => {
      const result = controller.formatDate(Date.now() - 2 * 60_000);

      expect(result).not.toMatch(/^\d{2}:\d{2}$/);
      expect(result.length).toBeGreaterThan(0);
    });

    it('should return a compact day label for older activity', () => {
      const pastDate = new Date(2023, 0, 15).getTime();
      const result = controller.formatDate(pastDate);

      expect(result).not.toMatch(/^\d{2}:\d{2}$/);
      expect(result.length).toBeGreaterThan(0);
    });

    it('should never render zero days for recent activity', () => {
      const result = controller.formatDate(Date.now() - 20_000);

      expect(result).not.toContain('0 天');
    });
  });

  describe('toggleHistoryDropdown', () => {
    it('should add visible class when dropdown is hidden', () => {
      const dropdown = deps.getHistoryDropdown()!;
      expect(dropdown.hasClass('visible')).toBe(false);

      controller.toggleHistoryDropdown();

      expect(dropdown.hasClass('visible')).toBe(true);
    });

    it('should remove visible class when dropdown is visible', () => {
      const dropdown = deps.getHistoryDropdown()!;
      dropdown.addClass('visible');

      controller.toggleHistoryDropdown();

      expect(dropdown.hasClass('visible')).toBe(false);
    });

    it('should not throw when dropdown is null', () => {
      const depsNullDropdown = createMockDeps({
        getHistoryDropdown: () => null,
      });
      const ctrl = new ConversationController(depsNullDropdown);

      expect(() => ctrl.toggleHistoryDropdown()).not.toThrow();
    });
  });

  describe('save edge cases', () => {
    it('coalesces repeated progress saves into one persistence callback', async () => {
      jest.useFakeTimers();
      try {
        const persist = jest.fn().mockResolvedValue(undefined);
        const first = controller.scheduleProgressSave(persist);
        const second = controller.scheduleProgressSave(persist);

        expect(first).toBeDefined();
        expect(second).toBeUndefined();
        await jest.advanceTimersByTimeAsync(999);
        expect(persist).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(1);
        await first;
        expect(persist).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('supersedes a delayed progress save when a direct save runs', async () => {
      jest.useFakeTimers();
      try {
        deps.state.currentConversationId = 'conv-1';
        deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];
        const persistProgress = jest.fn().mockResolvedValue(undefined);
        const pendingProgress = controller.scheduleProgressSave(persistProgress);

        await controller.save(true);
        await pendingProgress;
        await jest.runOnlyPendingTimersAsync();

        expect(persistProgress).not.toHaveBeenCalled();
        expect(deps.plugin.updateConversation).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should return early when no conversationId and no messages', async () => {
      deps.state.currentConversationId = null;
      deps.state.messages = [];

      await controller.save();

      expect(deps.plugin.updateConversation).not.toHaveBeenCalled();
      expect(deps.plugin.createConversation).not.toHaveBeenCalled();
    });

    it('should lazily create conversation when entry point has messages', async () => {
      deps.state.currentConversationId = null;
      deps.state.messages = [{ id: '1', role: 'user', content: 'hello', timestamp: Date.now() }];

      (deps.plugin.createConversation as jest.Mock).mockResolvedValue({
        id: 'lazy-conv',
        title: 'New Conversation',
        messages: [],
        sessionId: null,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      });

      await controller.save();

      expect(deps.plugin.createConversation).toHaveBeenCalled();
      expect(deps.state.currentConversationId).toBe('lazy-conv');
      expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
        'lazy-conv',
        expect.any(Object)
      );
    });

    it('should preserve the active provider and selected model when lazily creating a conversation', async () => {
      deps = createMockDeps({
        getProviderId: () => 'codex',
        getSelectedModel: () => 'gpt-5.1-codex',
      });
      controller = new ConversationController(deps);
      deps.state.currentConversationId = null;
      deps.state.messages = [{ id: '1', role: 'user', content: 'hello', timestamp: Date.now() }];

      (deps.plugin.createConversation as jest.Mock).mockResolvedValue({
        id: 'lazy-codex-conv',
        providerId: 'codex',
        title: 'Codex Conversation',
        messages: [],
        sessionId: 'session-codex',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      });

      await controller.save();

      expect(deps.plugin.createConversation).toHaveBeenCalledWith({
        providerId: 'codex',
        selectedModel: 'gpt-5.1-codex',
      });
    });

    it('should include the active note when lazily creating a conversation', async () => {
      const fileContextManager = deps.getFileContextManager()!;
      (fileContextManager.getCurrentNotePath as jest.Mock).mockReturnValue(
        'Projects/Plan.md',
      );
      deps.state.currentConversationId = null;
      deps.state.messages = [
        { id: '1', role: 'user', content: 'hello', timestamp: Date.now() },
      ];
      (deps.plugin.createConversation as jest.Mock).mockResolvedValue({
        id: 'linked-conv',
        title: 'New Conversation',
        messages: [],
        sessionId: null,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      });

      await controller.save();

      expect(deps.plugin.createConversation).toHaveBeenCalledWith(
        expect.objectContaining({ currentNote: 'Projects/Plan.md' }),
      );
      expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
        'linked-conv',
        expect.objectContaining({ currentNote: 'Projects/Plan.md' }),
      );
    });

    it('should set lastActivityAt when updateLastActivity is true', async () => {
      deps.state.currentConversationId = 'conv-1';
      deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];

      const beforeCall = Date.now();

      await controller.save(true);

      const call = (deps.plugin.updateConversation as jest.Mock).mock.calls[0];
      const updates = call[1];
      expect(updates.lastActivityAt).toBeDefined();
      expect(updates.lastActivityAt).toBeGreaterThanOrEqual(beforeCall);
      expect(updates.lastActivityAt).toBeLessThanOrEqual(Date.now());
    });

    it('should NOT clear resumeAtMessageId when updateLastActivity is true (caller must pass options)', async () => {
      deps.state.currentConversationId = 'conv-1';
      deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];

      await controller.save(true);

      const call = (deps.plugin.updateConversation as jest.Mock).mock.calls[0];
      const updates = call[1];
      expect(updates).not.toHaveProperty('resumeAtMessageId');
    });

    it('should clear resumeAtMessageId when passed via extraUpdates', async () => {
      deps.state.currentConversationId = 'conv-1';
      deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];

      await controller.save(true, { resumeAtMessageId: undefined });

      const call = (deps.plugin.updateConversation as jest.Mock).mock.calls[0];
      const updates = call[1];
      expect(updates.resumeAtMessageId).toBeUndefined();
      // Verify it's explicitly set (not just missing)
      expect('resumeAtMessageId' in updates).toBe(true);
    });

    it('should not clear resumeAtMessageId when updateLastResponse is false', async () => {
      deps.state.currentConversationId = 'conv-1';
      deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];

      await controller.save(false);

      const call = (deps.plugin.updateConversation as jest.Mock).mock.calls[0];
      const updates = call[1];
      expect(updates).not.toHaveProperty('resumeAtMessageId');
    });

    it('should clear pending conversation save state after persisting', async () => {
      deps.state.currentConversationId = 'conv-1';
      deps.state.messages = [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }];
      deps.state.hasPendingConversationSave = true;

      await controller.save();

      expect(deps.state.hasPendingConversationSave).toBe(false);
    });
  });

  describe('loadActive with existing conversation', () => {
    it('applies a custom context limit when restoring persisted usage', async () => {
      const model = 'openai-codex/my-custom-model';
      deps.state.currentConversationId = 'codex-conv';
      deps.plugin.settings.customContextLimits = { 'my-custom-model': 1_000_000 };
      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'codex-conv',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        providerId: 'codex',
        selectedModel: model,
        sessionId: 'session-1',
        usage: {
          model,
          inputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          contextWindow: 200_000,
          contextWindowIsAuthoritative: true,
          contextTokens: 200_000,
          percentage: 98,
        },
      });

      await controller.loadActive();

      expect(deps.state.usage).toMatchObject({
        model,
        contextWindow: 1_000_000,
        contextWindowIsAuthoritative: false,
        percentage: 20,
      });
    });

    it('should restore currentNote when conversation has one', async () => {
      const fileContextManager = deps.getFileContextManager()!;
      deps.state.currentConversationId = 'conv-with-note';
      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'conv-with-note',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        currentNote: 'notes/my-note.md',
      });

      await controller.loadActive();

      expect(fileContextManager.setCurrentNote).toHaveBeenCalledWith('notes/my-note.md');
    });

    it('should auto-attach active file when no currentNote and no messages', async () => {
      const fileContextManager = deps.getFileContextManager()!;
      deps.state.currentConversationId = 'empty-conv';
      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'empty-conv',
        messages: [],
        sessionId: null,
        currentNote: undefined,
      });

      await controller.loadActive();

      expect(fileContextManager.autoAttachActiveFile).toHaveBeenCalled();
      expect(fileContextManager.setCurrentNote).not.toHaveBeenCalled();
    });

    it('should call renderer.renderMessages with greeting callback', async () => {
      deps.state.currentConversationId = 'conv-1';
      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'conv-1',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
      });

      await controller.loadActive();

      expect(deps.renderer.renderMessages).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(Function)
      );

      const greetingFn = (deps.renderer.renderMessages as jest.Mock).mock.calls[0][1];
      expect(greetingFn().length).toBeGreaterThan(0);
    });
  });

  describe('switchTo with currentNote', () => {
    it('should set currentNote when switched conversation has one', async () => {
      const fileContextManager = deps.getFileContextManager()!;
      deps.state.currentConversationId = 'old-conv';

      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'new-conv',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        currentNote: 'docs/readme.md',
      });

      await controller.switchTo('new-conv');

      expect(fileContextManager.setCurrentNote).toHaveBeenCalledWith('docs/readme.md');
    });

    it('should not set currentNote when switched conversation has none', async () => {
      const fileContextManager = deps.getFileContextManager()!;
      deps.state.currentConversationId = 'old-conv';

      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'new-conv',
        messages: [],
        sessionId: null,
        currentNote: undefined,
      });

      await controller.switchTo('new-conv');

      expect(fileContextManager.setCurrentNote).not.toHaveBeenCalled();
    });

    it('should call renderer.renderMessages with greeting callback on switch', async () => {
      deps.state.currentConversationId = 'old-conv';

      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'new-conv',
        messages: [],
        sessionId: null,
      });

      await controller.switchTo('new-conv');

      expect(deps.renderer.renderMessages).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(Function)
      );

      const greetingFn = (deps.renderer.renderMessages as jest.Mock).mock.calls[0][1];
      expect(greetingFn().length).toBeGreaterThan(0);
    });
  });

  describe('History Rendering', () => {
    let dropdown: any;

    beforeEach(() => {
      dropdown = createMockEl();
      deps.getHistoryDropdown = () => dropdown;
    });

    describe('updateHistoryDropdown with conversations', () => {
      it('should render conversation items when conversations exist', () => {
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'First Conversation', createdAt: 1000, lastActivityAt: 3000 },
          { id: 'conv-2', title: 'Second Conversation', createdAt: 2000, lastActivityAt: 2000 },
        ]);

        controller.updateHistoryDropdown();

        expect(dropdown.children.length).toBe(2);
        const list = dropdown.children[1];
        expect(list.hasClass('claudian-history-list')).toBe(true);
        expect(list.children.length).toBe(2);
      });

      it('should show "No conversations" when list is empty', () => {
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        expect(list.children[0].hasClass('claudian-history-empty')).toBe(true);
      });

      it('should sort conversations by lastActivityAt descending', () => {
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-old', title: 'Old', createdAt: 1000, lastActivityAt: 1000 },
          { id: 'conv-new', title: 'New', createdAt: 2000, lastActivityAt: 5000 },
          { id: 'conv-mid', title: 'Mid', createdAt: 3000, lastActivityAt: 3000 },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        const firstTitle = list.children[0].querySelector('.claudian-history-item-title');
        expect(firstTitle?.textContent).toBe('New');
      });

      it('uses the same activity ordering in the single-mode history surface', () => {
        const container = createMockEl();
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          {
            id: 'metadata-newer',
            title: 'Metadata newer',
            createdAt: 1,
            lastActivityAt: 100,
          },
          {
            id: 'response-newer',
            title: 'Response newer',
            createdAt: 2,
            lastActivityAt: 200,
          },
        ]);

        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
        });

        const titles = container.querySelectorAll('.claudian-history-item-title');
        expect(titles.map((title: { textContent: string }) => title.textContent)).toEqual([
          'Response newer',
          'Metadata newer',
        ]);
      });

      it('should mark current conversation as active', () => {
        deps.state.currentConversationId = 'conv-1';

        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Current', createdAt: 1000, lastActivityAt: 1000 },
          { id: 'conv-2', title: 'Other', createdAt: 2000, lastActivityAt: 2000 },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        const items = list.children;
        const activeItem = items.find((item: any) => item.hasClass('active'));
        expect(activeItem).toBeDefined();
      });

      it('should show loading indicator for pending title generation', () => {
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Generating...', createdAt: 1000, lastActivityAt: 1000, titleGenerationStatus: 'pending' },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        const item = list.children[0];
        const loadingEl = item.querySelector('.claudian-action-loading');
        expect(loadingEl).toBeTruthy();
      });

      it('should show regenerate button for failed title generation', () => {
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Fallback Title', createdAt: 1000, lastActivityAt: 1000, titleGenerationStatus: 'failed' },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        const item = list.children[0];
        const actions = item.querySelector('.claudian-history-item-actions');
        expect(actions).toBeTruthy();
        // regenerate button + rename button + delete button = 3 children
        expect(actions!.children.length).toBe(3);
      });

      it('removes the failed-title retry and invalidates its row when automatic titles are disabled', () => {
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Fallback', createdAt: 1000, lastActivityAt: 1000, titleGenerationStatus: 'failed' },
        ]);
        controller.updateHistoryDropdown();
        const row = () => dropdown.children[1].children[0];
        const before = row().getAttribute('data-history-render-key');
        const actions = () => row().querySelector('.claudian-history-item-actions')!.children.length;
        expect(actions()).toBe(3);
        deps.plugin.settings.enableAutoTitleGeneration = false;
        controller.updateHistoryDropdown();
        expect(actions()).toBe(2);
        expect(row().getAttribute('data-history-render-key')).not.toBe(before);
      });

      it('should not show select click handler on current conversation', () => {
        deps.state.currentConversationId = 'conv-1';

        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Current', createdAt: 1000, lastActivityAt: 1000 },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        const item = list.children[0];
        const content = item.querySelector('.claudian-history-item-content');
        const listeners = content?._eventListeners?.get('click');
        expect(listeners).toBeUndefined();
      });

      it('should attach select click handler on non-current conversations', () => {
        deps.state.currentConversationId = 'conv-1';

        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Current', createdAt: 1000, lastActivityAt: 2000 },
          { id: 'conv-2', title: 'Other', createdAt: 2000, lastActivityAt: 1000 },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        // conv-2 is the non-current one (sorted second by lastActivityAt)
        const otherItem = list.children[1];
        const content = otherItem.querySelector('.claudian-history-item-content');
        const listeners = content?._eventListeners?.get('click');
        expect(listeners).toBeDefined();
        expect(listeners!.length).toBe(1);
      });

      it('should not delete while streaming', async () => {
        deps.state.isStreaming = true;

        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Test', createdAt: 1000, lastActivityAt: 1000 },
        ]);

        controller.updateHistoryDropdown();

        const list = dropdown.children[1];
        const item = list.children[0];
        const deleteBtn = item.querySelector('.claudian-delete-btn');
        expect(deleteBtn).toBeTruthy();

        const clickHandlers = deleteBtn!._eventListeners?.get('click');
        expect(clickHandlers).toBeDefined();
        await clickHandlers![0]({ stopPropagation: jest.fn() });

        expect(deps.plugin.deleteConversation).not.toHaveBeenCalled();
      });
    });

    describe('renderHistoryDropdown', () => {
      it('offers Stop for running conversations even when no tab is open and waits before refreshing', async () => {
        const container = createMockEl();
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'background-1', title: 'Background', createdAt: 1000, lastActivityAt: 1000 },
        ]);
        let finish!: () => void;
        const stop = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
        const refresh = jest.fn();
        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
          getConversationStatus: () => ({ openState: 'closed', isRunning: true }),
          onStopConversation: stop,
          onRerender: refresh,
        });
        const button = container.querySelector('.claudian-stop-session-btn');
        expect(button).not.toBeNull();
        button!.click();
        expect(stop).toHaveBeenCalledWith('background-1');
        expect(refresh).not.toHaveBeenCalled();
        finish();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(refresh).toHaveBeenCalledTimes(1);
      });

      it('keeps the normal timestamp in the status slot for a running conversation', () => {
        const container = createMockEl();
        const lastActivityAt = Date.now() - 2 * 60 * 60 * 1000;
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'background-1', title: 'Background', createdAt: 1000, lastActivityAt },
        ]);

        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
          getConversationStatus: () => ({ openState: 'open', isRunning: true }),
          onStopConversation: jest.fn(),
          showOpenStateLabels: true,
        });

        const item = container.querySelector('.claudian-history-item');
        expect(item?.querySelector('.claudian-history-item-date')?.textContent)
          .toBe(controller.formatDate(lastActivityAt));
      });

      it('labels the conversation selector as Sessions', () => {
        const container = createMockEl();

        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
        });

        expect(container.children[0].children[0].textContent).toBe('Sessions');
      });

      it('should render history items to provided container', () => {
        const container = createMockEl();
        const onSelectConversation = jest.fn();

        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'conv-1', title: 'Test', createdAt: 1000, lastActivityAt: 1000 },
        ]);

        controller.renderHistoryDropdown(container, { onSelectConversation });

        expect(container.children.length).toBe(2); // header + list
      });

      it('shows one no-match state for a unified search across active and archived sessions', () => {
        const container = createMockEl();
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'active-1', title: 'Active chat', createdAt: 1000, lastActivityAt: 1000 },
          {
            id: 'archived-1',
            title: 'Archived chat',
            createdAt: 1000,
            lastActivityAt: 1000,
            isArchived: true,
          },
        ]);

        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
          searchQuery: '1w',
          sessionActionMode: 'mixed',
        });

        expect(container.querySelectorAll('.claudian-history-empty')).toHaveLength(1);
        expect(container.querySelector('.claudian-history-empty')?.textContent)
          .toBe('No matching sessions');
        expect(container.querySelector('.claudian-history-archive-control')).toBeNull();
      });

      it('searches active and archived sessions together with archive-specific actions', () => {
        const container = createMockEl();
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          { id: 'active-1', title: 'Release active', createdAt: 1000, lastActivityAt: 1000 },
          {
            id: 'archived-1',
            title: 'Release archived',
            createdAt: 1000,
            lastActivityAt: 900,
            isArchived: true,
          },
        ]);

        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
          searchQuery: 'release',
          sessionActionMode: 'mixed',
        });

        const historyItems = Array.from(
          container.querySelectorAll('.claudian-history-item') as NodeListOf<HTMLElement>,
        );
        const activeItem = historyItems.find(item => (
          item.getAttribute('data-conversation-id') === 'active-1'
        ))!;
        const archivedItem = historyItems.find(item => (
          item.getAttribute('data-conversation-id') === 'archived-1'
        ))!;
        expect(historyItems).toHaveLength(2);
        expect(activeItem.querySelector('.claudian-archive-btn')).not.toBeNull();
        expect(activeItem.querySelector('.claudian-restore-btn')).toBeNull();
        expect(archivedItem.querySelector('.claudian-restore-btn')).not.toBeNull();
        expect(archivedItem.querySelector('.claudian-delete-btn')).not.toBeNull();
        expect(activeItem.querySelector('.claudian-history-search-match')?.textContent)
          .toBe('Release');
        expect(archivedItem.querySelector('.claudian-history-search-match')?.textContent)
          .toBe('Release');
      });

      it('highlights search terms literally and case-insensitively in conversation titles', () => {
        const container = createMockEl();
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
          {
            id: 'conv-1',
            title: 'Fix [API] result',
            createdAt: 1000,
            lastActivityAt: 1000,
          },
        ]);

        controller.renderHistoryDropdown(container, {
          onSelectConversation: jest.fn(),
          searchQuery: '[api]',
          sessionActionMode: 'mixed',
        });

        const highlighted = container.querySelector('.claudian-history-search-match');
        expect(highlighted?.textContent).toBe('[API]');
      });

      it('loads the next page when the load-more button is inside a composed history surface', () => {
        const container = createMockEl();
        const conversations = Array.from({ length: 12 }, (_, index) => ({
          id: `conv-${index}`,
          title: `Conversation ${index}`,
          createdAt: index + 1,
          lastActivityAt: index + 1,
        }));
        (deps.plugin.getConversationList as jest.Mock).mockReturnValue(conversations);

        const options = {
          onSelectConversation: jest.fn(),
          onRerender: () => controller.renderHistoryDropdown(container, options),
          onBeforeRestoreListState: (target: HTMLElement) => {
            const list = target.querySelector<HTMLElement>('.claudian-history-list')!;
            list.createDiv({ cls: 'claudian-history-archive-control' });
          },
          pageSize: 10,
          preserveListState: true,
        };
        controller.renderHistoryDropdown(container, options);

        (container.querySelector('.claudian-history-load-more') as HTMLButtonElement).click();

        expect(container.querySelectorAll('.claudian-history-item')).toHaveLength(12);
        expect(container.querySelector('.claudian-history-load-more')).toBeNull();
      });







    });
  });

  describe('History Item Interactions', () => {
    let dropdown: any;

    beforeEach(() => {
      dropdown = createMockEl();
      deps.getHistoryDropdown = () => dropdown;
    });

    it('should switch conversation when clicking a non-current item content', async () => {
      deps.state.currentConversationId = 'conv-1';

      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Current', createdAt: 1000, lastActivityAt: 2000 },
        { id: 'conv-2', title: 'Other', createdAt: 2000, lastActivityAt: 1000 },
      ]);

      controller.updateHistoryDropdown();

      const list = dropdown.children[1];
      const otherItem = list.children[1];
      const content = otherItem.querySelector('.claudian-history-item-content');
      const clickHandlers = content?._eventListeners?.get('click');
      expect(clickHandlers).toBeDefined();

      await clickHandlers![0]({ stopPropagation: jest.fn() });
      await Promise.resolve();

      expect(deps.plugin.switchConversation).toHaveBeenCalledWith('conv-2');
    });

    it('should call regenerateTitle when clicking regenerate button on failed item', async () => {
      const mockTitleService = {
        generateTitle: jest.fn().mockResolvedValue(undefined),
        cancel: jest.fn(),
      };
      deps.getTitleGenerationService = () => mockTitleService as any;

      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Failed', createdAt: 1000, lastActivityAt: 1000, titleGenerationStatus: 'failed' },
      ]);

      controller.updateHistoryDropdown();

      const list = dropdown.children[1];
      const item = list.children[0];
      const actions = item.querySelector('.claudian-history-item-actions');
      // First child is the regenerate button
      const regenerateBtn = actions!.children[0];
      const clickHandlers = regenerateBtn._eventListeners?.get('click');
      expect(clickHandlers).toBeDefined();

      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'conv-1',
        title: 'Failed',
        messages: [{ role: 'user', content: 'Hello' }],
      });

      await clickHandlers![0]({ stopPropagation: jest.fn() });

      expect(deps.plugin.beginTitleGeneration).toHaveBeenCalledWith('conv-1', 'Failed');
    });

    it('should invoke rename handler when clicking rename button', () => {
      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Test Title', createdAt: 1000, lastActivityAt: 1000 },
      ]);

      controller.updateHistoryDropdown();

      const list = dropdown.children[1];
      const item = list.children[0];
      const actions = item.querySelector('.claudian-history-item-actions');
      expect(actions).toBeTruthy();
      // For non-failed items: rename is children[0], delete is children[1]
      const rBtn = actions!.children[0];
      expect(rBtn).toBeTruthy();
      const clickHandlers = rBtn._eventListeners?.get('click');
      expect(clickHandlers).toBeDefined();

      const mockInput = createMockEl();
      (mockInput as any).type = '';
      (mockInput as any).className = '';
      (mockInput as any).value = '';
      (mockInput as any).focus = jest.fn();
      (mockInput as any).select = jest.fn();

      const titleEl = item.querySelector('.claudian-history-item-title');
      if (titleEl) {
        (titleEl as any).replaceWith = jest.fn();
      }

      const origCreateEl = item.createEl;
      item.createEl = jest.fn().mockReturnValue(mockInput) as any;

      try {
        clickHandlers![0]({ stopPropagation: jest.fn() });

        expect(item.createEl).toHaveBeenCalledWith('input', {
          cls: 'claudian-rename-input',
          attr: { type: 'text', value: 'Test Title', 'aria-label': 'Conversation title' },
        });
        expect(titleEl!.replaceWith).toHaveBeenCalledWith(mockInput);
      } finally {
        item.createEl = origCreateEl;
      }
    });

    it('rerenders the owning session surface after inline rename', async () => {
      const container = createMockEl();
      const onRerender = jest.fn();
      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Old title', createdAt: 1000 },
      ]);

      controller.renderHistoryDropdown(container, {
        onSelectConversation: jest.fn(),
        onRerender,
      });

      const item = container.querySelector('.claudian-history-item')!;
      const title = item.querySelector('.claudian-history-item-title')!;
      title.replaceWith = jest.fn();
      item.querySelector('.claudian-history-item-actions')!.children[0].click();
      const input = item.querySelector('.claudian-rename-input')!;
      Object.defineProperty(input, 'isConnected', { value: true });
      input.value = 'New title';
      input.blur();
      await Promise.resolve();
      await Promise.resolve();

      expect(deps.plugin.renameConversation).toHaveBeenCalledWith('conv-1', 'New title');
      expect(onRerender).toHaveBeenCalledTimes(1);
    });

    it('does not persist an unchanged inline rename', async () => {
      const container = createMockEl();
      const onRerender = jest.fn();
      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Original title', createdAt: 1000 },
      ]);

      controller.renderHistoryDropdown(container, {
        onSelectConversation: jest.fn(),
        onRerender,
      });

      const item = container.querySelector('.claudian-history-item')!;
      const title = item.querySelector('.claudian-history-item-title')!;
      title.replaceWith = jest.fn();
      item.querySelector('.claudian-history-item-actions')!.children[0].click();
      const input = item.querySelector('.claudian-rename-input')!;
      Object.defineProperty(input, 'isConnected', { value: true });
      input.value = '  Original title  ';
      input.blur();
      await Promise.resolve();

      expect(deps.plugin.renameConversation).not.toHaveBeenCalled();
      expect(onRerender).toHaveBeenCalledTimes(1);
    });

    it('cancels the active inline rename without persisting the draft', async () => {
      const container = createMockEl();
      const onRerender = jest.fn();
      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Original title', createdAt: 1000 },
      ]);

      controller.renderHistoryDropdown(container, {
        onSelectConversation: jest.fn(),
        onRerender,
      });

      const item = container.querySelector('.claudian-history-item')!;
      const title = item.querySelector('.claudian-history-item-title')!;
      title.replaceWith = jest.fn();
      item.querySelector('.claudian-history-item-actions')!.children[0].click();
      const input = item.querySelector('.claudian-rename-input')!;
      Object.defineProperty(input, 'isConnected', { value: true });
      input.value = 'Unsaved title';

      expect(controller.cancelInlineRename()).toBe(true);
      await Promise.resolve();

      expect(input.value).toBe('Original title');
      expect(deps.plugin.renameConversation).not.toHaveBeenCalled();
      expect(onRerender).toHaveBeenCalledTimes(1);
      expect(controller.cancelInlineRename()).toBe(false);
    });

    it('confirms all versions and deletes descendants first without deleting manual forks', async () => {
      const row = (id: string, lastActivityAt: number, parent?: string, editTurn?: number) => ({
        id, title: id, createdAt: 1, lastActivityAt,
        origin: parent && { kind: 'fork', sourceConversationId: parent, editTurn },
      });
      const rows = [row('b', 4, 'a', 2), row('a', 2), row('c', 3, 'b', 3), row('manual', 1, 'a')];
      (deps.plugin.getConversationList as jest.Mock).mockImplementation(() => [...rows]);
      (deps.plugin.deleteConversation as jest.Mock).mockImplementation(async id => {
        rows.splice(rows.findIndex(row => row.id === id), 1);
      });
      controller.updateHistoryDropdown();
      const button = dropdown.children[1].children[0].querySelector('.claudian-delete-btn');
      const click = () => button._eventListeners.get('click')[0]({ stopPropagation: jest.fn() });
      (confirm as jest.Mock).mockResolvedValueOnce(false);
      click();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(deps.plugin.deleteConversation).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledWith(deps.plugin.app, expect.stringContaining('3'), expect.any(String), 'destructive');
      click();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect((deps.plugin.deleteConversation as jest.Mock).mock.calls).toEqual([['c'], ['b'], ['a']]);
      expect(rows.map(row => row.id)).toEqual(['manual']);
    });

    it('should delete conversation and reload active when deleting current conversation', async () => {
      deps.state.currentConversationId = 'conv-1';

      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Current', createdAt: 1000, lastActivityAt: 1000 },
      ]);

      controller.updateHistoryDropdown();

      const list = dropdown.children[1];
      const item = list.children[0];
      const deleteBtn = item.querySelector('.claudian-delete-btn');
      expect(deleteBtn).toBeTruthy();

      const clickHandlers = deleteBtn!._eventListeners?.get('click');
      expect(clickHandlers).toBeDefined();

      await clickHandlers![0]({ stopPropagation: jest.fn() });

      expect(deps.plugin.deleteConversation).toHaveBeenCalledWith('conv-1');
    });

    it('should delete non-current conversation without calling loadActive', async () => {
      deps.state.currentConversationId = 'conv-1';

      (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
        { id: 'conv-1', title: 'Current', createdAt: 1000, lastActivityAt: 2000 },
        { id: 'conv-2', title: 'Other', createdAt: 2000, lastActivityAt: 1000 },
      ]);

      controller.updateHistoryDropdown();

      const list = dropdown.children[1];
      const otherItem = list.children[1]; // conv-2
      const deleteBtn = otherItem.querySelector('.claudian-delete-btn');
      const clickHandlers = deleteBtn!._eventListeners?.get('click');

      await clickHandlers![0]({ stopPropagation: jest.fn() });

      expect(deps.plugin.deleteConversation).toHaveBeenCalledWith('conv-2');
      // Should not have called switchConversation (which is used in loadActive path)
      // The key check is that deleteConversation was called with conv-2
    });
  });

  describe('loadActive with greeting', () => {
    it('should show welcome and return early when no conversation exists', async () => {
      deps.state.currentConversationId = null;

      await controller.loadActive();

      const welcomeEl = deps.getWelcomeEl();
      expect(welcomeEl?.style.display).not.toBe('none');
    });
  });

  describe('Greeting Time Branches', () => {
    it.each([
      { name: 'morning (5-12)', hour: 9, day: 1, patterns: ['morning', 'Coffee'] },
      { name: 'afternoon (12-18)', hour: 14, day: 2, patterns: ['afternoon'] },
      { name: 'evening (18-22)', hour: 20, day: 3, patterns: ['evening', 'Evening', 'your day'] },
      { name: 'night owl (22+)', hour: 23, day: 4, patterns: ['night owl', 'Evening'] },
      { name: 'early morning night owl (0-4)', hour: 2, day: 0, patterns: ['night owl', 'Evening'] },
    ])('should include $name greetings', ({ hour, day, patterns }) => {
      jest.spyOn(Date.prototype, 'getHours').mockReturnValue(hour);
      jest.spyOn(Date.prototype, 'getDay').mockReturnValue(day);

      const greetings = new Set<string>();
      for (let i = 0; i < 50; i++) {
        jest.spyOn(Math, 'random').mockReturnValue(i / 50);
        greetings.add(controller.getGreeting());
      }

      const hasTimeBased = [...greetings].some(g =>
        patterns.some(p => g.includes(p))
      );
      expect(hasTimeBased).toBe(true);

      jest.restoreAllMocks();
    });
  });
});

describe('ConversationController - Callbacks', () => {
  it('should call onNewConversation callback', async () => {
    const onNewConversation = jest.fn();
    const deps = createMockDeps();
    const controller = new ConversationController(deps, { onNewConversation });

    await controller.createNew();

    expect(onNewConversation).toHaveBeenCalled();
  });

  it('should call onConversationSwitched callback', async () => {
    const deps = createMockDeps();
    const onConversationSwitched = jest.fn(() => {
      expect(deps.state.isSwitchingConversation).toBe(false);
    });
    deps.state.currentConversationId = 'old-conv';
    const controller = new ConversationController(deps, { onConversationSwitched });

    await controller.switchTo('new-conv');

    expect(onConversationSwitched).toHaveBeenCalled();
  });

  it('should call onConversationLoaded callback', async () => {
    const onConversationLoaded = jest.fn();
    const deps = createMockDeps();
    const controller = new ConversationController(deps, { onConversationLoaded });

    await controller.loadActive();

    expect(onConversationLoaded).toHaveBeenCalled();
  });
});

describe('ConversationController - Title Generation', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let mockTitleService: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockTitleService = {
      generateTitle: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn(),
    };
    deps = createMockDeps({
      getTitleGenerationService: () => mockTitleService,
    });
    controller = new ConversationController(deps);
  });

  describe('regenerateTitle', () => {
    it('should not regenerate if titleService is null', async () => {
      const depsNoService = createMockDeps({
        getTitleGenerationService: () => null,
      });
      const controllerNoService = new ConversationController(depsNoService);

      (depsNoService.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Old Title',
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Hi there!' },
        ],
      });

      await controllerNoService.regenerateTitle('conv-1');

      expect(depsNoService.plugin.updateConversation).not.toHaveBeenCalled();
    });

    it('should not regenerate if enableAutoTitleGeneration is false', async () => {
      deps.plugin.settings.enableAutoTitleGeneration = false;
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Old Title',
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Hi there!' },
        ],
      });

      await controller.regenerateTitle('conv-1');

      expect(mockTitleService.generateTitle).not.toHaveBeenCalled();
      expect(deps.plugin.updateConversation).not.toHaveBeenCalled();

      deps.plugin.settings.enableAutoTitleGeneration = true;
    });

    it('should not regenerate if conversation not found', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue(null);

      await controller.regenerateTitle('non-existent');

      expect(mockTitleService.generateTitle).not.toHaveBeenCalled();
    });

    it('should not regenerate if conversation has no messages', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Title',
        messages: [],
      });

      await controller.regenerateTitle('conv-1');

      expect(mockTitleService.generateTitle).not.toHaveBeenCalled();
    });

    it('should not regenerate if no user message found', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Title',
        messages: [
          { role: 'assistant', content: 'Hi' },
          { role: 'assistant', content: 'There' },
        ],
      });

      await controller.regenerateTitle('conv-1');

      expect(mockTitleService.generateTitle).not.toHaveBeenCalled();
    });

    it('should set pending status before generating', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Old Title',
        messages: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: 'Hi there!' },
        ],
      });

      await controller.regenerateTitle('conv-1');

      expect(deps.plugin.beginTitleGeneration).toHaveBeenCalledWith('conv-1', 'Old Title');
    });

    it('should call titleService.generateTitle with correct params', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Old Title',
        messages: [
          { role: 'user', content: 'Hello world', displayContent: 'Hello world!' },
          { role: 'assistant', content: 'Hi there!' },
        ],
      });

      await controller.regenerateTitle('conv-1');

      expect(mockTitleService.generateTitle).toHaveBeenCalledWith(
        'conv-1',
        'Hello world!', // Uses displayContent
        expect.any(Function)
      );
    });

    it('should regenerate title with only user message (no assistant yet)', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Old Title',
        messages: [{ role: 'user', content: 'Hello world' }],
      });

      await controller.regenerateTitle('conv-1');

      expect(mockTitleService.generateTitle).toHaveBeenCalledWith(
        'conv-1',
        'Hello world',
        expect.any(Function)
      );
    });

    it('should rename conversation with generated title', async () => {
      (deps.plugin.getConversationById as any) = jest.fn().mockResolvedValue({
        id: 'conv-1',
        title: 'Old Title',
        messages: [
          { role: 'user', content: 'Create a plan' },
          { role: 'assistant', content: 'Here is the plan...' },
        ],
      });

      mockTitleService.generateTitle.mockImplementation(
        async (convId: string, _user: string, callback: any) => {
          await callback(convId, { success: true, title: 'New Generated Title' });
        }
      );

      (deps.plugin.renameConversation as any) = jest.fn().mockResolvedValue(undefined);

      await controller.regenerateTitle('conv-1');

      expect(deps.plugin.completeTitleGeneration).toHaveBeenCalledWith('conv-1', expect.any(Symbol), 'New Generated Title');
    });
  });

  describe('generateFallbackTitle', () => {
    it.each([
      ['A'.repeat(49) + '😀tail', 'A'.repeat(49) + '...'],
      ['A'.repeat(48) + '😀tail', 'A'.repeat(48) + '😀...'],
      ['A'.repeat(48) + '😀', 'A'.repeat(48) + '😀'],
      ['A'.repeat(50), 'A'.repeat(50)],
      ['A'.repeat(49) + '中tail', 'A'.repeat(49) + '中...'],
      ['  ' + 'A'.repeat(49) + '😀tail? Another sentence', 'A'.repeat(49) + '...'],
    ])('preserves complete characters in the first-sentence budget (%#)', (input, expected) => {
      expect(controller.generateFallbackTitle(input)).toBe(expected);
    });

    it.each([
      ['.NET dependency injection  \nMore details', '.NET dependency injection'],
      ['...explain this error', '...explain this error'],
      ['? Why does this happen', '? Why does this happen'],
      ['\r\n  First line\rSecond line', 'First line'],
      ['\n\n First sentence! More details', 'First sentence'],
      ['   \n  ', ''],
    ])('uses the first nonblank line when punctuation would leave the title empty (%#)', (input, expected) => {
      expect(controller.generateFallbackTitle(input)).toBe(expected);
    });

    it('should generate title from first sentence', () => {
      const title = controller.generateFallbackTitle('How do I set up React? I need help.');

      expect(title).toBe('How do I set up React');
    });

    it('should truncate long titles to 50 chars', () => {
      const longMessage = 'A'.repeat(100);
      const title = controller.generateFallbackTitle(longMessage);

      expect(title.length).toBeLessThanOrEqual(53); // 50 + '...'
      expect(title).toContain('...');
    });

    it('should handle messages with no sentence breaks', () => {
      const title = controller.generateFallbackTitle('Hello world');

      expect(title).toBe('Hello world');
    });
  });
});

describe('ConversationController - MCP Server Persistence', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let mockMcpServerSelector: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockMcpServerSelector = {
      clearEnabled: jest.fn(),
      getEnabledServers: jest.fn().mockReturnValue(new Set(['mcp-server-1', 'mcp-server-2'])),
      setEnabledServers: jest.fn(),
    };
    deps = createMockDeps({
      getMcpServerSelector: () => mockMcpServerSelector,
    });
    controller = new ConversationController(deps);
  });

  describe('save', () => {
    it('should save enabled MCP servers to conversation', async () => {
      deps.state.currentConversationId = 'conv-1';

      await controller.save();

      expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({
          enabledMcpServers: ['mcp-server-1', 'mcp-server-2'],
        }),
      );
    });

    it('should save undefined when no MCP servers enabled', async () => {
      mockMcpServerSelector.getEnabledServers.mockReturnValue(new Set());
      deps.state.currentConversationId = 'conv-1';

      await controller.save();

      expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
        'conv-1',
        expect.objectContaining({
          enabledMcpServers: undefined,
        }),
      );
    });
  });

  describe('loadActive', () => {
    it('should restore enabled MCP servers from conversation', async () => {
      deps.state.currentConversationId = 'conv-1';
      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'conv-1',
        messages: [],
        sessionId: null,
        enabledMcpServers: ['restored-server-1', 'restored-server-2'],
      });

      await controller.loadActive();

      expect(mockMcpServerSelector.setEnabledServers).toHaveBeenCalledWith([
        'restored-server-1',
        'restored-server-2',
      ]);
    });

    it('should clear MCP servers when conversation has none', async () => {
      deps.state.currentConversationId = 'conv-1';
      (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
        id: 'conv-1',
        messages: [],
        sessionId: null,
        enabledMcpServers: undefined,
      });

      await controller.loadActive();

      expect(mockMcpServerSelector.clearEnabled).toHaveBeenCalled();
    });
  });

  describe('switchTo', () => {
    it('should restore enabled MCP servers when switching conversations', async () => {
      deps.state.currentConversationId = 'old-conv';
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'new-conv',
        providerId: 'claude',
        messages: [],
        sessionId: null,
        enabledMcpServers: ['switched-server'],
      });

      await controller.switchTo('new-conv');

      expect(mockMcpServerSelector.setEnabledServers).toHaveBeenCalledWith(['switched-server']);
    });

    it('should clear MCP servers when switching to conversation with no servers', async () => {
      deps.state.currentConversationId = 'old-conv';
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'new-conv',
        providerId: 'claude',
        messages: [],
        sessionId: null,
        enabledMcpServers: undefined,
      });

      await controller.switchTo('new-conv');

      expect(mockMcpServerSelector.clearEnabled).toHaveBeenCalled();
    });

    it('should ensure the tab service matches the switched conversation provider', async () => {
      const ensureExecutionForConversation = jest.fn().mockResolvedValue(undefined);
      const switchedConversation = {
        id: 'new-conv',
        providerId: 'codex',
        title: 'Codex Conversation',
        messages: [],
        sessionId: null,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      };

      deps = createMockDeps({
        ensureExecutionForConversation,
        plugin: {
          ...createMockDeps().plugin,
          switchConversation: jest.fn().mockResolvedValue(switchedConversation),
        } as any,
      });
      controller = new ConversationController(deps);
      deps.state.currentConversationId = 'old-conv';

      await controller.switchTo('new-conv');

      expect(ensureExecutionForConversation).toHaveBeenCalledWith(switchedConversation);
    });

    it('should restore the conversation before provider binding cleanup completes', async () => {
      let startBinding!: () => void;
      let finishBinding!: () => void;
      const bindingStarted = new Promise<void>((resolve) => {
        startBinding = resolve;
      });
      const bindingPending = new Promise<void>((resolve) => {
        finishBinding = resolve;
      });
      const switchedConversation = {
        id: 'new-conv',
        providerId: 'codex',
        messages: [{ id: 'message-1', role: 'user', content: 'Hello', timestamp: 1 }],
        sessionId: null,
      };

      deps = createMockDeps({
        ensureExecutionForConversation: () => {
          startBinding();
          return bindingPending;
        },
        plugin: {
          ...createMockDeps().plugin,
          switchConversation: jest.fn().mockResolvedValue(switchedConversation),
        } as any,
      });
      controller = new ConversationController(deps);
      deps.state.currentConversationId = 'old-conv';
      const historyDropdown = deps.getHistoryDropdown!()!;
      historyDropdown.addClass('visible');

      const switching = controller.switchTo('new-conv');
      await bindingStarted;

      expect(deps.state.currentConversationId).toBe('new-conv');
      expect(deps.state.messages).toEqual(switchedConversation.messages);
      expect(historyDropdown.hasClass('visible')).toBe(false);

      finishBinding();
      await switching;
    });
  });

  describe('createNew', () => {
    it('should clear enabled MCP servers for new conversation', async () => {
      await controller.createNew();

      expect(mockMcpServerSelector.clearEnabled).toHaveBeenCalled();
    });
  });
});

describe('ConversationController - Race Condition Guards', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;

  beforeEach(() => {
    jest.clearAllMocks();
    deps = createMockDeps();
    controller = new ConversationController(deps);
  });

  describe('createNew guards', () => {
    it('should not create when isCreatingConversation is already true', async () => {
      deps.state.isCreatingConversation = true;

      await controller.createNew();

      expect(deps.plugin.createConversation).not.toHaveBeenCalled();
      expect(deps.plugin.switchConversation).not.toHaveBeenCalled();
    });

    it('should not create when isSwitchingConversation is true', async () => {
      deps.state.isSwitchingConversation = true;

      await controller.createNew();

      expect(deps.plugin.createConversation).not.toHaveBeenCalled();
    });

    it('should reset even when streaming if force is true', async () => {
      deps.state.isStreaming = true;
      deps.state.cancelRequested = false;
      deps.state.currentConversationId = 'active-conversation';
      deps.state.messages = [
        { id: 'message-1', role: 'user', content: 'Working', timestamp: 1 },
      ];
      const initialGeneration = deps.state.streamGeneration;

      await controller.createNew({ force: true });

      expect(deps.state.isStreaming).toBe(false);
      expect(deps.state.cancelRequested).toBe(true);
      expect(deps.state.streamGeneration).toBe(initialGeneration + 1);
      expect(deps.state.currentConversationId).toBeNull();
      expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
        'active-conversation',
        expect.objectContaining({ lastActivityAt: expect.any(Number) }),
      );
    });

    it('should set and reset isCreatingConversation flag during entry point reset', async () => {
      // Entry point model: createNew() just resets state, doesn't create conversation
      // But isCreatingConversation flag should still be set during the reset
      let flagDuringExecution = false;

      deps.state.clearMessages = jest.fn(() => {
        flagDuringExecution = deps.state.isCreatingConversation;
      });

      await controller.createNew();

      expect(flagDuringExecution).toBe(true);
      expect(deps.state.isCreatingConversation).toBe(false);
    });
  });

  describe('switchTo guards', () => {
    it('should not switch when isSwitchingConversation is already true', async () => {
      deps.state.currentConversationId = 'old-conv';
      deps.state.isSwitchingConversation = true;

      await controller.switchTo('new-conv');

      expect(deps.plugin.switchConversation).not.toHaveBeenCalled();
    });

    it('should not switch when isCreatingConversation is true', async () => {
      deps.state.currentConversationId = 'old-conv';
      deps.state.isCreatingConversation = true;

      await controller.switchTo('new-conv');

      expect(deps.plugin.switchConversation).not.toHaveBeenCalled();
    });

    it('should reset isSwitchingConversation flag even on error', async () => {
      deps.state.currentConversationId = 'old-conv';
      (deps.plugin.switchConversation as jest.Mock).mockRejectedValue(new Error('Switch failed'));

      await expect(controller.switchTo('new-conv')).rejects.toThrow('Switch failed');

      expect(deps.state.isSwitchingConversation).toBe(false);
    });

    it('should reset isSwitchingConversation flag when conversation not found', async () => {
      deps.state.currentConversationId = 'old-conv';
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue(null);

      await controller.switchTo('non-existent');

      expect(deps.state.isSwitchingConversation).toBe(false);
    });

    it('should set isSwitchingConversation flag during switch', async () => {
      deps.state.currentConversationId = 'old-conv';
      let flagDuringSwitch = false;
      (deps.plugin.switchConversation as jest.Mock).mockImplementation(async () => {
        flagDuringSwitch = deps.state.isSwitchingConversation;
        return {
          id: 'new-conv',
          title: 'New Conversation',
          messages: [],
          sessionId: null,
          createdAt: Date.now(),
          lastActivityAt: Date.now(),
        };
      });

      await controller.switchTo('new-conv');

      expect(flagDuringSwitch).toBe(true);
      expect(deps.state.isSwitchingConversation).toBe(false);
    });
  });

  describe('mutual exclusion', () => {
    it('should prevent createNew during switchTo', async () => {
      deps.state.currentConversationId = 'old-conv';

      // Simulate switchTo in progress
      let switchPromiseResolve: () => void;
      const switchPromise = new Promise<void>((resolve) => {
        switchPromiseResolve = resolve;
      });

      (deps.plugin.switchConversation as jest.Mock).mockImplementation(async () => {
        // During switch, try to createNew
        const createPromise = controller.createNew();

        // createNew should be blocked because isSwitchingConversation is true
        expect(deps.plugin.createConversation).not.toHaveBeenCalled();

        switchPromiseResolve!();
        await createPromise;

        return {
          id: 'new-conv',
          messages: [],
          sessionId: null,
        };
      });

      await controller.switchTo('new-conv');
      await switchPromise;

      expect(deps.plugin.createConversation).not.toHaveBeenCalled();
    });
  });
});

describe('ConversationController - Persistent External Context Paths', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let mockExternalContextSelector: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockExternalContextSelector = {
      getExternalContexts: jest.fn().mockReturnValue([]),
      setExternalContexts: jest.fn(),
      clearExternalContexts: jest.fn(),
    };
    deps = createMockDeps({
      getExternalContextSelector: () => mockExternalContextSelector,
    });
    (deps.plugin.settings as any).persistentExternalContextPaths = ['/persistent/path/a', '/persistent/path/b'];
    controller = new ConversationController(deps);
  });

  describe('createNew', () => {
    it('should call clearExternalContexts with persistent paths from settings', async () => {
      await controller.createNew();

      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith(
        ['/persistent/path/a', '/persistent/path/b']
      );
    });

    it('should call clearExternalContexts with empty array if no persistent paths', async () => {
      (deps.plugin.settings as any).persistentExternalContextPaths = undefined;

      await controller.createNew();

      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith([]);
    });
  });

  describe('loadActive', () => {
    it('should use persistent paths for new conversation (no existing conversation)', async () => {
      deps.state.currentConversationId = null;

      await controller.loadActive();

      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith(
        ['/persistent/path/a', '/persistent/path/b']
      );
    });

    it('should use persistent paths for empty conversation (msg=0)', async () => {
      deps.state.currentConversationId = 'existing-conv';
      deps.plugin.getConversationById = jest.fn().mockResolvedValue({
        id: 'existing-conv',
        messages: [],
        sessionId: null,
      });

      await controller.loadActive();

      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith(
        ['/persistent/path/a', '/persistent/path/b']
      );
    });

    it('should restore saved paths for conversation with messages (msg>0)', async () => {
      deps.state.currentConversationId = 'existing-conv';
      deps.plugin.getConversationById = jest.fn().mockResolvedValue({
        id: 'existing-conv',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        externalContextPaths: ['/saved/path'],
      });

      await controller.loadActive();

      expect(mockExternalContextSelector.setExternalContexts).toHaveBeenCalledWith(['/saved/path']);
      expect(mockExternalContextSelector.clearExternalContexts).not.toHaveBeenCalled();
    });

    it('should restore empty paths for conversation with messages but no saved paths', async () => {
      deps.state.currentConversationId = 'existing-conv';
      deps.plugin.getConversationById = jest.fn().mockResolvedValue({
        id: 'existing-conv',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        externalContextPaths: undefined,
      });

      await controller.loadActive();

      expect(mockExternalContextSelector.setExternalContexts).toHaveBeenCalledWith([]);
    });
  });

  describe('switchTo', () => {
    beforeEach(() => {
      deps.state.currentConversationId = 'old-conv';
    });

    it('should use persistent paths when switching to empty conversation (msg=0)', async () => {
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'empty-conv',
        messages: [],
        sessionId: null,
        externalContextPaths: ['/old/saved/path'],
      });

      await controller.switchTo('empty-conv');

      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith(
        ['/persistent/path/a', '/persistent/path/b']
      );
      expect(mockExternalContextSelector.setExternalContexts).not.toHaveBeenCalled();
    });

    it('should restore saved paths when switching to conversation with messages', async () => {
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'conv-with-messages',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        externalContextPaths: ['/saved/path/from/session'],
      });

      await controller.switchTo('conv-with-messages');

      expect(mockExternalContextSelector.setExternalContexts).toHaveBeenCalledWith(
        ['/saved/path/from/session']
      );
      expect(mockExternalContextSelector.clearExternalContexts).not.toHaveBeenCalled();
    });

    it('should restore empty array for conversation with messages but no saved paths', async () => {
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'conv-with-messages',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        externalContextPaths: undefined,
      });

      await controller.switchTo('conv-with-messages');

      expect(mockExternalContextSelector.setExternalContexts).toHaveBeenCalledWith([]);
    });
  });

  describe('Scenario: Adding persistent paths across sessions', () => {
    it('should show all persistent paths when returning to empty session', async () => {
      // Scenario:
      // 1. User is in session 0 (empty), adds path A as persistent
      // 2. User switches to session 1 (with messages), adds path B as persistent
      // 3. User returns to session 0 (empty) - should see both A and B

      // Step 1: Session 0 is empty, persistent paths = [A]
      (deps.plugin.settings as any).persistentExternalContextPaths = ['/path/a'];
      deps.state.currentConversationId = null;
      await controller.loadActive();

      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith(['/path/a']);

      // Step 2: User switches to session 1 and adds path B, settings now have [A, B]
      deps.state.currentConversationId = 'session-0'; // Currently in session 0
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'session-1',
        messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
        sessionId: null,
        externalContextPaths: [],
      });
      await controller.switchTo('session-1');

      // User adds path B in session 1, settings now have [A, B]
      (deps.plugin.settings as any).persistentExternalContextPaths = ['/path/a', '/path/b'];

      // Step 3: User returns to session 0 (empty)
      (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
        id: 'session-0',
        messages: [], // Empty session
        sessionId: null,
        externalContextPaths: ['/path/a'], // Only had A when originally created
      });

      jest.clearAllMocks();
      await controller.switchTo('session-0');

      // Should get BOTH paths because session is empty (msg=0)
      expect(mockExternalContextSelector.clearExternalContexts).toHaveBeenCalledWith(
        ['/path/a', '/path/b']
      );
    });
  });
});

describe('ConversationController - restoreExternalContextPaths null selector', () => {
  it('should return early when external context selector is null', async () => {
    const deps = createMockDeps({
      getExternalContextSelector: () => null,
    });
    const controller = new ConversationController(deps);

    deps.state.currentConversationId = 'old-conv';
    (deps.plugin.switchConversation as jest.Mock).mockResolvedValue({
      id: 'new-conv',
      messages: [{ id: '1', role: 'user', content: 'test', timestamp: Date.now() }],
      sessionId: null,
      externalContextPaths: ['/some/path'],
    });

    // Should not throw even though selector is null
    await expect(controller.switchTo('new-conv')).resolves.not.toThrow();
  });
});

describe('ConversationController - regenerateTitle callback branches', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let mockTitleService: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockTitleService = {
      generateTitle: jest.fn().mockResolvedValue(undefined),
      cancel: jest.fn(),
    };
    deps = createMockDeps({
      getTitleGenerationService: () => mockTitleService,
    });
    controller = new ConversationController(deps);
  });

  it('should mark as failed when generation fails and user has not renamed', async () => {
    (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
      id: 'conv-1',
      title: 'Original Title',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi!' },
      ],
    });

    mockTitleService.generateTitle.mockImplementation(
      async (_convId: string, _user: string, callback: any) => {
        // On callback, getConversationById returns same title (user didn't rename)
        (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
          id: 'conv-1',
          title: 'Original Title',
          messages: [],
        });
        await callback('conv-1', { success: false, title: '' });
      }
    );

    await controller.regenerateTitle('conv-1');

    expect(deps.plugin.renameConversation).not.toHaveBeenCalled();
    expect(deps.plugin.completeTitleGeneration).toHaveBeenCalledWith('conv-1', expect.any(Symbol), null);
  });

  it('should clear status when user manually renamed during generation', async () => {
    (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
      id: 'conv-1',
      title: 'Original Title',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi!' },
      ],
    });

    (deps.plugin.completeTitleGeneration as jest.Mock).mockResolvedValue(false);
    mockTitleService.generateTitle.mockImplementation(
      async (_convId: string, _user: string, callback: any) => {
        await callback('conv-1', { success: true, title: 'AI Generated Title' });
      }
    );

    await controller.regenerateTitle('conv-1');
    expect(deps.plugin.renameConversation).not.toHaveBeenCalled();
    expect(deps.plugin.updateConversation).not.toHaveBeenCalled();
    expect(deps.plugin.completeTitleGeneration).toHaveBeenCalledTimes(1);
    expect(deps.plugin.getConversationById).toHaveBeenCalledTimes(1);
  });

  it('should not apply title when conversation no longer exists during callback', async () => {
    (deps.plugin.getConversationById as jest.Mock).mockResolvedValue({
      id: 'conv-1',
      title: 'Original Title',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi!' },
      ],
    });

    // Simulate callback where conversation was deleted
    mockTitleService.generateTitle.mockImplementation(
      async (_convId: string, _user: string, callback: any) => {
        (deps.plugin.completeTitleGeneration as jest.Mock).mockResolvedValue(false);
        await callback('conv-1', { success: true, title: 'New Title' });
      }
    );

    await controller.regenerateTitle('conv-1');

    expect(deps.plugin.renameConversation).not.toHaveBeenCalled();
  });
});

describe('ConversationController - Rewind', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let mockCoordinator: any;

  beforeEach(() => {
    jest.clearAllMocks();
    mockCoordinator = {
      previewRewind: jest.fn().mockResolvedValue({ canRewind: true }),
      rewind: jest.fn().mockResolvedValue({ canRewind: true, filesChanged: ['a.ts'] }),
    };
    deps = createMockDeps({
      getExecutionCoordinator: () => mockCoordinator,
    });
    controller = new ConversationController(deps);
  });

  it('preserves the active edit when rewind would replace its composer', async () => {
    Object.assign(deps, { isEditingPrompt: () => true });
    deps.state.currentConversationId = 'a';
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'old', timestamp: 1, userMessageId: 'user' },
      { id: 'm2', role: 'assistant', content: 'reply', timestamp: 2, assistantMessageId: 'reply' },
    ];
    await controller.rewind('m1', 'conversation');
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(deps.state.messages).toHaveLength(2);
  });

  it.each(['a', 'b'])('protects shared turns on %s but allows rewinding a later reply', async id => {
    deps.state.currentConversationId = id;
    (deps.plugin.getConversationList as jest.Mock).mockReturnValue([
      { id: 'a' },
      { id: 'b', origin: { kind: 'fork', sourceConversationId: 'a', editTurn: 2 } },
    ]);
    deps.state.messages = [1, 2, 3].flatMap(turn => [
      { id: 'u' + turn, role: 'user' as const, content: 'old', timestamp: turn, userMessageId: 'user' + turn },
      { id: 'a' + turn, role: 'assistant' as const, content: 'reply', timestamp: turn, assistantMessageId: 'reply' + turn },
    ]);
    await controller.rewind('u1', 'conversation');
    await controller.rewind('u2', 'conversation');
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    await controller.rewind('u3', 'conversation');
    expect(mockCoordinator.rewind).toHaveBeenCalledTimes(1);
    expect(deps.state.messages).toHaveLength(4);
  });

  it('should find prev/response assistants with bounded scan (skipping non-uuid messages)', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'assistant', content: 'boundary', timestamp: 2 }, // No uuid
      { id: 'm3', role: 'user', content: 'test', timestamp: 3, userMessageId: 'user-uuid' },
      { id: 'm4', role: 'assistant', content: 'boundary2', timestamp: 4 }, // No uuid
      { id: 'm5', role: 'assistant', content: 'resp', timestamp: 5, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m3');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
  });

  it('should initialize a cold conversation execution before previewing rewind', async () => {
    let coordinator: typeof mockCoordinator | null = null;
    const ensureExecutionInitialized = jest.fn().mockImplementation(async () => {
      coordinator = mockCoordinator;
      return true;
    });
    deps = createMockDeps({
      getExecutionCoordinator: () => coordinator,
      ensureExecutionInitialized,
    });
    controller = new ConversationController(deps);
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2');

    expect(ensureExecutionInitialized).toHaveBeenCalledTimes(1);
    expect(mockCoordinator.previewRewind).toHaveBeenCalledWith(
      'user-uuid',
      'prev-a',
      'code-and-conversation',
    );
    expect(mockCoordinator.rewind).toHaveBeenCalled();
  });

  it('should reject a second rewind while the first preview is pending', async () => {
    const previewResolvers: Array<(value: { canRewind: true }) => void> = [];
    mockCoordinator.previewRewind = jest.fn().mockImplementation(() => (
      new Promise(resolve => { previewResolvers.push(resolve); })
    ));
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    const firstRewind = controller.rewind('m2');
    await Promise.resolve();
    const secondRewind = controller.rewind('m2');
    await Promise.resolve();
    const previewCallCountBeforeResolution = mockCoordinator.previewRewind.mock.calls.length;
    previewResolvers.forEach(resolve => resolve({ canRewind: true }));
    await Promise.all([firstRewind, secondRewind]);

    expect(previewCallCountBeforeResolution).toBe(1);
    expect(mockCoordinator.rewind).toHaveBeenCalledTimes(1);
    expect(mockNotice).toHaveBeenCalledWith(expect.stringContaining('rewind to finish'));
  });

  it('should show Notice when message ID not found', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];

    await controller.rewind('nonexistent');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should show Notice when streaming', async () => {
    deps.state.isStreaming = true;
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should show Notice when user message has no userMessageId', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2 }, // No userMessageId
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it('should allow rewind when no previous assistant with uuid exists', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'test', timestamp: 1, userMessageId: 'u1' },
      { id: 'm2', role: 'assistant', content: '', timestamp: 2, assistantMessageId: 'a1' },
    ];

    await controller.rewind('m1');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('u1', undefined, 'code-and-conversation');
  });

  it('should show Notice when no response assistant with uuid exists', async () => {
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
    ];

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
  });

  it.each([
    { role: 'assistant', content: '' },
    { role: 'user', content: '[Request interrupted by user]' },
  ] as const)('restores an interrupted prompt followed by a $role marker without a reply ID', async marker => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'previous', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'previous-reply' },
      { id: 'prompt', role: 'user', content: 'Please revise the note.', timestamp: 2, userMessageId: 'native-prompt' },
      { ...marker, id: 'interruption', timestamp: 3, isInterrupt: true },
    ];

    await controller.rewind('prompt');

    expect(mockCoordinator.previewRewind).toHaveBeenCalledWith('native-prompt', 'previous-reply', 'code-and-conversation');
    expect(mockCoordinator.rewind).toHaveBeenCalledWith('native-prompt', 'previous-reply', 'code-and-conversation');
    expect(deps.getInputEl().value).toBe('Please revise the note.');
    expect(deps.state.messages.map(message => message.id)).toEqual(['previous']);
  });

  it('should show i18n Notice on coordinator rewind exception', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    mockCoordinator.rewind.mockRejectedValue(new Error('Coordinator error'));

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    const msg = mockNotice.mock.calls[0][0] as string;
    expect(msg).toContain('Coordinator error');
    expect(deps.state.isRewinding).toBe(false);
  });

  it('should show i18n Notice when canRewind is false', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    mockCoordinator.rewind.mockResolvedValue({ canRewind: false, error: 'No checkpoints' });

    await controller.rewind('m2');

    expect(mockNotice).toHaveBeenCalled();
    const msg = mockNotice.mock.calls[0][0] as string;
    expect(msg).toContain('No checkpoints');
  });

  it.each(['native-stop-marker', null])('persists the provider rewind checkpoint %s', async checkpoint => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'previous', role: 'assistant', content: 'Older reply', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'target', role: 'user', content: 'Try this again', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'reply', role: 'assistant', content: 'Reply', timestamp: 3, assistantMessageId: 'reply-a' },
    ];
    mockCoordinator.rewind.mockResolvedValue({
      canRewind: true,
      sessionStrategy: 'checkpoint-resume',
      resumeAtMessageId: checkpoint,
    });

    await controller.rewind('target');

    expect(deps.plugin.updateConversation).toHaveBeenCalledWith('conv-1', expect.objectContaining({
      resumeAtMessageId: checkpoint ?? undefined,
      ...(checkpoint === null ? { sessionId: null } : {}),
    }));
  });

  it.each(['accepted', 'declined', 'background work'])('settles an unanswered prompt with %s', async scenario => {
    const canRewind = scenario === 'accepted';
    deps.state.currentConversationId = 'conv-1';
    const previous = { id: 'previous', role: 'assistant' as const, content: 'Older reply', timestamp: 1 };
    const prompt = { id: 'target', role: 'user' as const, content: 'Please retry', timestamp: 2, userMessageId: 'user-uuid' };
    const interrupted = { id: 'reply', role: 'assistant' as const, content: '', timestamp: 3, isInterrupt: true };
    deps.state.messages = [previous, prompt, interrupted];
    mockCoordinator.getBackgroundTasks = () => scenario === 'background work' ? [{ id: 'running-task' }] : [];
    mockCoordinator.rewind.mockResolvedValue({ canRewind, sessionStrategy: 'checkpoint-resume', resumeAtMessageId: 'native-parent' });
    const restore = jest.fn();

    await expect(controller.withdrawStoppedPrompt(prompt, restore)).resolves.toBe(canRewind);

    const expectedRewindCalls = scenario === 'background work' ? [] : [['user-uuid', undefined, 'conversation', { automaticWithdrawal: true }]];
    const checkpoint = expect.objectContaining({ resumeAtMessageId: 'native-parent' });
    expect(mockCoordinator.rewind.mock.calls).toEqual(expectedRewindCalls);
    expect(restore).toHaveBeenCalledTimes(canRewind ? 1 : 0);
    expect(deps.state.messages).toEqual(canRewind ? [previous] : [previous, prompt, interrupted]);
    expect(jest.mocked(deps.plugin.updateConversation).mock.calls).toEqual(canRewind ? [['conv-1', checkpoint]] : []);
    expect(deps.state.isRewinding).toBe(false);
  });

  it('should truncateAt, save with resumeAtMessageId, and renderMessages on success', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.usage = { inputTokens: 100, outputTokens: 50 } as any;
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    const truncateSpy = jest.spyOn(deps.state, 'truncateAt');

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
    expect(truncateSpy).toHaveBeenCalledWith('m2');
    expect(deps.state.usage).toBeNull();
    expect(deps.renderer.renderMessages).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Function)
    );
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ resumeAtMessageId: 'prev-a' })
    );

    // Should populate input with rewound message content
    const inputEl = deps.getInputEl();
    expect(inputEl.value).toBe('test');
    expect(inputEl.focus).toHaveBeenCalled();

    // Should show success notice with file count
    const noticeMsg = mockNotice.mock.calls[0][0] as string;
    expect(noticeMsg).toContain('1');

    truncateSpy.mockRestore();
  });

  it('restores the rewound text, images and attached note references without reattaching its focused note', async () => {
    const restoreMessageToComposer = jest.fn();
    deps = createMockDeps({
      getExecutionCoordinator: () => mockCoordinator,
      restoreMessageToComposer,
    });
    controller = new ConversationController(deps);
    const images = [{ id: 'image-1', name: 'reference.png' }];
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      {
        content: '',
        displayContent: 'restore this prompt',
        id: 'm2',
        images: images as any,
        executionInput: {
          schemaVersion: 1,
          canonicalText: 'restore this prompt',
          context: { currentNote: { path: 'Old focus.md' }, contextFiles: ['Old focus.md', 'Notes/Reference.md'] },
        },
        role: 'user',
        timestamp: 2,
        userMessageId: 'user-uuid',
      },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2');

    expect(restoreMessageToComposer).toHaveBeenCalledWith({
      content: 'restore this prompt',
      images,
      contextFiles: ['Notes/Reference.md'],
    });
  });

  it('should rewind to before the first user message and clear provider session state', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'first prompt', timestamp: 1, userMessageId: 'user-uuid' },
      { id: 'm2', role: 'assistant', content: 'resp', timestamp: 2, assistantMessageId: 'resp-a' },
    ];
    (deps.plugin.getConversationSync as jest.Mock).mockReturnValue({
      id: 'conv-1',
      providerId: 'claude',
      sessionId: 'old-session',
      providerState: { providerSessionId: 'old-session' },
      messages: deps.state.messages,
    });

    await controller.rewind('m1');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', undefined, 'code-and-conversation');
    expect(deps.state.messages).toEqual([]);
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({
        messages: [],
        sessionId: null,
        providerState: undefined,
        resumeAtMessageId: undefined,
      })
    );
    expect(deps.getInputEl().value).toBe('first prompt');
  });

  it('should pass conversation-only mode and keep file changes', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2', 'conversation');

    expect(confirm).toHaveBeenCalledWith(
      deps.plugin.app,
      'Rewind conversation to this point? File changes will be kept.',
      'Rewind',
      'destructive',
    );
    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'conversation');
    expect(deps.plugin.updateConversation).toHaveBeenCalledWith(
      'conv-1',
      expect.objectContaining({ resumeAtMessageId: 'prev-a' })
    );
    const noticeMsg = mockNotice.mock.calls[0][0] as string;
    expect(noticeMsg).toBe('Rewound conversation; file changes kept');
  });

  it('should warn that file rewind is destructive', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    await controller.rewind('m2');

    expect(confirm).toHaveBeenCalledWith(
      deps.plugin.app,
      expect.stringContaining('cannot be undone'),
      'Rewind',
      'destructive',
    );
    expect((confirm as jest.Mock).mock.calls[0][1]).not.toContain('does not affect');
  });

  it('should preview file rewind and surface provider conflicts before confirmation', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];
    mockCoordinator.previewRewind = jest.fn().mockResolvedValue({
      canRewind: true,
      conflicts: [{ conflictType: 'modified_externally', path: 'notes/conflicted.md' }],
      filesChanged: ['notes/conflicted.md'],
    });

    await controller.rewind('m2');

    expect(mockCoordinator.previewRewind).toHaveBeenCalledWith(
      'user-uuid',
      'prev-a',
      'code-and-conversation',
    );
    expect(confirm).toHaveBeenCalledWith(
      deps.plugin.app,
      expect.stringContaining('notes/conflicted.md'),
      'Rewind',
      'destructive',
    );
    expect((confirm as jest.Mock).mock.calls[0][1]).toContain('overwritten');
    expect(mockCoordinator.rewind).toHaveBeenCalled();
  });

  it('should abort when provider rewind preview rejects the checkpoint', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];
    mockCoordinator.previewRewind = jest.fn().mockResolvedValue({
      canRewind: false,
      error: 'Checkpoint is no longer available',
    });

    await controller.rewind('m2');

    expect(confirm).not.toHaveBeenCalled();
    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(mockNotice).toHaveBeenCalledWith(expect.stringContaining('Checkpoint is no longer available'));
  });

  it('should leave provider-native session persistence to the coordinator', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'user', content: 'first prompt', timestamp: 1, userMessageId: 'user-uuid' },
      { id: 'm2', role: 'assistant', content: 'resp', timestamp: 2, assistantMessageId: 'resp-a' },
    ];
    mockCoordinator.rewind.mockResolvedValue({
      canRewind: true,
      filesChanged: [],
      sessionStrategy: 'preserve-provider-session',
    });
    (deps.plugin.getConversationSync as jest.Mock).mockReturnValue({
      id: 'conv-1',
      messages: deps.state.messages,
      providerId: 'grok',
      providerState: { sessionDirectory: '/trusted/native-session' },
      sessionId: 'native-session',
    });

    await controller.rewind('m1');

    const updates = (deps.plugin.updateConversation as jest.Mock).mock.calls[0][1];
    expect(updates).toEqual(expect.objectContaining({
      messages: [],
      resumeAtMessageId: undefined,
    }));
    expect(updates).not.toHaveProperty('sessionId');
    expect(updates).not.toHaveProperty('providerState');
  });

  it('should abort when confirmation is declined', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    (confirm as jest.Mock).mockResolvedValueOnce(false);

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(mockNotice).not.toHaveBeenCalled();
  });

  it('should re-check streaming state after confirmation dialog', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'a1' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'u1' },
      { id: 'm3', role: 'assistant', content: '', timestamp: 3, assistantMessageId: 'a2' },
    ];
    (confirm as jest.Mock).mockImplementationOnce(async () => {
      deps.state.isStreaming = true;
      return true;
    });

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).not.toHaveBeenCalled();
    expect(mockNotice).toHaveBeenCalled();
  });

  it('should show a warning notice when rewind succeeded but save failed', async () => {
    deps.state.currentConversationId = 'conv-1';
    deps.state.messages = [
      { id: 'm1', role: 'assistant', content: '', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'm2', role: 'user', content: 'test', timestamp: 2, userMessageId: 'user-uuid' },
      { id: 'm3', role: 'assistant', content: 'resp', timestamp: 3, assistantMessageId: 'resp-a' },
    ];

    (deps.plugin.updateConversation as jest.Mock).mockRejectedValueOnce(new Error('Save failed'));

    await controller.rewind('m2');

    expect(mockCoordinator.rewind).toHaveBeenCalledWith('user-uuid', 'prev-a', 'code-and-conversation');
    const msg = mockNotice.mock.calls[0][0] as string;
    expect(msg).toContain('Save failed');
  });

  describe('Inline prompt dismissal', () => {
    it('dismisses pending inline prompts during createNew()', async () => {
      const dismissFn = jest.fn();
      deps = createMockDeps({ dismissPendingInlinePrompts: dismissFn });
      controller = new ConversationController(deps);

      await controller.createNew();

      expect(dismissFn).toHaveBeenCalled();
    });

    it('dismisses pending inline prompts during switchTo()', async () => {
      const dismissFn = jest.fn();
      deps = createMockDeps({ dismissPendingInlinePrompts: dismissFn });
      controller = new ConversationController(deps);
      deps.state.currentConversationId = 'old-conv';

      await controller.switchTo('switched-conv');

      expect(dismissFn).toHaveBeenCalled();
    });
  });
});

describe('ConversationController subagent transcript view', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let messagesEl: any;
  let loadSubagentConversation: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    (Menu as typeof Menu & { instances: unknown[] }).instances.length = 0;
    deps = createMockDeps();
    messagesEl = (deps.getMessagesEl as () => any)();
    loadSubagentConversation = jest.fn().mockResolvedValue([
      {
        id: 'm1',
        role: 'assistant',
        content: 'hello from subagent',
        timestamp: Date.now(),
      },
    ] as any);
    deps.loadSubagentConversation = loadSubagentConversation;
    deps.isDisposed = () => false;
    controller = new ConversationController(deps);
  });

  const transcriptDetail = (
    overrides: Partial<OpenSubagentTranscriptDetail> = {},
  ): OpenSubagentTranscriptDetail => ({
    taskToolId: 'task-1',
    agentId: 'agent-1',
    description: 'Sub agent work',
    status: 'completed',
    ...overrides,
  });

  it('reopens a finished result when native history is unavailable', async () => {
    loadSubagentConversation.mockResolvedValueOnce(null);
    await controller.openFinishedSubagent({
      key: 'entry', description: 'Review', agentId: 'agent-1', status: 'completed', endedAt: 1,
      runs: [{ key: 'entry', timestamp: 1, agent: {
        id: 'task-1', description: 'Review', result: 'Recorded answer',
        isExpanded: false, status: 'completed', toolCalls: [],
      } }],
    });
    expect(messagesEl.querySelector('.claudian-subagent-transcript-entry-text')?.textContent).toBe('Recorded answer');
    expect(loadSubagentConversation).toHaveBeenCalledTimes(1);
  });

  it('does not open without an agent id', async () => {
    await controller.openSubagentTranscript(transcriptDetail({ agentId: undefined }));
    expect(controller.isSubagentTranscriptOpen()).toBe(false);
    expect(loadSubagentConversation).not.toHaveBeenCalled();
  });

  it('opens the overlay, loads and renders the transcript', async () => {
    await controller.openSubagentTranscript(transcriptDetail());
    expect(controller.isSubagentTranscriptOpen()).toBe(true);
    expect(loadSubagentConversation).toHaveBeenCalledWith({ subagentId: 'agent-1' });
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    expect(root).toBeTruthy();
    expect(root.querySelector('.claudian-subagent-transcript-entry-text')?.textContent)
      .toContain('hello from subagent');
  });

  it('marks the panel unavailable when the loader returns null', async () => {
    loadSubagentConversation.mockResolvedValueOnce(null);
    await controller.openSubagentTranscript(transcriptDetail());
    expect(controller.isSubagentTranscriptOpen()).toBe(true);
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    expect(root.querySelector('.claudian-subagent-transcript-unavailable')).toBeTruthy();
  });

  it('does not open a panel when transcript replay is unavailable', async () => {
    delete (deps as Partial<ConversationControllerDeps>).loadSubagentConversation;
    await controller.openSubagentTranscript(transcriptDetail());
    expect(controller.isSubagentTranscriptOpen()).toBe(false);
    expect(messagesEl.querySelector('.claudian-subagent-transcript')).toBeNull();
  });

  it('closes when the back bar is clicked', async () => {
    await controller.openSubagentTranscript(transcriptDetail());
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    const backBar = root.querySelector('.claudian-subagent-transcript-backbar');
    backBar.click();
    expect(controller.isSubagentTranscriptOpen()).toBe(false);
  });

  it('discards a background transcript read when another task is opened', async () => {
    let resolveFirst!: (messages: ChatMessage[]) => void;
    const firstRead = new Promise<ChatMessage[]>(resolve => { resolveFirst = resolve; });
    const message = (content: string): ChatMessage => ({ id: content, role: 'assistant', content, timestamp: 1 });
    const first = controller.openBackgroundTaskTranscript('First task', () => firstRead, () => false);
    await controller.openBackgroundTaskTranscript('Second task', async () => [message('second reply')], () => false);
    resolveFirst([message('first reply')]);
    await first;
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    expect(root.querySelector('.claudian-subagent-transcript-entry-text')?.textContent).toBe('second reply');
    expect(loadSubagentConversation).not.toHaveBeenCalled();
  });

  it('restores agent-specific scroll offsets on switch and reopen, including after async loading', async () => {
    await controller.openSubagentTranscript(transcriptDetail());
    const body = messagesEl.querySelector('.claudian-subagent-transcript-messages');
    body.scrollTop = 123;
    await controller.openSubagentTranscript(transcriptDetail({ agentId: 'other' }));
    expect(body.scrollTop).toBe(0);
    body.scrollTop = 56;
    controller.closeSubagentTranscript();
    await controller.openSubagentTranscript(transcriptDetail());
    expect(body.scrollTop).toBe(123);
    await controller.openSubagentTranscript(transcriptDetail({ agentId: 'other' }));
    expect(body.scrollTop).toBe(56);
  });

  it('closes the whole nested drawer without reopening the task picker', async () => {
    const onReturn = jest.fn();
    await controller.openSubagentTranscript(transcriptDetail(), undefined, onReturn);
    const body = messagesEl.querySelector('.claudian-subagent-transcript-messages');
    body.dispatchEvent({ type: OPEN_SUBAGENT_TRANSCRIPT_EVENT,
      detail: transcriptDetail({ agentId: 'child', taskToolId: 'child-tool' }) });
    messagesEl.querySelector('.claudian-agent-close').click();
    expect(controller.isSubagentTranscriptOpen()).toBe(false);
    expect(controller.backFromSubagentTranscript()).toBe(false);
    expect(onReturn).not.toHaveBeenCalled();
  });

  it('returns from nested cards to the pinned parent and ignores late child reads', async () => {
    deps.resolveTranscriptProviderSessionId = jest.fn().mockReturnValueOnce('original').mockReturnValue('changed');
    await controller.openSubagentTranscript(transcriptDetail());
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    const body = root.querySelector('.claudian-subagent-transcript-messages');
    body.scrollTop = 42;
    let finish!: (value: ChatMessage[]) => void;
    loadSubagentConversation.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    body.dispatchEvent({
      type: OPEN_SUBAGENT_TRANSCRIPT_EVENT,
      detail: transcriptDetail({ agentId: 'child', taskToolId: 'child-tool', description: 'Child' }),
    });
    await Promise.resolve();
    expect(loadSubagentConversation).toHaveBeenLastCalledWith({ subagentId: 'child', providerSessionId: 'original' });
    root.querySelector('.claudian-subagent-transcript-backbar').click();
    finish([{ id: 'late', role: 'assistant', content: 'late child', timestamp: 5 }]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.isSubagentTranscriptOpen()).toBe(true);
    expect(root.querySelector('.claudian-subagent-transcript-entry-text')?.textContent).toBe('hello from subagent');
    expect(body.scrollTop).toBe(42);
    root.querySelector('.claudian-subagent-transcript-backbar').click();
    expect(controller.isSubagentTranscriptOpen()).toBe(false);
  });

  it('restores the task list on explicit back but never on presentation teardown', async () => {
    const onReturn = jest.fn();
    await controller.openBackgroundTaskTranscript('Task', async () => [], () => false, onReturn);
    expect(controller.backFromSubagentTranscript()).toBe(true);
    expect(controller.backFromSubagentTranscript()).toBe(false);
    expect(onReturn).toHaveBeenCalledTimes(1);
    await controller.openBackgroundTaskTranscript('Task', async () => [], () => false, onReturn);
    controller.detachPresentation();
    expect(controller.backFromSubagentTranscript()).toBe(false);
    expect(onReturn).toHaveBeenCalledTimes(1);
  });

  it('opens from the delegated card event', async () => {
    messagesEl.dispatchEvent({
      type: OPEN_SUBAGENT_TRANSCRIPT_EVENT,
      detail: transcriptDetail(),
      bubbles: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.isSubagentTranscriptOpen()).toBe(true);
    expect(loadSubagentConversation).toHaveBeenCalledWith({ subagentId: 'agent-1' });
  });

  it('ignores the delegated event when the tab is disposed', async () => {
    deps.isDisposed = () => true;
    messagesEl.dispatchEvent({
      type: OPEN_SUBAGENT_TRANSCRIPT_EVENT,
      detail: transcriptDetail(),
      bubbles: true,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(controller.isSubagentTranscriptOpen()).toBe(false);
    expect(loadSubagentConversation).not.toHaveBeenCalled();
  });

  it('does not schedule refresh polling for a completed transcript', async () => {
    const timerSpy = jest.spyOn(window, 'setTimeout');
    await controller.openSubagentTranscript(transcriptDetail());
    expect(timerSpy).not.toHaveBeenCalled();
    timerSpy.mockRestore();
  });
});

describe('ConversationController running transcript refresh', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let messagesEl: any;
  let loadSubagentConversation: jest.Mock;
  let subagentManager: any;

  beforeEach(() => {
    jest.clearAllMocks();
    (Menu as typeof Menu & { instances: unknown[] }).instances.length = 0;
    deps = createMockDeps();
    messagesEl = (deps.getMessagesEl as () => any)();
    loadSubagentConversation = jest.fn().mockResolvedValue([
      {
        id: 'm1',
        role: 'assistant',
        content: 'tick',
        timestamp: Date.now(),
      },
    ] as any);
    deps.loadSubagentConversation = loadSubagentConversation;
    deps.isDisposed = () => false;
    subagentManager = {
      orphanAllActive: jest.fn(),
      clear: jest.fn(),
      getByTaskId: jest.fn().mockReturnValue({
        id: 'task-1',
        asyncStatus: 'running',
        toolCalls: [],
        status: 'running',
      }),
    };
    deps.subagentManager = subagentManager;
    controller = new ConversationController(deps);
  });

  it('starts polling while the subagent is running', async () => {
    const timerSpy = jest.spyOn(window, 'setTimeout');
    await controller.openSubagentTranscript({
      taskToolId: 'task-1',
      agentId: 'agent-1',
      status: 'running',
    });
    expect(timerSpy).toHaveBeenCalled();
    expect(loadSubagentConversation).toHaveBeenCalledWith({ subagentId: 'agent-1' });
    timerSpy.mockRestore();
    controller.closeSubagentTranscript();
  });

  it('keeps the last background transcript when the task leaves the live list', async () => {
    jest.useFakeTimers();
    try {
      let running = true;
      const read = jest.fn().mockResolvedValueOnce([
        { id: 'm1', role: 'assistant', content: 'last visible reply', timestamp: 1 },
      ]).mockResolvedValue(null);
      await controller.openBackgroundTaskTranscript('Task', read, () => running);
      running = false;
      await jest.runOnlyPendingTimersAsync();
      expect(read).toHaveBeenCalledTimes(2);
      const root = messagesEl.querySelector('.claudian-subagent-transcript');
      expect(root.querySelector('.claudian-subagent-transcript-entry-text')?.textContent).toBe('last visible reply');
      await jest.runOnlyPendingTimersAsync();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      controller.closeSubagentTranscript();
      jest.useRealTimers();
    }
  });

  it('stops polling and reflects the terminal state once the manager reports completed', async () => {
    subagentManager.getByTaskId.mockReturnValue({
      id: 'task-1',
      asyncStatus: 'completed',
      toolCalls: [],
      status: 'completed',
    });
    const timerSpy = jest.spyOn(window, 'setTimeout');
    await controller.openSubagentTranscript({
      taskToolId: 'task-1',
      agentId: 'agent-1',
      status: 'running',
    });
    // Terminal sync clears the refresh loop and the tracked task id.
    expect(timerSpy).not.toHaveBeenCalled();
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    const statusText = root.querySelector('.claudian-subagent-transcript-status')?.textContent;
    expect(String(statusText).toLowerCase()).toContain('completed');
    timerSpy.mockRestore();
    controller.closeSubagentTranscript();
  });

  it('stops polling and reflects the terminal state when the loader returns null', async () => {
    loadSubagentConversation.mockResolvedValue(null);
    subagentManager.getByTaskId.mockReturnValue({
      id: 'task-1',
      asyncStatus: 'completed',
      toolCalls: [],
      status: 'completed',
    });
    const timerSpy = jest.spyOn(window, 'setTimeout');
    await controller.openSubagentTranscript({
      taskToolId: 'task-1',
      agentId: 'agent-1',
      status: 'running',
    });
    // Terminal sync runs even when the loader keeps returning null: the poll
    // loop must stop instead of retrying forever against a missing sidecar.
    expect(timerSpy).not.toHaveBeenCalled();
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    const statusText = root.querySelector('.claudian-subagent-transcript-status')?.textContent;
    expect(String(statusText).toLowerCase()).toContain('completed');
    timerSpy.mockRestore();
    controller.closeSubagentTranscript();
  });

  it('does not poll a stored running card without a live manager record', async () => {
    subagentManager.getByTaskId.mockReturnValue(undefined);
    const timerSpy = jest.spyOn(window, 'setTimeout');
    await controller.openSubagentTranscript({
      taskToolId: 'task-1',
      agentId: 'agent-1',
      status: 'running',
    });
    // A reload-recovered stored card has no live runtime record, so nothing
    // will ever terminalize it through the manager; render once and stop.
    expect(loadSubagentConversation).toHaveBeenCalledTimes(1);
    expect(timerSpy).not.toHaveBeenCalled();
    timerSpy.mockRestore();
    controller.closeSubagentTranscript();
  });

  it('closing the panel clears the pending refresh timer', async () => {
    const clearSpy = jest.spyOn(window, 'clearTimeout');
    await controller.openSubagentTranscript({
      taskToolId: 'task-1',
      agentId: 'agent-1',
      status: 'running',
    });
    controller.closeSubagentTranscript();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });
});

describe('ConversationController rich transcript rendering', () => {
  let controller: ConversationController;
  let deps: ConversationControllerDeps;
  let messagesEl: any;
  let loadSubagentConversation: jest.Mock;
  let renderContent: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    (Menu as typeof Menu & { instances: unknown[] }).instances.length = 0;
    deps = createMockDeps();
    messagesEl = (deps.getMessagesEl as () => any)();
    renderContent = jest.fn().mockResolvedValue(undefined);
    deps.renderer = { renderMessages: jest.fn(), renderContent } as any;
    loadSubagentConversation = jest.fn().mockResolvedValue([
      {
        id: 'm1',
        role: 'assistant',
        content: '**bold** result',
        timestamp: Date.now(),
      },
    ] as any);
    deps.loadSubagentConversation = loadSubagentConversation;
    deps.isDisposed = () => false;
    controller = new ConversationController(deps);
  });

  it('delegates transcript text to the host markdown pipeline', async () => {
    const renderMessagesInto = jest.fn();
    deps.renderer = { renderMessages: jest.fn(), renderMessagesInto } as any;
    controller = new ConversationController(deps);

    await controller.openSubagentTranscript({
      taskToolId: 'task-1',
      agentId: 'agent-1',
      status: 'completed',
    });
    expect(renderMessagesInto).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([expect.objectContaining({ content: '**bold** result' })]),
      { collapseCompletedWork: false },
    );
    const root = messagesEl.querySelector('.claudian-subagent-transcript');
    expect(root).toBeTruthy();
    controller.closeSubagentTranscript();
  });
});

it('preserves captured conversation context when saving without presentation selectors', async () => {
  const deps = createMockDeps({
    getFileContextManager: () => null,
    getExternalContextSelector: () => null,
    getMcpServerSelector: () => null,
    getMetadataContext: () => ({ currentNote: 'Notes/current.md', externalContextPaths: ['/approved/project'], enabledMcpServers: ['local-tools'] }),
  });
  deps.state.currentConversationId = 'conversation-1';
  const controller = new ConversationController(deps);
  await controller.save();
  expect(deps.plugin.updateConversation).toHaveBeenCalledWith('conversation-1', expect.objectContaining({
    currentNote: 'Notes/current.md', externalContextPaths: ['/approved/project'], enabledMcpServers: ['local-tools'],
  }));
});
