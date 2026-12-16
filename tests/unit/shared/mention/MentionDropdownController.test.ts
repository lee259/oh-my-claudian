import { createMockEl } from '@test/helpers/MockElement';

import {
  type AgentMentionProvider,
  type McpMentionProvider,
  type MentionDropdownCallbacks,
  MentionDropdownController,
} from '@/shared/mention/MentionDropdownController';

// Mock externalContextScanner
jest.mock('@/utils/externalContextScanner', () => ({
  externalContextScanner: {
    scanPaths: jest.fn().mockReturnValue([]),
  },
}));

// Mock extractMcpMentions
jest.mock('@/utils/mcp', () => ({
  extractMcpMentions: jest.fn().mockReturnValue(new Set()),
}));

// Mock SelectableDropdown with controllable visibility
let mockDropdownVisible = false;
jest.mock('@/shared/components/SelectableDropdown', () => ({
  SelectableDropdown: jest.fn().mockImplementation(() => ({
    isVisible: jest.fn(() => mockDropdownVisible),
    hide: jest.fn(() => { mockDropdownVisible = false; }),
    destroy: jest.fn(),
    render: jest.fn(() => { mockDropdownVisible = true; }),
    moveSelection: jest.fn(),
    getSelectedIndex: jest.fn().mockReturnValue(0),
    getElement: jest.fn().mockReturnValue(null),
  })),
}));

function createMockInput() {
  return {
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    focus: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  } as any;
}

function createMockCallbacks(overrides: Partial<MentionDropdownCallbacks> = {}): MentionDropdownCallbacks {
  const mentionedServers = new Set<string>();
  return {
    onMcpMentionChange: jest.fn(),
    onAgentMentionSelect: jest.fn(),
    getMentionedMcpServers: jest.fn().mockReturnValue(mentionedServers),
    setMentionedMcpServers: jest.fn().mockReturnValue(false),
    addMentionedMcpServer: jest.fn((name: string) => mentionedServers.add(name)),
    getExternalContexts: jest.fn().mockReturnValue([]),
    getCachedVaultFolders: jest.fn().mockReturnValue([]),
    getCachedVaultFiles: jest.fn().mockReturnValue([]),
    ...overrides,
  };
}

function getLatestDropdownRenderOptions(): any {
  const { SelectableDropdown } = jest.requireMock('@/shared/components/SelectableDropdown');
  const dropdownCtor = SelectableDropdown as jest.Mock;
  const dropdownInstance = dropdownCtor.mock.results[dropdownCtor.mock.results.length - 1]?.value;
  const renderMock = dropdownInstance?.render as jest.Mock | undefined;
  const renderCalls = renderMock?.mock.calls ?? [];
  return renderCalls[renderCalls.length - 1]?.[0];
}

function checkNoteRanking(
  localController: MentionDropdownController,
  localInput: ReturnType<typeof createMockInput>,
  expected: string[],
): number {
  const sort = Array.prototype.sort;
  let largestSort = 0;
  const sortSpy = jest.spyOn(Array.prototype, 'sort').mockImplementation(function (this: unknown[], compare) {
    largestSort = Math.max(largestSort, this.length);
    return sort.call(this, compare);
  });
  try {
    localInput.value = '@note';
    localInput.selectionStart = localInput.value.length;
    localController.handleInputChange();
    jest.advanceTimersByTime(0);
  } finally {
    sortSpy.mockRestore();
    localController.destroy();
  }

  const items = getLatestDropdownRenderOptions().items as Array<{ path: string }>;
  expect(items.map(item => item.path)).toEqual(expected);
  return largestSort;
}

function getLatestDropdownInstance(): any {
  const { SelectableDropdown } = jest.requireMock('@/shared/components/SelectableDropdown');
  const dropdownCtor = SelectableDropdown as jest.Mock;
  return dropdownCtor.mock.results[dropdownCtor.mock.results.length - 1]?.value;
}

function createMockMcpService(servers: Array<{ name: string }> = []): McpMentionProvider {
  return {
    getContextSavingServers: jest.fn().mockReturnValue(servers),
  };
}

function createMockAgentService(agents: Array<{
  id: string;
  name: string;
  source: 'plugin' | 'vault' | 'global' | 'builtin';
}> = []): AgentMentionProvider {
  return {
    searchAgents: jest.fn((query: string) => {
      if (query === '') return agents;
      const q = query.toLowerCase();
      return agents.filter(a =>
        a.name.toLowerCase().includes(q) ||
        a.id.toLowerCase().includes(q)
      );
    }),
  };
}

describe('MentionDropdownController', () => {
  let containerEl: any;
  let inputEl: any;
  let callbacks: MentionDropdownCallbacks;
  let controller: MentionDropdownController;

  beforeEach(() => {
    jest.useFakeTimers();
    mockDropdownVisible = false;
    const { SelectableDropdown } = jest.requireMock('@/shared/components/SelectableDropdown');
    (SelectableDropdown as jest.Mock).mockClear();
    const { externalContextScanner } = jest.requireMock('@/utils/externalContextScanner');
    (externalContextScanner.scanPaths as jest.Mock).mockReset();
    (externalContextScanner.scanPaths as jest.Mock).mockReturnValue([]);
    containerEl = createMockEl();
    inputEl = createMockInput();
    callbacks = createMockCallbacks();
    controller = new MentionDropdownController(containerEl, inputEl, callbacks);
  });

  afterEach(() => {
    controller.destroy();
    jest.useRealTimers();
  });

  describe('constructor', () => {
    it('creates controller with container and input elements', () => {
      expect(controller).toBeInstanceOf(MentionDropdownController);
    });
  });

  describe('setAgentService', () => {
    it('sets the agent service', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      // Trigger dropdown to verify service is used
      inputEl.value = '@';
      inputEl.selectionStart = 1;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalled();
    });

    it('can set agent service to null', () => {
      expect(() => {
        controller.setAgentService(null);
        inputEl.value = '@';
        inputEl.selectionStart = 1;
        controller.handleInputChange();
        jest.advanceTimersByTime(200);
      }).not.toThrow();
    });

    it('hides an open dropdown when the agent service changes', () => {
      const initialService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      const replacementService = createMockAgentService([
        { id: 'worker', name: 'worker', source: 'vault' },
      ]);

      controller.setAgentService(initialService);
      inputEl.value = '@Agents/';
      inputEl.selectionStart = 8;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      const dropdownInstance = getLatestDropdownInstance();
      expect(dropdownInstance.hide).not.toHaveBeenCalled();

      controller.setAgentService(replacementService);

      expect(dropdownInstance.hide).toHaveBeenCalledTimes(1);
      expect(controller.isVisible()).toBe(false);
    });
  });

  describe('agent folder entry', () => {
    it('checks for agents when @ is typed', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@a';
      inputEl.selectionStart = 2;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      // searchAgents should be called with empty string to check if any agents exist
      expect(agentService.searchAgents).toHaveBeenCalledWith('');
    });

    it('checks if any agents exist when search is empty', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@';
      inputEl.selectionStart = 1;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalled();
    });

    it('does not show agents folder when no agents exist', () => {
      const agentService = createMockAgentService([]);
      controller.setAgentService(agentService);

      inputEl.value = '@a';
      inputEl.selectionStart = 2;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      // searchAgents returns empty array, so no Agents folder shown
      expect(agentService.searchAgents).toHaveBeenCalled();
    });
  });

  describe('@Agents/ filter navigation', () => {
    it('filters to agents when @Agents/ is typed', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
        { id: 'Plan', name: 'Plan', source: 'builtin' },
        { id: 'Bash', name: 'Bash', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@Agents/';
      inputEl.selectionStart = 8;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalledWith('');
    });

    it('searches agents within @Agents/ filter', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
        { id: 'Plan', name: 'Plan', source: 'builtin' },
        { id: 'Bash', name: 'Bash', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@Agents/exp';
      inputEl.selectionStart = 11;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalledWith('exp');
    });

    it('is case-insensitive for agents/ prefix', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@agents/';
      inputEl.selectionStart = 8;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalledWith('');
    });

    it('handles mixed case agents prefix', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@AGENTS/test';
      inputEl.selectionStart = 12;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalledWith('test');
    });
  });

  describe('setMcpManager', () => {
    it('sets the MCP manager', () => {
      const mcpManager = createMockMcpService([{ name: 'filesystem' }]);
      controller.setMcpManager(mcpManager);

      inputEl.value = '@';
      inputEl.selectionStart = 1;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(mcpManager.getContextSavingServers).toHaveBeenCalled();
    });
  });

  describe('mixed providers', () => {
    it('queries both MCP servers and agents', () => {
      const mcpManager = createMockMcpService([{ name: 'filesystem' }]);
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);

      controller.setMcpManager(mcpManager);
      controller.setAgentService(agentService);

      inputEl.value = '@';
      inputEl.selectionStart = 1;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(mcpManager.getContextSavingServers).toHaveBeenCalled();
      expect(agentService.searchAgents).toHaveBeenCalled();
    });
  });

  describe('hide', () => {
    it('can be called without error', () => {
      expect(() => controller.hide()).not.toThrow();
    });
  });

  describe('destroy', () => {
    it('cleans up resources', () => {
      expect(() => controller.destroy()).not.toThrow();
    });

    it('does not rerender after a lazy agent load completes', async () => {
      let finishLoad!: () => void;
      const load = new Promise<void>((resolve) => {
        finishLoad = resolve;
      });
      const agentService = {
        ensureLoaded: jest.fn().mockReturnValue(load),
        isLoaded: jest.fn().mockReturnValue(false),
        searchAgents: jest.fn().mockReturnValue([]),
      } as any;
      controller.setAgentService(agentService);
      inputEl.value = '@agent';
      inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);
      const callsBeforeDestroy = agentService.searchAgents.mock.calls.length;

      controller.destroy();
      finishLoad();
      await Promise.resolve();
      await Promise.resolve();

      expect(agentService.searchAgents).toHaveBeenCalledTimes(callsBeforeDestroy);
    });
  });

  describe('lazy MCP loading', () => {
    it('refreshes mention results after the MCP configuration loads', async () => {
      let loaded = false;
      const manager = {
        ensureLoaded: jest.fn(async () => {
          loaded = true;
        }),
        getContextSavingServers: jest.fn(() => loaded ? [{ name: 'lazy-server' }] : []),
        isLoaded: jest.fn(() => loaded),
      } as any;
      controller.setMcpManager(manager);
      inputEl.value = '@lazy';
      inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);
      await Promise.resolve();
      await Promise.resolve();

      expect(manager.ensureLoaded).toHaveBeenCalledTimes(1);
      expect(getLatestDropdownRenderOptions().items).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'lazy-server', type: 'mcp-server' }),
      ]));
    });
  });

  describe('handleInputChange', () => {
    it('hides dropdown when no @ in text', () => {
      inputEl.value = 'no at sign';
      inputEl.selectionStart = 10;
      controller.handleInputChange();
      expect(() => jest.advanceTimersByTime(200)).not.toThrow();
    });

    it('hides dropdown when @ is not at word boundary', () => {
      inputEl.value = 'test@example';
      inputEl.selectionStart = 12;
      controller.handleInputChange();
      expect(() => jest.advanceTimersByTime(200)).not.toThrow();
    });

    it('hides dropdown when space follows @mention', () => {
      inputEl.value = '@test ';
      inputEl.selectionStart = 6;
      controller.handleInputChange();
      expect(() => jest.advanceTimersByTime(200)).not.toThrow();
    });

    it('keeps matching vault filenames with spaces', () => {
      callbacks = createMockCallbacks({
        getCachedVaultFiles: jest.fn().mockReturnValue([
          {
            path: 'folder/test file 2.md',
            name: 'test file 2.md',
            stat: { mtime: Date.now() },
          } as any,
        ]),
      });
      controller.destroy();
      controller = new MentionDropdownController(containerEl, inputEl, callbacks);

      inputEl.value = '@test file';
      inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      expect(renderOptions.items.map((item: any) => item.path)).toContain('folder/test file 2.md');
      expect(controller.isVisible()).toBe(true);
    });

    it('hides external context dropdown after completed spaced mention stops matching', () => {
      const { externalContextScanner } = jest.requireMock('@/utils/externalContextScanner');
      (externalContextScanner.scanPaths as jest.Mock).mockReturnValue([
        {
          path: '/tmp/external/test file.md',
          name: 'test file.md',
          relativePath: 'test file.md',
          contextRoot: '/tmp/external',
          mtime: 1000,
        },
      ]);
      callbacks = createMockCallbacks({
        getExternalContexts: jest.fn().mockReturnValue(['/tmp/external']),
      });
      controller.destroy();
      controller = new MentionDropdownController(containerEl, inputEl, callbacks);

      inputEl.value = '@external/test file';
      inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(true);

      const dropdownInstance = getLatestDropdownInstance();

      inputEl.value = '@external/test file.md next';
      inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(dropdownInstance.hide).toHaveBeenCalled();
      expect(controller.isVisible()).toBe(false);
    });

    it('handles @ at start of line', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@Explore';
      inputEl.selectionStart = 8;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalled();
    });

    it('handles @ after whitespace', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = 'hello @Explore';
      inputEl.selectionStart = 14;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalled();
    });
  });

  describe('handleKeydown', () => {
    const setQuery = (query: string) => {
      inputEl.value = query;
      inputEl.selectionStart = inputEl.selectionEnd = query.length;
      controller.handleInputChange();
    };

    it('shows feedback for an unmatched query without submitting on Enter', () => {
      setQuery('@unknown');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(true);
      expect(getLatestDropdownRenderOptions().items).toEqual([]);
      const event = { key: 'Enter', preventDefault: jest.fn() } as any;
      expect(controller.handleKeydown(event)).toBe(true);
      expect(inputEl.value).toBe('@unknown');
      expect(event.preventDefault).toHaveBeenCalled();
    });

    it.each(['ArrowUp', 'ArrowDown'])('leaves %s to the editor when suggestions are empty', key => {
      setQuery('@unknown');
      const event = { key, preventDefault: jest.fn() } as unknown as KeyboardEvent;
      expect(controller.handleKeydown(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(getLatestDropdownInstance().moveSelection).not.toHaveBeenCalled();
      expect(controller.isVisible()).toBe(true);
    });

    it('lets Tab leave an empty result list', () => {
      setQuery('@unknown');
      jest.advanceTimersByTime(200);
      const event = { key: 'Tab', preventDefault: jest.fn() } as any;
      expect(controller.handleKeydown(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(controller.isVisible()).toBe(false);
    });

    it('selects the current query instead of stale results during the debounce', () => {
      (callbacks.getCachedVaultFiles as jest.Mock).mockReturnValue([
        { name: 'alpha.md', path: 'notes/alpha.md', stat: { mtime: 2 } },
        { name: 'beta.md', path: 'notes/beta.md', stat: { mtime: 1 } },
      ]);
      setQuery('@alpha');
      jest.advanceTimersByTime(200);
      setQuery('@beta');
      controller.handleKeydown({ key: 'Enter', preventDefault: jest.fn() } as any);
      expect(inputEl.value).toBe('@notes/beta.md ');
    });

    it('does not reopen after Escape cancels a pending query', () => {
      setQuery('@unknown');
      controller.handleKeydown({ key: 'Escape', preventDefault: jest.fn() } as any);
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(false);
    });

    it('keeps a trigger dismissed after Escape while the user keeps typing it', () => {
      (callbacks.getCachedVaultFiles as jest.Mock).mockReturnValue([
        { name: 'alpha.md', path: 'notes/alpha.md', stat: { mtime: 2 } },
        { name: 'beta.md', path: 'notes/beta.md', stat: { mtime: 1 } },
      ]);
      setQuery('@al');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(true);

      controller.handleKeydown({ key: 'Escape', preventDefault: jest.fn() } as any);
      expect(controller.isVisible()).toBe(false);
      setQuery('@alp');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(false);

      setQuery('@be');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(true);
    });

    it('skips vault rescans while an unmatched spaced query keeps growing', () => {
      callbacks = createMockCallbacks({
        getCachedVaultFiles: jest.fn().mockReturnValue([
          { name: 'alpha.md', path: 'notes/alpha.md', stat: { mtime: 1 } },
        ]),
      });
      controller.destroy();
      controller = new MentionDropdownController(containerEl, inputEl, callbacks);

      setQuery('@3pm');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(true);
      setQuery('@3pm tomorrow');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(false);
      const scans = (callbacks.getCachedVaultFiles as jest.Mock).mock.calls.length;
      setQuery('@3pm tomorrow evening');
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(false);
      expect((callbacks.getCachedVaultFiles as jest.Mock).mock.calls.length).toBe(scans);
    });
    it('closes the menu when the caret leaves the trigger without an input event', () => {
      (callbacks.getCachedVaultFiles as jest.Mock).mockReturnValue([
        { name: 'alpha.md', path: 'notes/alpha.md', stat: { mtime: 1 } },
      ]);
      inputEl.value = 'hello @al';
      inputEl.selectionStart = inputEl.selectionEnd = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);
      expect(controller.isVisible()).toBe(true);

      inputEl.selectionStart = inputEl.selectionEnd = 0;
      controller.handleKeydown({ key: 'ArrowLeft', preventDefault: jest.fn() } as any);
      jest.advanceTimersByTime(0);

      expect(controller.isVisible()).toBe(false);
    });

    it('leaves Escape available to the host when ordinary text has a pending debounce', () => {
      setQuery('hello');
      const event = { key: 'Escape', preventDefault: jest.fn() } as any;
      expect(controller.handleKeydown(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
    });

    it.each(['Enter', 'Tab'])('preserves Shift+%s for newline and backward focus navigation', key => {
      setQuery('@unknown');
      jest.advanceTimersByTime(200);
      const event = { key, shiftKey: true, preventDefault: jest.fn() } as any;
      expect(controller.handleKeydown(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(controller.isVisible()).toBe(false);
    });

    it.each(['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'])('leaves %s to the input method while composing', key => {
      setQuery('@unknown');
      jest.advanceTimersByTime(200);
      const event = { key, isComposing: true, preventDefault: jest.fn() } as any;
      expect(controller.handleKeydown(event)).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(getLatestDropdownInstance().moveSelection).not.toHaveBeenCalled();
    });

    it('returns false when dropdown not visible', () => {
      const event = { key: 'ArrowDown', preventDefault: jest.fn() } as any;
      const handled = controller.handleKeydown(event);

      expect(handled).toBe(false);
    });
  });

  describe('isVisible', () => {
    it('returns false initially', () => {
      expect(controller.isVisible()).toBe(false);
    });
  });

  describe('containsElement', () => {
    it('returns false when element not in dropdown', () => {
      const el = createMockEl();
      expect(controller.containsElement(el)).toBe(false);
    });
  });

  describe('preScanExternalContexts', () => {
    it('can be called without error', () => {
      expect(() => controller.preScanExternalContexts()).not.toThrow();
    });
  });

  describe('updateMcpMentionsFromText', () => {
    it('does nothing without MCP manager', () => {
      expect(() => controller.updateMcpMentionsFromText('@test')).not.toThrow();
    });

    it('updates mentions when MCP manager is set', () => {
      const mcpManager = createMockMcpService([{ name: 'test' }]);
      controller.setMcpManager(mcpManager);
      controller.updateMcpMentionsFromText('@test');

      expect(mcpManager.getContextSavingServers).toHaveBeenCalled();
    });
  });

  describe('agent selection callback', () => {
    it('calls onAgentMentionSelect when agent is selected via dropdown', () => {
      const onAgentMentionSelect = jest.fn();
      const testCallbacks = createMockCallbacks({ onAgentMentionSelect });
      const testInput = createMockInput();

      const testController = new MentionDropdownController(
        createMockEl(),
        testInput,
        testCallbacks
      );

      const agentService = createMockAgentService([
        { id: 'custom-agent', name: 'Custom Agent', source: 'vault' },
      ]);
      testController.setAgentService(agentService);

      // Type @Agents/ to navigate into the agent submenu and populate items
      testInput.value = '@Agents/';
      testInput.selectionStart = testInput.selectionEnd = 8;
      testController.handleInputChange();
      jest.advanceTimersByTime(200);

      // handleInputChange populates filteredMentionItems and calls dropdown.render(),
      // which sets mockDropdownVisible = true. Press Enter to select the first item.
      const enterEvent = { key: 'Enter', preventDefault: jest.fn(), isComposing: false } as any;
      testController.handleKeydown(enterEvent);

      expect(onAgentMentionSelect).toHaveBeenCalledWith('custom-agent');

      testController.destroy();
    });
  });

  describe('input debouncing', () => {
    it('debounces rapid input changes', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@';
      inputEl.selectionStart = 1;
      controller.handleInputChange();

      inputEl.value = '@E';
      inputEl.selectionStart = 2;
      controller.handleInputChange();

      inputEl.value = '@Ex';
      inputEl.selectionStart = 3;
      controller.handleInputChange();

      expect(agentService.searchAgents).not.toHaveBeenCalled();

      jest.advanceTimersByTime(200);

      expect(agentService.searchAgents).toHaveBeenCalledTimes(1);
    });

    it('keeps external directory scans debounced while cached vault results use the next task', () => {
      const { externalContextScanner } = jest.requireMock('@/utils/externalContextScanner');
      (callbacks.getExternalContexts as jest.Mock).mockReturnValue(['/tmp/project']);
      inputEl.value = '@project/src';
      inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      jest.advanceTimersByTime(0);
      expect(externalContextScanner.scanPaths).not.toHaveBeenCalled();
      jest.advanceTimersByTime(99);
      expect(externalContextScanner.scanPaths).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(externalContextScanner.scanPaths).toHaveBeenCalledWith(['/tmp/project']);
    });

    it('cancels an external scan when the query changes to ready vault results', () => {
      const { externalContextScanner } = jest.requireMock('@/utils/externalContextScanner');
      (callbacks.getExternalContexts as jest.Mock).mockReturnValue(['/tmp/project']);
      (callbacks.getCachedVaultFiles as jest.Mock).mockReturnValue([
        { name: 'plan.md', path: 'notes/plan.md', stat: { mtime: 1 } },
      ]);
      inputEl.value = '@project/src'; inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange(); jest.advanceTimersByTime(0);
      inputEl.value = '@plan'; inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange(); jest.advanceTimersByTime(0);
      expect(getLatestDropdownRenderOptions().items.map((item: { name: string }) => item.name)).toEqual(['plan.md']);
      jest.advanceTimersByTime(200);
      expect(externalContextScanner.scanPaths).not.toHaveBeenCalled();
    });

    it('does not let lazy service completion render an old query ahead of pending input', async () => {
      let resolve!: () => void;
      const service = { ...createMockAgentService(), ensureLoaded: jest.fn(() => new Promise<void>(done => { resolve = done; })) };
      controller.setAgentService(service);
      inputEl.value = '@old'; inputEl.selectionStart = 4;
      controller.handleInputChange(); jest.advanceTimersByTime(0);
      inputEl.value = 'ordinary text'; inputEl.selectionStart = inputEl.value.length;
      controller.handleInputChange();
      resolve(); await Promise.resolve();
      jest.advanceTimersByTime(0);
      expect(controller.isVisible()).toBe(false);
    });

    it('clears pending timer on destroy', () => {
      inputEl.value = '@test';
      inputEl.selectionStart = 5;
      controller.handleInputChange();

      expect(() => {
        controller.destroy();
        jest.runAllTimers();
      }).not.toThrow();
    });

    it('renders cached sources on the next task without a fixed delay', () => {
      const agentService = createMockAgentService([
        { id: 'Explore', name: 'Explore', source: 'builtin' },
      ]);
      controller.setAgentService(agentService);

      inputEl.value = '@Explore';
      inputEl.selectionStart = 8;
      controller.handleInputChange();

      jest.advanceTimersByTime(0);
      expect(agentService.searchAgents).toHaveBeenCalled();
    });
  });

  describe('result limiting', () => {
    it('loads recency once only when there are matching folders to rank', () => {
      const input = createMockInput();
      const getFolderRecencies = jest.fn(() => new Map([['Projects', 5], ['Proposals', 10]]));
      const picker = new MentionDropdownController(createMockEl(), input, createMockCallbacks({
        getCachedVaultFiles: jest.fn().mockReturnValue([
          { name: 'Draft.md', path: 'Projects/Draft.md', stat: { mtime: 1 } },
        ]),
        getCachedVaultFolders: () => [
          { name: 'Projects', path: 'Projects' },
          { name: 'Proposals', path: 'Proposals' },
        ],
        getFolderRecencies,
      }));
      const search = (query: string) => {
        input.value = '@' + query;
        input.selectionStart = input.value.length;
        picker.handleInputChange();
        jest.advanceTimersByTime(0);
        return getLatestDropdownRenderOptions().items.map((item: { path: string }) => item.path);
      };
      try {
        expect(search('draft')).toEqual(['Projects/Draft.md']);
        expect(getFolderRecencies).not.toHaveBeenCalled();
        expect(search('pro')).toEqual(['Proposals', 'Projects', 'Projects/Draft.md']);
        expect(getFolderRecencies).toHaveBeenCalledTimes(1);
      } finally {
        picker.destroy();
      }
    });

    it('reuses folder search keys across fresh snapshots but follows moves, renames and recency', () => {
      const folders = [
        { name: 'Drafts', path: 'Notes\\Drafts/' },
        { name: 'Ideas', path: 'Notes/Ideas' },
      ];
      const recencies = new Map([['Notes/Ideas', 2]]);
      const input = createMockInput();
      const picker = new MentionDropdownController(createMockEl(), input, createMockCallbacks({
        getCachedVaultFolders: () => folders.map(folder => ({ ...folder })),
        getFolderRecencies: () => recencies,
      }));
      const search = (query: string) => {
        input.value = '@' + query;
        input.selectionStart = input.value.length;
        picker.handleInputChange();
        jest.advanceTimersByTime(0);
        return getLatestDropdownRenderOptions().items.map((item: { path: string }) => item.path);
      };
      try {
        expect(search('Not')).toEqual(['Notes/Ideas', 'Notes/Drafts']);
        recencies.set('Notes/Drafts', 3);
        const lower = jest.spyOn(String.prototype, 'toLowerCase');
        try {
          const paths = search('Note');
          const normalized = lower.mock.contexts.map(String);
          expect(paths).toEqual(['Notes/Drafts', 'Notes/Ideas']);
          expect(normalized).not.toContain('Notes/Drafts');
          expect(normalized).not.toContain('Ideas');
        } finally {
          lower.mockRestore();
        }
        folders[0].path = 'Archive/Drafts';
        expect(search('Notes')).toEqual(['Notes/Ideas']);
        folders[0] = { name: 'Notebook', path: 'Archive/Notebook' };
        folders.reverse();
        expect(search('note')).toEqual(['Archive/Notebook', 'Notes/Ideas']);
        folders.pop();
        expect(search('idea')).toEqual(['Notes/Ideas']);
      } finally {
        picker.destroy();
      }
    });

    it('reuses normalized file keys but observes in-place moves, renames and live recency', () => {
      const files = [
        { name: 'Draft.md', path: 'Notes/Draft.md', stat: { mtime: 1 } },
        { name: 'Outline.md', path: 'Notes/Outline.md', stat: { mtime: 2 } },
      ];
      const input = createMockInput();
      const picker = new MentionDropdownController(createMockEl(), input, createMockCallbacks({
        getCachedVaultFiles: jest.fn().mockReturnValue(files),
        getCachedVaultFolders: () => [],
        getFolderRecencies: () => new Map(),
      }));
      const search = (query: string) => {
        input.value = '@' + query;
        input.selectionStart = input.value.length;
        picker.handleInputChange();
        jest.advanceTimersByTime(0);
        return getLatestDropdownRenderOptions().items.map((item: { path: string }) => item.path);
      };
      try {
        expect(search('Not')).toEqual(['Notes/Outline.md', 'Notes/Draft.md']);
        files[0].stat.mtime = 3;
        const lower = jest.spyOn(String.prototype, 'toLowerCase');
        try {
          const paths = search('Note');
          const normalized = lower.mock.contexts.map(String);
          expect(paths).toEqual(['Notes/Draft.md', 'Notes/Outline.md']);
          expect(normalized).not.toContain('Notes/Draft.md');
          expect(normalized).not.toContain('Outline.md');
        } finally {
          lower.mockRestore();
        }
        files[0].path = 'Archive/Draft.md';
        expect(search('Notes')).toEqual(['Notes/Outline.md']);
        files[0].name = 'Notebook.md';
        files[0].path = 'Archive/Notebook.md';
        expect(search('note')).toEqual(['Archive/Notebook.md', 'Notes/Outline.md']);
        files.reverse();
        expect(search('out')).toEqual(['Notes/Outline.md']);
        const replacement = { ...files[0], stat: { mtime: 4 } };
        files.splice(0, 2, replacement);
        expect(search('outline')).toEqual(['Notes/Outline.md']);
        expect(getLatestDropdownRenderOptions().items[0].file).toBe(replacement);
      } finally {
        picker.destroy();
      }
    });

    it('ranks the best 100 vault files while bounding sort size', () => {
      const files = Array.from({ length: 5000 }, (_, index) => {
        const serial = String(index).padStart(4, '0');
        const name = index % 151 === 0 ? `Note-${serial}.md` : `entry-${serial}.md`;
        const folder = index % 3 === 0 ? 'archive' : 'notes';
        return { path: `${folder}/${name}`, name, stat: { mtime: index % 23 } };
      });
      const expected = files
        .filter(file => file.path.toLowerCase().includes('note'))
        .sort((a, b) =>
          Number(b.name.startsWith('Note')) - Number(a.name.startsWith('Note'))
          || b.stat.mtime - a.stat.mtime
          || a.path.localeCompare(b.path))
        .slice(0, 100)
        .map(file => file.path);

      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, createMockCallbacks({
        getCachedVaultFiles: jest.fn().mockReturnValue(files),
        getFolderRecencies: () => new Map(),
      }));
      const largestSort = checkNoteRanking(localController, localInput, expected);
      expect(largestSort).toBeLessThanOrEqual(200);
    });
  });

  describe('vault folder mentions', () => {
    it('shows filenames separately from their directories and keeps the full path available', () => {
      (callbacks.getCachedVaultFiles as jest.Mock).mockReturnValue([
        { name: 'plan.md', path: 'projects/very-long-directory/plan.md', stat: { mtime: 1 } },
      ]);
      inputEl.value = '@plan';
      inputEl.selectionStart = 5;
      controller.handleInputChange();
      jest.advanceTimersByTime(200);
      const options = getLatestDropdownRenderOptions();
      const itemEl = createMockEl();
      options.renderItem(options.items[0], itemEl);
      expect(itemEl.querySelector('.claudian-mention-name')?.textContent).toBe('@plan.md');
      expect(itemEl.querySelector('.claudian-mention-desc')?.textContent).toBe('projects/very-long-directory/');
      expect(itemEl.getAttribute('title')).toBe('projects/very-long-directory/plan.md');
    });

    it('bounds folder ranking without losing late prefix matches or path tie breaks', () => {
      const folders = Array.from({ length: 10000 }, (_, index) => {
        const name = index % 137 === 0 ? `Note-${index}` : `archive-${index}`;
        return { name, path: `notes/${name}` };
      });
      const recencies = new Map(folders.map((folder, index) => [folder.path, index % 17]));
      const expected = [...folders].sort((a, b) =>
        Number(b.name.startsWith('Note')) - Number(a.name.startsWith('Note'))
        || recencies.get(b.path)! - recencies.get(a.path)!
        || a.path.localeCompare(b.path))
        .slice(0, 50).map(folder => folder.path);
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, createMockCallbacks({
        getCachedVaultFolders: () => folders,
        getCachedVaultFiles: () => [],
        getFolderRecencies: () => recencies,
      }));
      const largestSort = checkNoteRanking(localController, localInput, expected);
      expect(largestSort).toBeLessThanOrEqual(100);
    });

    it('limits vault folder results to 50 items', () => {
      const largeFolderSet = Array.from({ length: 80 }, (_, i) => ({
        name: `folder${i}`,
        path: `src/folder${i}`,
      }));
      const localCallbacks = createMockCallbacks({
        getCachedVaultFolders: jest.fn().mockReturnValue(largeFolderSet),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@folder';
      localInput.selectionStart = 7;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      const folderItems = renderOptions.items.filter((item: any) => item.type === 'folder');
      expect(folderItems).toHaveLength(50);

      localController.destroy();
    });

    it.each([false, true])('prioritizes name starts-with matches then sorts by mtime (cached: %s)', cached => {
      const localCallbacks = createMockCallbacks({
        ...(cached ? { getFolderRecencies: () => new Map([
          ['src-core', 3000], ['src-app', 1000], ['lib/src-utils', 2000],
        ]) } : {}),
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: 'helpers', path: 'lib/src-utils' },
          { name: 'src-core', path: 'src-core' },
          { name: 'src-app', path: 'src-app' },
        ]),
        getCachedVaultFiles: jest.fn().mockReturnValue([
          { path: 'src-core/main.ts', name: 'main.ts', stat: { mtime: 3000 } },
          { path: 'src-app/index.ts', name: 'index.ts', stat: { mtime: 1000 } },
          { path: 'lib/src-utils/helper.ts', name: 'helper.ts', stat: { mtime: 2000 } },
        ] as any[]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@src';
      localInput.selectionStart = 4;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      const folderItems = renderOptions.items.filter((item: any) => item.type === 'folder');
      // starts-with matches first (src-core, src-app), sorted by derived mtime desc
      // src-core has file mtime 3000, src-app has 1000, lib/src-utils has 2000
      expect(folderItems.map((item: any) => item.path)).toEqual([
        'src-core',
        'src-app',
        'lib/src-utils',
      ]);

      localController.destroy();
    });

    it('defaults selection to first vault item when special items exist', () => {
      const localCallbacks = createMockCallbacks({
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: 'src', path: 'src' },
        ]),
        getCachedVaultFiles: jest.fn().mockReturnValue([
          {
            path: 'note.md',
            name: 'note.md',
            stat: { mtime: Date.now() },
          } as any,
        ]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);
      localController.setMcpManager(createMockMcpService([{ name: 'filesystem' }]));

      localInput.value = '@';
      localInput.selectionStart = 1;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      expect(renderOptions.selectedIndex).toBe(1);

      localController.destroy();
    });

    it('inserts the vault file mention text', () => {
      const localCallbacks = createMockCallbacks({
        getCachedVaultFiles: jest.fn().mockReturnValue([
          { name: 'note.md', path: 'note.md', stat: { mtime: 1000 } } as any,
        ]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@note';
      localInput.selectionStart = 5;
      localInput.selectionEnd = 5;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const enterEvent = { key: 'Enter', preventDefault: jest.fn(), isComposing: false } as any;
      localController.handleKeydown(enterEvent);

      expect(localInput.value).toBe('@note.md ');

      localController.destroy();
    });

    it('inserts folder mention as plain text', () => {
      const localCallbacks = createMockCallbacks({
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: 'src', path: 'src' },
        ]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@src';
      localInput.selectionStart = 4;
      localInput.selectionEnd = 4;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const enterEvent = { key: 'Enter', preventDefault: jest.fn(), isComposing: false } as any;
      localController.handleKeydown(enterEvent);

      expect(localInput.value).toBe('@src/ ');

      localController.destroy();
    });

    it('renders vault folder text in @path/ format', () => {
      const localCallbacks = createMockCallbacks({
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: 'src', path: 'src' },
        ]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@src';
      localInput.selectionStart = 4;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      const folderItem = renderOptions.items.find((item: any) => item.type === 'folder');
      expect(folderItem).toBeDefined();

      const itemEl = createMockEl();
      renderOptions.renderItem(folderItem, itemEl);

      const nameEl = itemEl.querySelector('.claudian-mention-name-folder');
      expect(nameEl?.textContent).toBe('@src/');

      localController.destroy();
    });

    it('still shows vault folder matches when slash search overlaps external context', () => {
      const { externalContextScanner } = jest.requireMock('@/utils/externalContextScanner');
      (externalContextScanner.scanPaths as jest.Mock).mockReturnValue([]);

      const localCallbacks = createMockCallbacks({
        getExternalContexts: jest.fn().mockReturnValue(['/external/src']),
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: 'components', path: 'src/components' },
        ]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@src/';
      localInput.selectionStart = 5;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      const folderItems = renderOptions.items.filter((item: any) => item.type === 'folder');
      expect(folderItems.map((item: any) => item.path)).toContain('src/components');

      localController.destroy();
    });

    it('filters out slash-only root folder paths', () => {
      const localCallbacks = createMockCallbacks({
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: '/', path: '/' },
          { name: 'src', path: 'src' },
        ]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@';
      localInput.selectionStart = 1;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      const folderItems = renderOptions.items.filter((item: any) => item.type === 'folder');
      expect(folderItems.map((item: any) => item.path)).toEqual(['src']);

      localController.destroy();
    });

    it('sorts files and folders by mtime with alphabetical tiebreaker', () => {
      const now = Date.now();
      const localCallbacks = createMockCallbacks({
        getCachedVaultFolders: jest.fn().mockReturnValue([
          { name: 'recent-folder', path: 'recent-folder' },
          { name: 'old-folder', path: 'old-folder' },
        ]),
        getCachedVaultFiles: jest.fn().mockReturnValue([
          { path: 'recent-folder/new.md', name: 'new.md', stat: { mtime: now } },
          { path: 'old-folder/old.md', name: 'old.md', stat: { mtime: now - 5000 } },
          { path: 'root-file.md', name: 'root-file.md', stat: { mtime: now - 2000 } },
        ] as any[]),
      });
      const localInput = createMockInput();
      const localController = new MentionDropdownController(createMockEl(), localInput, localCallbacks);

      localInput.value = '@';
      localInput.selectionStart = 1;
      localController.handleInputChange();
      jest.advanceTimersByTime(200);

      const renderOptions = getLatestDropdownRenderOptions();
      const vaultItems = renderOptions.items.filter(
        (item: any) => item.type === 'file' || item.type === 'folder'
      );
      // mtime: recent-folder=now (from new.md), old-folder=now-5000 (from old.md)
      // Files: new.md=now, root-file.md=now-2000, old.md=now-5000
      // When mtime ties, files sort above folders
      expect(vaultItems.map((item: any) => ({ type: item.type, path: item.path }))).toEqual([
        { type: 'file', path: 'recent-folder/new.md' },
        { type: 'folder', path: 'recent-folder' },
        { type: 'file', path: 'root-file.md' },
        { type: 'file', path: 'old-folder/old.md' },
        { type: 'folder', path: 'old-folder' },
      ]);

      localController.destroy();
    });
  });
});

