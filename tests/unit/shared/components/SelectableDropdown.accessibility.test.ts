/** @jest-environment jsdom */

import { axe } from 'jest-axe';

import { SelectableDropdown } from '@/shared/components/SelectableDropdown';

// Obsidian's host helper is absent from jsdom's native elements.
HTMLElement.prototype.setText ??= function (text: string): void { this.textContent = text; };
HTMLElement.prototype.scrollIntoView ??= jest.fn();

it('exposes named suggestions and the keyboard-selected option on the native textarea', async () => {
  HTMLElement.prototype.scrollIntoView ??= jest.fn();
  const container = document.body.createDiv();
  const input = container.createEl('textarea', { attr: { 'aria-label': 'Message' } });
  const dropdown = new SelectableDropdown<string>(container, {
    listClassName: 'suggestions', itemClassName: 'suggestion', emptyClassName: 'empty',
    accessibility: { inputEl: input, label: 'Input suggestions' },
  });
  try {
    dropdown.render({ items: ['First', 'Second'], selectedIndex: 0, emptyText: 'No suggestions', renderItem: (item, el) => el.textContent = item });
    const list = container.querySelector('[role="listbox"]');
    const labelId = list?.getAttribute('aria-labelledby');
    expect(list?.hasAttribute('aria-label')).toBe(false);
    expect(labelId).toBeTruthy();
    expect(container.querySelector(`#${labelId}`)?.textContent).toBe('Input suggestions');
    expect(input.getAttribute('aria-controls')).toBe(list?.id);
    dropdown.moveSelection(1);
    const selected = container.querySelector('[role="option"][aria-selected="true"]');
    expect(selected?.textContent).toBe('Second');
    expect(input.getAttribute('aria-activedescendant')).toBe(selected?.id);
    expect(input.hasAttribute('aria-expanded')).toBe(false);
    expect((await axe(container)).violations).toEqual([]);
    dropdown.hide();
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    expect(input.hasAttribute('aria-controls')).toBe(false);
  } finally {
    dropdown.destroy(); container.remove();
  }
});

it('keeps popup IDs distinct and leaves the newer popup relationships intact', () => {
  const container = document.body.createDiv();
  const input = container.createEl('textarea');
  const create = () => new SelectableDropdown<string>(container, {
    listClassName: 'suggestions', itemClassName: 'suggestion', emptyClassName: 'empty',
    accessibility: { inputEl: input, label: 'Input suggestions' },
  });
  const first = create();
  const second = create();
  const render = (dropdown: SelectableDropdown<string>) => dropdown.render({ items: ['Option'], selectedIndex: 0, emptyText: 'Empty', renderItem: (item, el) => { el.textContent = item; } });
  try {
    render(first);
    const firstId = input.getAttribute('aria-controls');
    render(second);
    const secondId = input.getAttribute('aria-controls');
    const activeOption = input.getAttribute('aria-activedescendant');
    expect(firstId).not.toBe(secondId);
    first.destroy();
    expect(input.getAttribute('aria-controls')).toBe(secondId);
    expect(input.getAttribute('aria-activedescendant')).toBe(activeOption);
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    second.render({ items: [], selectedIndex: 0, emptyText: 'Empty', renderItem: () => undefined });
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    second.hide();
    expect(input.hasAttribute('aria-controls')).toBe(false);
    expect(input.hasAttribute('aria-autocomplete')).toBe(false);
  } finally {
    first.destroy(); second.destroy(); container.remove();
  }
});

it('resets the highlighted option after filtering a keyboard-navigated list', () => {
  const container = document.body.createDiv();
  const input = container.createEl('textarea');
  const dropdown = new SelectableDropdown<string>(container, {
    listClassName: 'suggestions', itemClassName: 'suggestion', emptyClassName: 'empty',
    accessibility: { inputEl: input, label: 'Input suggestions' },
  });
  const render = (items: string[]) => dropdown.render({
    items, selectedIndex: 0, emptyText: 'Empty',
    renderItem: (item, el) => { el.textContent = item; },
  });
  try {
    render(['First', 'Second']);
    dropdown.moveSelection(1);
    render(['First']);

    const selected = container.querySelector('.suggestion.selected');
    expect(selected?.textContent).toBe('First');
    expect(selected?.getAttribute('aria-selected')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBe(selected?.id);
  } finally {
    dropdown.destroy();
    container.remove();
  }
});

it('connects slash-command keyboard navigation and Escape to the rendered textarea relationships', async () => {
  const { SlashCommandDropdown } = await import('@/shared/components/SlashCommandDropdown');
  const container = document.body.createDiv();
  const input = container.createEl('textarea', { attr: { 'aria-label': 'Message' } });
  const dropdown = new SlashCommandDropdown(container, input, { onSelect: () => undefined, onHide: () => undefined });
  try {
    input.value = '/'; input.selectionStart = 1; input.selectionEnd = 1;
    input.dispatchEvent(new Event('input'));
    const first = input.getAttribute('aria-activedescendant');
    expect(first).toBeTruthy();
    expect(dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }))).toBe(true);
    expect(input.getAttribute('aria-activedescendant')).not.toBe(first);
    expect((await axe(container)).violations).toEqual([]);
    dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(dropdown.isVisible()).toBe(false);
    expect(input.hasAttribute('aria-activedescendant')).toBe(false);
    expect(input.hasAttribute('aria-controls')).toBe(false);
  } finally {
    dropdown.destroy(); container.remove();
  }
});

it('updates only the old and new suggestion rows on keyboard and pointer moves', () => {
  const container = document.body.createDiv();
  const input = container.createEl('textarea');
  const dropdown = new SelectableDropdown<string>(container, {
    listClassName: 'suggestions', itemClassName: 'suggestion', emptyClassName: 'empty',
    groupStyle: { groupClassName: 'group', headingClassName: 'heading' },
    accessibility: { inputEl: input, label: 'Commands' },
  });
  const observer = new MutationObserver(() => undefined);
  const render = (size: number, selectedIndex: number) => dropdown.render({
    items: Array.from({ length: size }, (_, i) => String(i)), selectedIndex, emptyText: 'Empty',
    getGroupLabel: item => Number(item) < 50 ? 'First' : 'Second',
    renderItem: (item, el) => { el.textContent = item; },
  });
  try {
    render(150, 49);
    const rows = container.querySelectorAll<HTMLElement>('[role="option"]');
    observer.observe(dropdown.getElement()!, { subtree: true, attributes: true, attributeFilter: ['aria-selected', 'class'] });
    const changed = () => new Set(observer.takeRecords().map(record => record.target));
    dropdown.moveSelection(1);
    const keyboardChanges = changed();
    expect(keyboardChanges.size).toBe(2);
    expect(keyboardChanges).toEqual(new Set([rows[49], rows[50]]));
    expect(input.getAttribute('aria-activedescendant')).toBe(rows[50].id);
    rows[149].dispatchEvent(new MouseEvent('mouseenter'));
    expect(changed()).toEqual(new Set([rows[50], rows[149]]));
    expect(input.getAttribute('aria-activedescendant')).toBe(rows[149].id);
    dropdown.moveSelection(1);
    expect(changed().size).toBe(0);

    render(3, 2);
    expect(container.querySelectorAll('[aria-selected="false"]')).toHaveLength(2);
    expect(container.querySelector('.selected')?.textContent).toBe('2');
    dropdown.moveSelection(-1);
    expect(container.querySelectorAll('.selected')).toHaveLength(1);
    expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe('1');
  } finally {
    observer.disconnect();
    dropdown.destroy();
    container.remove();
  }
});
