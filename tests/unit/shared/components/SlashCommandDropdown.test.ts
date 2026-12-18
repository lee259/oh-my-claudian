import { createMockEl } from '@test/helpers/MockElement';

import type { ProviderCommandDropdownConfig } from '@/core/providers/commands/ProviderCommandCatalog';
import { normalizeProviderCommandDiscoveryItems } from '@/core/providers/commands/ProviderCommandDiscoveryResult';
import { ProviderCommandDiscoveryStore } from '@/core/providers/commands/ProviderCommandDiscoveryStore';
import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import {
  SlashCommandDropdown,
  type SlashCommandDropdownCallbacks,
} from '@/shared/components/SlashCommandDropdown';

jest.mock('@/core/commands/builtInCommands', () => ({
  getBuiltInCommandsForDropdown: jest.fn(() => [
    { id: 'builtin:clear', name: 'clear', description: 'Start a new conversation', content: '' },
    { id: 'builtin:add-dir', name: 'add-dir', description: 'Add external context directory', content: '', argumentHint: 'path/to/directory' },
  ]),
}));

function createMockInput(): any {
  const input = {
    ...createMockEl('textarea'),
    value: '',
    selectionEnd: 0,
    focus: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  };
  let caret = 0;
  return Object.defineProperty(input, 'selectionStart', {
    get: () => caret,
    set: (value: number) => { caret = input.selectionEnd = value; },
  });
}

function createMockCallbacks(overrides: Partial<SlashCommandDropdownCallbacks> = {}): SlashCommandDropdownCallbacks {
  return {
    onSelect: jest.fn(),
    onHide: jest.fn(),
    ...overrides,
  };
}

function getRenderedItems(containerEl: any): { name: string; description: string }[] {
  const dropdownEl = containerEl.children.find(
    (c: any) => c.hasClass('claudian-slash-dropdown')
  );
  if (!dropdownEl) return [];
  const items = dropdownEl.querySelectorAll('.claudian-slash-item');
  return items.map((item: any) => {
    const nameSpan = item.children.find((c: any) => c.hasClass('claudian-slash-name'));
    const descDiv = item.children.find((c: any) => c.hasClass('claudian-slash-desc'));
    return {
      name: nameSpan?.textContent?.replace(/^\//, '') ?? '',
      description: descDiv?.textContent ?? '',
    };
  });
}

function getRenderedCommandNames(containerEl: any): string[] {
  return getRenderedItems(containerEl).map(i => i.name);
}

const CLAUDE_CONFIG: ProviderCommandDropdownConfig = {
  providerId: 'claude',
  triggerChars: ['/'],
  builtInPrefix: '/',
  skillPrefix: '/',
  commandPrefix: '/',
};

function makeEntry(name: string, description = ''): ProviderCommandEntry {
  return {
    id: `cmd-${name}`, providerId: 'claude', kind: 'command', name,
    description, content: '', scope: 'runtime', source: 'sdk',
    isEditable: false, isDeletable: false, displayPrefix: '/', insertPrefix: '/',
  };
}

const PROVIDER_ENTRIES: ProviderCommandEntry[] = [
  makeEntry('commit', 'Create a git commit'),
  makeEntry('pr', 'Create a pull request'),
  makeEntry('review', 'Review code'),
  makeEntry('my-custom', 'Custom command'),
  makeEntry('compact', 'Compact context'),
];

function createEntryDiscovery(
  loader: () => Promise<readonly ProviderCommandEntry[]>,
): ProviderCommandDiscoveryStore<ProviderCommandEntry> {
  return new ProviderCommandDiscoveryStore(async () =>
    normalizeProviderCommandDiscoveryItems(await loader()),
  );
}

describe('SlashCommandDropdown', () => {
  let containerEl: any;
  let inputEl: any;
  let callbacks: SlashCommandDropdownCallbacks;
  let dropdown: SlashCommandDropdown;

  beforeEach(() => {
    containerEl = createMockEl();
    inputEl = createMockInput();
    callbacks = createMockCallbacks();
    dropdown = new SlashCommandDropdown(containerEl, inputEl, callbacks);
  });

  afterEach(() => {
    dropdown.destroy();
  });

  describe('constructor', () => {
    it('creates dropdown with container and input elements', () => {
      expect(dropdown).toBeInstanceOf(SlashCommandDropdown);
    });

    it('adds input event listener', () => {
      expect(inputEl.addEventListener).toHaveBeenCalledWith('input', expect.any(Function));
    });

    it('accepts optional hiddenCommands in options', () => {
      const hiddenCommands = new Set(['commit', 'pr']);
      const dropdownWithHidden = new SlashCommandDropdown(
        containerEl, inputEl, callbacks, { hiddenCommands }
      );
      expect(dropdownWithHidden).toBeInstanceOf(SlashCommandDropdown);
      dropdownWithHidden.destroy();
    });
  });

  it('consumes plain Enter while the menu is loading without a matching command', async () => {
    const discovery = createEntryDiscovery(async () => []);
    const instance = new SlashCommandDropdown(containerEl, inputEl, callbacks, {
      providerConfig: CLAUDE_CONFIG,
      providerDiscovery: discovery,
    });
    try {
      inputEl.value = '/unmatched';
      inputEl.selectionStart = inputEl.value.length;
      instance.handleInputChange();
      const enter = { key: 'Enter', preventDefault: jest.fn() } as unknown as KeyboardEvent;
      const tab = { key: 'Tab', preventDefault: jest.fn() } as unknown as KeyboardEvent;

      expect(instance.isVisible()).toBe(true);
      for (const key of ['ArrowUp', 'ArrowDown']) {
        const arrow = { key, preventDefault: jest.fn() } as unknown as KeyboardEvent;
        expect(instance.handleKeydown(arrow)).toBe(false);
        expect(arrow.preventDefault).not.toHaveBeenCalled();
      }
      expect(instance.handleKeydown(enter)).toBe(true);
      expect(enter.preventDefault).toHaveBeenCalledTimes(1);
      expect(instance.handleKeydown(tab)).toBe(false);
      expect(inputEl.value).toBe('/unmatched');
      expect(callbacks.onSelect).not.toHaveBeenCalled();
    } finally {
      instance.destroy();
      await discovery.load();
      discovery.invalidate();
    }
  });

  it('dispatches the selected session action without inserting a command or replacing the remaining draft', () => {
    const run = jest.fn();
    const canRun = jest.fn().mockReturnValue(true);
    const instance = new SlashCommandDropdown(containerEl, inputEl, callbacks, {
      sessionActions: [{ name: 'plan', description: 'Plan next turn', label: 'Switch mode', canRun, run }],
    });
    try {
      inputEl.value = '/pl my draft';
      inputEl.selectionStart = 3;
      instance.handleInputChange();
      expect(getRenderedCommandNames(containerEl)).toEqual(['plan']);
      expect(containerEl.querySelectorAll('.claudian-slash-group-heading')[0]?.textContent).toBe('Session actions');
      expect(containerEl.querySelectorAll('.claudian-slash-action')[0]?.textContent).toBe('Switch mode');
      const event = { key: 'Enter', preventDefault: jest.fn() } as unknown as KeyboardEvent;

      canRun.mockReturnValue(false);
      instance.handleKeydown(event);
      expect(inputEl.value).toBe('/pl my draft');
      expect(run).not.toHaveBeenCalled();

      canRun.mockReturnValue(true);
      instance.handleInputChange();
      instance.handleKeydown(event);
      expect(inputEl.value).toBe('my draft');
      expect(run).toHaveBeenCalledTimes(1);
      expect(callbacks.onSelect).not.toHaveBeenCalled();
    } finally {
      instance.destroy();
    }
  });

  it.each([
    ['/clear keep', 3, '/clear keep', 7],
    ['/clear', 3, '/clear ', 7],
    ['/clear\nkeep', 3, '/clear \nkeep', 7],
  ])('replaces the whole command token in %j and preserves the following draft', (value, cursor, expected, caret) => {
    inputEl.value = value;
    inputEl.selectionStart = cursor;
    dropdown.handleInputChange();

    expect(dropdown.handleKeydown({ key: 'Enter', preventDefault: jest.fn() } as unknown as KeyboardEvent)).toBe(true);
    expect(inputEl.value).toBe(expected);
    expect(inputEl.selectionStart).toBe(caret);
    expect(callbacks.onSelect).toHaveBeenCalledWith(expect.objectContaining({ name: 'clear' }));
  });

  it.each([
    { start: 2, end: 2, key: 'Enter' },
    { start: 3, end: 6, key: 'Tab' },
  ])('does not accept a stale slash action after moving the selection ($key)', ({ start, end, key }) => {
    const run = jest.fn();
    const instance = new SlashCommandDropdown(containerEl, inputEl, callbacks, {
      sessionActions: [{ name: 'plan', description: 'Plan', label: 'Switch mode', canRun: () => true, run }],
    });
    try {
      inputEl.value = '/pl keep';
      inputEl.selectionStart = inputEl.selectionEnd = 3;
      instance.handleInputChange();
      expect(instance.isVisible()).toBe(true);
      inputEl.selectionStart = start;
      inputEl.selectionEnd = end;
      instance.handleKeydown({ key, preventDefault: jest.fn() } as unknown as KeyboardEvent);
      expect(run).not.toHaveBeenCalled();
      expect(inputEl.value).toBe('/pl keep');
      expect(instance.isVisible()).toBe(false);
    } finally {
      instance.destroy();
    }
  });

  it('keeps the draft intact if the caret leaves the command token before selection', () => {
    inputEl.value = '/cl keep';
    inputEl.selectionStart = 3;
    dropdown.handleInputChange();
    inputEl.selectionStart = inputEl.value.length;

    expect(dropdown.handleKeydown({ key: 'Enter', preventDefault: jest.fn() } as unknown as KeyboardEvent)).toBe(true);
    expect(inputEl.value).toBe('/cl keep');
    expect(dropdown.isVisible()).toBe(false);
    expect(callbacks.onSelect).not.toHaveBeenCalled();
  });

  it.each([
    { key: 'Enter', shiftKey: true },
    { key: 'Tab', shiftKey: true },
    { key: 'Tab', ctrlKey: true },
    { key: 'Tab', metaKey: true },
    { key: 'Tab', altKey: true },
    { key: 'Enter', isComposing: true },
  ])('leaves modified or composing key presses to the input (%j)', keys => {
    inputEl.value = '/cl';
    inputEl.selectionStart = 3;
    dropdown.handleInputChange();
    const event = { ...keys, preventDefault: jest.fn() } as unknown as KeyboardEvent;

    expect(dropdown.handleKeydown(event)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(inputEl.value).toBe('/cl');
    expect(callbacks.onSelect).not.toHaveBeenCalled();
  });

  it('can exclude chat-action built-ins while retaining provider entries', async () => {
    const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);
    const store = createEntryDiscovery(getProviderEntries);
    const dropdownWithoutBuiltIns = new SlashCommandDropdown(
      containerEl,
      inputEl,
      callbacks,
      {
        providerConfig: CLAUDE_CONFIG,
        providerDiscovery: store,
        includeBuiltIns: false,
      },
    );

    inputEl.value = '/';
    inputEl.selectionStart = 1;
    dropdownWithoutBuiltIns.handleInputChange();
    expect(store.getSnapshot().status).toBe('loading');
    await store.load();

    const commandNames = getRenderedCommandNames(containerEl);
    expect(commandNames).toEqual(expect.arrayContaining([
      'commit',
      'pr',
    ]));
    expect(commandNames).not.toContain('clear');
    expect(commandNames).not.toContain('add-dir');

    dropdownWithoutBuiltIns.destroy();
  });

  describe('search result ranking', () => {
    it('reopens for a live provider entry after an empty search auto-hides', async () => {
      const store = createEntryDiscovery(async () => []);
      const instance = new SlashCommandDropdown(containerEl, inputEl, callbacks, {
        providerConfig: CLAUDE_CONFIG, providerDiscovery: store, includeBuiltIns: false,
      });
      inputEl.value = '/x';
      inputEl.selectionStart = inputEl.value.length;
      instance.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();
      instance.hide();
      expect(instance.isVisible()).toBe(false);

      store.publish({ status: 'ready', items: [makeEntry('xylophone')] });
      expect(instance.isVisible()).toBe(true);
      expect(getRenderedCommandNames(containerEl)).toEqual(['xylophone']);
      instance.destroy();
    });

    it('keeps the selected command when live entries arrive', async () => {
      const store = createEntryDiscovery(async () => [makeEntry('beta'), makeEntry('gamma')]);
      const instance = new SlashCommandDropdown(containerEl, inputEl, callbacks, {
        providerConfig: CLAUDE_CONFIG, providerDiscovery: store, includeBuiltIns: false,
      });
      inputEl.value = '/';
      inputEl.selectionStart = 1;
      instance.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();
      instance.handleKeydown({ key: 'ArrowDown', preventDefault: jest.fn() } as any);
      store.publish({ status: 'ready', items: [makeEntry('alpha'), makeEntry('beta'), makeEntry('gamma')] });
      expect(getRenderedCommandNames(containerEl)).toEqual(['alpha', 'beta', 'gamma']);
      instance.handleKeydown({ key: 'Enter', preventDefault: jest.fn() } as any);
      expect(callbacks.onSelect).toHaveBeenCalledWith(expect.objectContaining({ name: 'gamma' }));
      instance.destroy();
    });
    it('ranks exact, prefix, substring, then description matches', async () => {
      const entries = [
        makeEntry('my-paper-writer', 'Substring match'),
        makeEntry('paper-writer-long', 'Prefix match'),
        makeEntry('alpha-helper', 'Description mentions paper-writer'),
        makeEntry('paper-writer', 'Exact match'),
      ];
      const store = createEntryDiscovery(async () => entries);
      const dropdownWithEntries = new SlashCommandDropdown(
        containerEl,
        inputEl,
        callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store },
      );

      inputEl.value = '/paper-writer';
      inputEl.selectionStart = 13;
      dropdownWithEntries.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      expect(getRenderedCommandNames(containerEl)).toEqual([
        'paper-writer',
        'paper-writer-long',
        'my-paper-writer',
        'alpha-helper',
      ]);
      dropdownWithEntries.destroy();
    });

    it('orders the empty query by group and sorts names within each group', async () => {
      const store = createEntryDiscovery(async () => [
        makeEntry('zebra'),
        makeEntry('alpha'),
      ]);
      const dropdownWithEntries = new SlashCommandDropdown(
        containerEl,
        inputEl,
        callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store },
      );

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      dropdownWithEntries.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      expect(getRenderedCommandNames(containerEl)).toEqual(['add-dir', 'clear', 'alpha', 'zebra']);
      dropdownWithEntries.destroy();
    });
  });

  describe('setEnabled', () => {
    it('should not show dropdown when disabled', async () => {
      dropdown.setEnabled(false);

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      dropdown.handleInputChange();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(dropdown.isVisible()).toBe(false);
      expect(getRenderedCommandNames(containerEl)).toEqual([]);
    });

    it('should hide dropdown when disabling while visible', async () => {
      inputEl.value = '/';
      inputEl.selectionStart = 1;
      dropdown.handleInputChange();
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(dropdown.isVisible()).toBe(true);

      dropdown.setEnabled(false);

      expect(dropdown.isVisible()).toBe(false);
    });
  });

  describe('hidden commands filtering', () => {
    it('should filter out user-hidden commands from provider entries', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);
      const hiddenCommands = new Set(['commit', 'pr']);

      const store = createEntryDiscovery(getProviderEntries);
      const dropdownWithHidden = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { hiddenCommands, providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      dropdownWithHidden.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      const commandNames = getRenderedCommandNames(containerEl);
      expect(commandNames).not.toContain('commit');
      expect(commandNames).not.toContain('pr');
      expect(commandNames).toContain('review');
      expect(commandNames).toContain('my-custom');

      dropdownWithHidden.destroy();
    });

    it('should NOT filter out built-in commands even if in hiddenCommands', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);
      const hiddenCommands = new Set(['clear', 'add-dir']);

      const store = createEntryDiscovery(getProviderEntries);
      const dropdownWithHidden = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { hiddenCommands, providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      dropdownWithHidden.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      const commandNames = getRenderedCommandNames(containerEl);
      expect(commandNames).toContain('clear');
      expect(commandNames).toContain('add-dir');

      dropdownWithHidden.destroy();
    });
  });

  describe('deduplication', () => {
    it('should deduplicate commands by name (built-in takes priority)', async () => {
      const entriesWithDuplicate: ProviderCommandEntry[] = [
        makeEntry('clear', 'Provider clear command'),
        makeEntry('commit', 'Create commit'),
      ];
      const getProviderEntries = jest.fn().mockResolvedValue(entriesWithDuplicate);

      const store = createEntryDiscovery(getProviderEntries);
      const dropdownWithEntries = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/cle';
      inputEl.selectionStart = 4;
      dropdownWithEntries.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      const items = getRenderedItems(containerEl);
      const clearItems = items.filter(i => i.name === 'clear');
      expect(clearItems).toHaveLength(1);
      expect(clearItems[0].description).toBe('Start a new conversation');

      dropdownWithEntries.destroy();
    });
  });

  describe('provider entry caching', () => {
    it('should cache entries after first successful fetch', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);

      const store = createEntryDiscovery(getProviderEntries);
      const d = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      d.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      inputEl.value = '/c';
      inputEl.selectionStart = 2;
      d.handleInputChange();

      expect(getProviderEntries).toHaveBeenCalledTimes(1);
      d.destroy();
    });

  });

  describe('setHiddenCommands', () => {
    it('should update hidden commands set', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);

      const store = createEntryDiscovery(getProviderEntries);
      const d = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      d.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      expect(getRenderedCommandNames(containerEl)).toContain('commit');

      d.setHiddenCommands(new Set(['commit']));

      inputEl.value = '/c';
      inputEl.selectionStart = 2;
      d.handleInputChange();

      expect(getRenderedCommandNames(containerEl)).not.toContain('commit');

      d.destroy();
    });
  });

  describe('handleInputChange', () => {
    it('should hide dropdown when no valid trigger is found', () => {
      inputEl.value = 'text without trigger';
      inputEl.selectionStart = 20;
      dropdown.handleInputChange();

      expect(callbacks.onHide).toHaveBeenCalled();
    });

    it('should hide dropdown when whitespace follows command', () => {
      inputEl.value = '/clear ';
      inputEl.selectionStart = 7;
      dropdown.handleInputChange();

      expect(callbacks.onHide).toHaveBeenCalled();
    });

    it('should show dropdown when / is at position 0', () => {
      inputEl.value = '/';
      inputEl.selectionStart = 1;
      dropdown.handleInputChange();

      expect(containerEl.children.length).toBeGreaterThan(0);
    });
  });

  describe('handleKeydown', () => {
    it('should return false when dropdown is not visible', () => {
      const event = { key: 'ArrowDown', preventDefault: jest.fn() } as any;
      const handled = dropdown.handleKeydown(event);

      expect(handled).toBe(false);
      expect(event.preventDefault).not.toHaveBeenCalled();
    });
  });

  describe('isVisible', () => {
    it('should return false initially', () => {
      expect(dropdown.isVisible()).toBe(false);
    });
  });

  describe('hide', () => {
    it('should call onHide callback', () => {
      dropdown.hide();
      expect(callbacks.onHide).toHaveBeenCalled();
    });
  });

  describe('destroy', () => {
    it('should remove input event listener', () => {
      dropdown.destroy();
      expect(inputEl.removeEventListener).toHaveBeenCalledWith('input', expect.any(Function));
    });
  });

  describe('search filtering', () => {
    it('should filter commands by name', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);

      const store = createEntryDiscovery(getProviderEntries);
      const d = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/com';
      inputEl.selectionStart = 4;
      d.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      const commandNames = getRenderedCommandNames(containerEl);
      expect(commandNames).toContain('commit');
      expect(commandNames).not.toContain('pr');

      d.destroy();
    });

    it('should filter commands by description', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);

      const store = createEntryDiscovery(getProviderEntries);
      const d = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/pull';
      inputEl.selectionStart = 5;
      d.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      expect(getRenderedCommandNames(containerEl)).toContain('pr');

      d.destroy();
    });

    it('should hide dropdown when search has no matches', () => {
      inputEl.value = '/xyz123nonexistent';
      inputEl.selectionStart = 18;
      dropdown.handleInputChange();

      expect(callbacks.onHide).toHaveBeenCalled();
    });

    it('should sort results alphabetically', async () => {
      const getProviderEntries = jest.fn().mockResolvedValue(PROVIDER_ENTRIES);

      const store = createEntryDiscovery(getProviderEntries);
      const d = new SlashCommandDropdown(
        containerEl, inputEl, callbacks,
        { providerConfig: CLAUDE_CONFIG, providerDiscovery: store }
      );

      inputEl.value = '/';
      inputEl.selectionStart = 1;
      d.handleInputChange();
      expect(store.getSnapshot().status).toBe('loading');
      await store.load();

      const names = getRenderedCommandNames(containerEl);
      const sortedNames = [...names].sort();
      expect(names).toEqual(sortedNames);

      d.destroy();
    });
  });
});

describe('SlashCommandDropdown fixed positioning', () => {
  let containerEl: any;
  let inputEl: any;
  let dropdown: SlashCommandDropdown;

  function fixedDropdownEl(): any {
    return containerEl.children.find((el: any) => el.hasClass('claudian-slash-dropdown-fixed'));
  }

  beforeEach(() => {
    containerEl = createMockEl();
    inputEl = createMockInput();
    Object.assign(inputEl.ownerDocument.defaultView, { innerWidth: 1024, innerHeight: 768 });
    dropdown = new SlashCommandDropdown(containerEl, inputEl, createMockCallbacks(), { fixed: true });
    inputEl.value = '/';
    inputEl.selectionStart = 1;
  });

  afterEach(() => {
    dropdown.destroy();
  });

  it('opens below and clamps the list when the input sits near the top', async () => {
    inputEl.ownerDocument.defaultView.innerHeight = 300;
    inputEl.getBoundingClientRect = () => ({
      top: 100, bottom: 140, left: 10, width: 320, height: 40, right: 330, x: 10, y: 100, toJSON() {},
    });
    dropdown.handleInputChange();
    await new Promise(resolve => setTimeout(resolve, 0));
    const dropdownEl = fixedDropdownEl();
    dropdownEl.querySelectorAll('.claudian-slash-scroll')[0].scrollHeight = 200;
    dropdownEl.querySelectorAll('.claudian-slash-scroll')[0].clientHeight = 80;
    dropdownEl.clientHeight = 100;
    dropdownEl.offsetHeight = 100;

    dropdown.handleInputChange();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dropdownEl.style['--claudian-fixed-dropdown-top']).toBe('148px');
    expect(dropdownEl.style['--claudian-fixed-dropdown-bottom']).toBe('auto');
    expect(dropdownEl.style['--claudian-fixed-dropdown-max-height']).toBe('144px');
  });

  it('opens above when the input sits near the bottom', async () => {
    inputEl.ownerDocument.defaultView.innerHeight = 800;
    inputEl.getBoundingClientRect = () => ({
      top: 700, bottom: 740, left: 10, width: 320, height: 40, right: 330, x: 10, y: 700, toJSON() {},
    });
    dropdown.handleInputChange();
    await new Promise(resolve => setTimeout(resolve, 0));
    const dropdownEl = fixedDropdownEl();
    dropdownEl.querySelectorAll('.claudian-slash-scroll')[0].scrollHeight = 200;
    dropdownEl.querySelectorAll('.claudian-slash-scroll')[0].clientHeight = 80;
    dropdownEl.clientHeight = 100;
    dropdownEl.offsetHeight = 100;

    dropdown.handleInputChange();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dropdownEl.style['--claudian-fixed-dropdown-top']).toBe('auto');
    expect(dropdownEl.style['--claudian-fixed-dropdown-bottom']).toBe('108px');
    expect(dropdownEl.style['--claudian-fixed-dropdown-max-height']).toBe('300px');
  });

  it('fits a narrow input near the right edge inside its viewport', () => {
    inputEl.ownerDocument.defaultView.innerWidth = 400;
    inputEl.getBoundingClientRect = () => ({
      top: 200, bottom: 240, left: 250, width: 130, height: 40, right: 380, x: 250, y: 200, toJSON() {},
    });

    dropdown.handleInputChange();

    expect(fixedDropdownEl().style['--claudian-fixed-dropdown-width']).toBe('280px');
    expect(fixedDropdownEl().style['--claudian-fixed-dropdown-left']).toBe('112px');
  });
});
