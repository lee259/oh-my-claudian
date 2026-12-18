/** @jest-environment jsdom */

jest.mock('obsidian', () => ({
  Notice: jest.fn(),
  Setting: class MockSetting {
    settingEl: HTMLElement;

    constructor(container: HTMLElement) {
      this.settingEl = document.createElement('div');
      container.append(this.settingEl);
    }

    addClass(className: string): void {
      this.settingEl.classList.add(className);
    }

    setDesc(): this { return this; }
    setHeading(): this { return this; }
    setName(): this { return this; }
  },
}));

import { waitFor } from '@testing-library/dom';
import { Notice } from 'obsidian';
import { act } from 'preact/test-utils';

import { type ProviderModelPickerState,renderProviderModelPicker } from '@/shared/settings/ProviderModelPicker';

beforeAll(() => {
  const prototype = HTMLElement.prototype as unknown as {
    createDiv(this: HTMLElement, options?: { cls?: string }): HTMLDivElement;
  };
  prototype.createDiv = function createDiv(this: HTMLElement, options = {}): HTMLDivElement {
    const element = document.createElement('div');
    if (options.cls) element.className = options.cls;
    this.append(element);
    return element;
  };
});

function createPickerState(): ProviderModelPickerState {
  return {
    aliases: {},
    discoveredCount: 3,
    models: [
      { id: 'claude-sonnet', name: 'Claude Sonnet', providerKey: 'anthropic', providerLabel: 'Anthropic' },
      { id: 'gpt-5', name: 'GPT 5', providerKey: 'openai', providerLabel: 'OpenAI' },
      { id: 'gpt-5-mini', name: 'GPT 5 Mini', providerKey: 'openai', providerLabel: 'OpenAI' },
    ],
    selectedIds: ['claude-sonnet'],
  };
}

describe('ProviderModelPicker public renderer', () => {
  it('keeps model selection controls when alias editing is unavailable', async () => {
    const container = document.createElement('div');
    const state = createPickerState();
    const onSelectedIdsChange = jest.fn(async (selectedIds: string[]) => {
      state.selectedIds = selectedIds;
    });
    const picker = renderProviderModelPicker({
      container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
      loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
      onAliasesChange: async () => {}, onSelectedIdsChange, providerName: 'Test', showAliases: false,
    });
    try {
      expect(container.querySelector('.claudian-provider-model-picker-selected-name')?.textContent).toBe('Claude Sonnet');
      expect(container.querySelector('.claudian-provider-model-picker-selected-alias-field')).toBeNull();
      const remove = container.querySelector<HTMLButtonElement>('.claudian-provider-model-picker-selected-remove');
      if (!remove) throw new Error('Expected a selected model remove control');
      await act(async () => { remove.click(); });
      expect(onSelectedIdsChange).toHaveBeenCalledWith([]);
    } finally {
      picker.dispose();
    }
  });

  it.each(['__proto__', 'constructor', 'toString'])('edits and clears the own alias for %s', async modelId => {
    const container = document.body.appendChild(document.createElement('div'));
    const state = createPickerState();
    state.models = [{ id: modelId, name: 'Native model' }];
    state.selectedIds = [modelId];
    const onAliasesChange = jest.fn(async aliases => { state.aliases = aliases; });
    const picker = renderProviderModelPicker({
      container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
      loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
      onAliasesChange, onSelectedIdsChange: async () => {}, providerName: 'Test',
    });
    try {
      const input = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!;
      expect(input.value).toBe('');
      await act(async () => {
        input.focus();
        input.value = 'My alias';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { input.blur(); });
      expect(Object.hasOwn(state.aliases, modelId)).toBe(true);
      expect(JSON.parse(JSON.stringify(state.aliases))[modelId]).toBe('My alias');
      expect(Object.getPrototypeOf(state.aliases)).toBe(Object.prototype);
      await act(async () => { picker.refresh(); });
      expect(input.value).toBe('My alias');
      await act(async () => {
        input.focus(); input.value = 'Discard';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(input.value).toBe('My alias');
      expect(onAliasesChange).toHaveBeenCalledTimes(1);
      await act(async () => {
        input.focus(); input.value = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { input.blur(); });
      expect(Object.hasOwn(state.aliases, modelId)).toBe(false);
      expect(Object.getPrototypeOf(state.aliases)).toBe(Object.prototype);
    } finally { picker.dispose(); container.remove(); }
  });

  it('retains a focused alias draft and caret across refresh, then saves on Enter', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    const state = createPickerState();
    const onAliasesChange = jest.fn(async aliases => { state.aliases = aliases; });
    const picker = renderProviderModelPicker({
      container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
      loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
      onAliasesChange, onSelectedIdsChange: async () => {}, providerName: 'Test',
    });
    try {
      const alias = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!;
      await act(async () => {
        alias.focus();
        alias.value = ' My draft ';
        alias.dispatchEvent(new Event('input', { bubbles: true }));
      });
      alias.setSelectionRange(2, 5, 'backward');
      picker.refresh();
      expect(document.activeElement).toBe(alias);
      expect(alias.value).toBe(' My draft ');
      expect([alias.selectionStart, alias.selectionEnd, alias.selectionDirection]).toEqual([2, 5, 'backward']);
      expect(onAliasesChange).not.toHaveBeenCalled();
      await act(async () => {
        alias.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      });
      expect(onAliasesChange).toHaveBeenCalledWith({ 'claude-sonnet': 'My draft' });
      await waitFor(() => expect(alias.value).toBe('My draft'));
    } finally {
      picker.dispose(); container.remove();
    }
  });

  it.each(['Enter', 'Escape'])('leaves composing %s to the model alias input', async key => {
    const container = document.body.appendChild(document.createElement('div'));
    const state = createPickerState();
    state.aliases = { 'claude-sonnet': 'Original' };
    const onAliasesChange = jest.fn(async () => {});
    const picker = renderProviderModelPicker({
      container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
      loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
      onAliasesChange, onSelectedIdsChange: async () => {}, providerName: 'Test',
    });
    try {
      const alias = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!;
      alias.focus();
      alias.value = 'mo';
      alias.dispatchEvent(new Event('input', { bubbles: true }));
      const event = new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true });
      await act(async () => { alias.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(alias);
      expect(alias.value).toBe('mo');
      expect(onAliasesChange).not.toHaveBeenCalled();
    } finally { picker.dispose(); container.remove(); }
  });

  it('cancels the refreshed alias draft on Escape and follows later saved aliases', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    const state = createPickerState();
    state.aliases = { 'claude-sonnet': 'Original' };
    const onAliasesChange = jest.fn(async () => {});
    const picker = renderProviderModelPicker({
      container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
      loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
      onAliasesChange, onSelectedIdsChange: async () => {}, providerName: 'Test',
    });
    try {
      const alias = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!;
      await act(async () => {
        alias.focus(); alias.value = 'Discard me';
        alias.dispatchEvent(new Event('input', { bubbles: true }));
      });
      picker.refresh();
      expect(alias.value).toBe('Discard me');
      await act(async () => {
        alias.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(alias.value).toBe('Original');
      expect(onAliasesChange).not.toHaveBeenCalled();
      state.aliases = { 'claude-sonnet': 'External update' };
      picker.refresh();
      expect(alias.value).toBe('External update');
    } finally {
      picker.dispose(); container.remove();
    }
  });

  it('filters the catalog by search text and provider', async () => {
    const container = document.createElement('div');
    const state = createPickerState();
    const picker = renderProviderModelPicker({
      container,
      emptyCatalogText: 'empty',
      failedCatalogText: 'failed',
      getState: () => state,
      loadCatalog: async () => 'loaded',
      loadingCatalogText: 'loading',
      modifier: 'test',
      onAliasesChange: async () => {},
      onSelectedIdsChange: async () => {},
      providerName: 'Test',
    });
    expect(container.querySelector('.claudian-provider-model-picker-setting')).not.toBeNull();
    expect(container.querySelector('.claudian-provider-model-picker-summary-value')?.textContent).toBe('1');
    expect(container.querySelector('.claudian-provider-model-picker-selected-default')).toBeNull();
    expect(container.querySelector('.claudian-provider-model-picker-selected-name')?.textContent).toBe('Claude Sonnet');
    expect(container.querySelector('.claudian-provider-model-picker-selected-alias-field')).not.toBeNull();

    const search = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-search');
    const provider = container.querySelector<HTMLSelectElement>('.claudian-provider-model-picker-provider');
    if (!search || !provider) throw new Error('Expected model filters');

    search.value = 'mini';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    expect([...container.querySelectorAll('.claudian-provider-model-picker-row-name')]
      .map(element => element.textContent)).toEqual(['GPT 5 Mini']);

    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    provider.value = 'anthropic';
    provider.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    expect([...container.querySelectorAll('.claudian-provider-model-picker-row-name')]
      .map(element => element.textContent)).toEqual(['Claude Sonnet']);
    picker.dispose();
  });

  it('distinguishes the provider named all from the unfiltered catalog', async () => {
    const container = document.createElement('div');
    const state = createPickerState();
    state.models = [...state.models, { id: 'all/local', name: 'Local', providerKey: 'all', providerLabel: 'Local provider' }];
    const picker = renderProviderModelPicker({
      container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
      loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
      onAliasesChange: async () => {}, onSelectedIdsChange: async () => {}, providerName: 'Test',
    });
    try {
      const filter = container.querySelector<HTMLSelectElement>('.claudian-provider-model-picker-provider')!;
      const names = () => [...container.querySelectorAll('.claudian-provider-model-picker-row-name')]
        .map(row => row.textContent);
      filter.value = 'all';
      filter.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      expect(names()).toEqual(['Local']);
      filter.selectedIndex = 0;
      filter.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
      expect(names()).toHaveLength(state.models.length);
    } finally { picker.dispose(); }
  });

  it('persists selection, removal, clearing, and keyboard reordering through callbacks', async () => {
    const container = document.createElement('div');
    const state = createPickerState();
    const onSelectedIdsChange = jest.fn(async (selectedIds: string[]) => {
      state.selectedIds = selectedIds;
    });
    const picker = renderProviderModelPicker({
      container,
      emptyCatalogText: 'empty',
      failedCatalogText: 'failed',
      getState: () => state,
      loadCatalog: async () => 'loaded',
      loadingCatalogText: 'loading',
      modifier: 'test',
      onAliasesChange: async () => {},
      onSelectedIdsChange,
      providerName: 'Test',
    });

    const checkbox = container.querySelector<HTMLInputElement>(
      '.claudian-provider-model-picker-row[title="gpt-5"] input[type="checkbox"]',
    );
    if (!checkbox) throw new Error('Expected a catalog model checkbox');
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    expect(onSelectedIdsChange).toHaveBeenLastCalledWith(['claude-sonnet', 'gpt-5']);

    const firstDragHandle = container.querySelector<HTMLButtonElement>(
      '.claudian-provider-model-picker-selected-drag',
    );
    if (!firstDragHandle) throw new Error('Expected a selected model reorder control');
    firstDragHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await Promise.resolve();
    expect(onSelectedIdsChange).toHaveBeenLastCalledWith(['gpt-5', 'claude-sonnet']);

    const removeButton = container.querySelector<HTMLButtonElement>(
      '.claudian-provider-model-picker-selected-remove',
    );
    if (!removeButton) throw new Error('Expected a selected model remove control');
    removeButton.click();
    await Promise.resolve();
    expect(onSelectedIdsChange).toHaveBeenLastCalledWith(['claude-sonnet']);

    const clearButton = container.querySelector<HTMLButtonElement>(
      '.claudian-provider-model-picker-selected-clear',
    );
    if (!clearButton) throw new Error('Expected a clear-all control');
    clearButton.click();
    await Promise.resolve();
    expect(onSelectedIdsChange).toHaveBeenLastCalledWith([]);
    picker.dispose();
  });

  it('reports catalog refresh state and disposes its rendered root', async () => {
    const container = document.createElement('div');
    const loadCatalog = jest.fn(async () => 'failed' as const);
    const picker = renderProviderModelPicker({
      container,
      checkCatalogFreshnessWhenCached: true,
      emptyCatalogText: 'empty',
      failedCatalogText: 'failed',
      getState: createPickerState,
      loadCatalog,
      loadingCatalogText: 'loading',
      modifier: 'test',
      onAliasesChange: async () => {},
      onSelectedIdsChange: async () => {},
      providerName: 'Test',
    });

    const catalog = container.querySelector<HTMLDetailsElement>('.claudian-provider-model-picker-catalog');
    if (!catalog) throw new Error('Expected a model catalog disclosure');
    catalog.open = true;
    catalog.dispatchEvent(new Event('toggle'));
    await Promise.resolve();
    expect(loadCatalog).toHaveBeenLastCalledWith(false);

    container.querySelector<HTMLButtonElement>('.claudian-provider-model-picker-action')?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(loadCatalog).toHaveBeenCalledWith(true);
    expect(loadCatalog).toHaveBeenCalledTimes(2);
    expect(container.querySelector('.claudian-provider-model-picker')?.getAttribute('data-catalog-status'))
      .toBe('failed');

    picker.dispose();
    expect(container.querySelector('.claudian-provider-model-picker')).toBeNull();
    expect(container.querySelector('.claudian-provider-model-picker-mount')).toBeNull();
  });
});

it('keeps both aliases when a second field blurs before the first save finishes', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const state = createPickerState();
  state.selectedIds.push('gpt-5');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const picker = renderProviderModelPicker({
    container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
    loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
    onAliasesChange: async aliases => {
      await pending;
      state.aliases = aliases;
    },
    onSelectedIdsChange: async () => {}, providerName: 'Test',
  });
  try {
    const inputs = container.querySelectorAll<HTMLInputElement>('.claudian-provider-model-picker-selected-alias');
    for (const [index, label] of ['First', 'Second'].entries()) {
      await act(async () => {
        const input = inputs[index];
        input.focus();
        input.value = label;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.blur();
      });
    }
    // Cancelling another edit must not enqueue a rollback of the first pending save.
    await act(async () => {
      const input = inputs[0];
      input.focus();
      input.value = 'Discard';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => { release(); });
    await waitFor(() => expect(state.aliases).toEqual({ 'claude-sonnet': 'First', 'gpt-5': 'Second' }));
  } finally {
    release();
    picker.dispose();
    container.remove();
  }
});

it('keeps the failed alias for retry without blocking later saves', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const state = createPickerState();
  const save = jest.fn(async (aliases: Record<string, string>) => { state.aliases = aliases; })
    .mockRejectedValueOnce(new Error('private write error'));
  container.classList.add('claudian-settings');
  const mount = (modifier = 'test') => renderProviderModelPicker({
    container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
    loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier,
    onAliasesChange: save, onSelectedIdsChange: async () => {}, providerName: 'Test',
  });
  let picker = mount();
  try {
    let input = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!;
    await act(async () => {
      input.focus();
      input.value = 'Retry me';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.blur();
    });
    await waitFor(() => expect(Notice).toHaveBeenCalledWith('Could not save model alias. Try again.'));
    picker.refresh();
    expect(input.value).toBe('Retry me');
    picker.dispose();
    picker = mount('other');
    expect(container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!.value).toBe('');
    picker.dispose();
    picker = mount();
    input = container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!;
    expect(input.value).toBe('Retry me');
    await act(async () => { input.focus(); input.blur(); });
    await waitFor(() => expect(state.aliases).toEqual({ 'claude-sonnet': 'Retry me' }));
    state.aliases = { 'claude-sonnet': 'External update' };
    await waitFor(() => {
      picker.refresh();
      expect(input.value).toBe('External update');
    });
    picker.dispose();
    picker = mount();
    expect(container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-selected-alias')!.value).toBe('External update');
  } finally { picker.dispose(); container.remove(); }
});

it('restores the committed checkbox after a failed save and permits a retry', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const state = createPickerState();
  const onModelSelected = jest.fn().mockResolvedValue(undefined);
  const onSelectedIdsChange = jest.fn(async (ids: string[]) => { state.selectedIds = ids; })
    .mockRejectedValueOnce(new Error('Model selection failed'));
  const picker = renderProviderModelPicker({
    container, emptyCatalogText: 'empty', failedCatalogText: 'failed', getState: () => state,
    loadCatalog: async () => 'loaded', loadingCatalogText: 'loading', modifier: 'test',
    onAliasesChange: async () => {}, onSelectedIdsChange, onModelSelected, providerName: 'Test',
  });
  const checkbox = () => container.querySelector<HTMLInputElement>('.claudian-provider-model-picker-row[title="gpt-5"] input')!;
  try {
    await act(async () => { checkbox().click(); });
    expect(onSelectedIdsChange).toHaveBeenCalledWith(['claude-sonnet', 'gpt-5']);
    expect(onModelSelected).not.toHaveBeenCalled();
    expect(checkbox().checked).toBe(false);
    await act(async () => { checkbox().click(); });
    expect(checkbox().checked).toBe(true);
    await waitFor(() => expect(onModelSelected).toHaveBeenCalledTimes(1));
  } finally {
    picker.dispose();
    container.remove();
  }
});
