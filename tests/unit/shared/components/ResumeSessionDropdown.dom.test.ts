/** @jest-environment jsdom */

import { fireEvent, screen } from '@testing-library/dom';

import { ResumeSessionDropdown } from '@/shared/components/ResumeSessionDropdown';

describe('resume picker scrolling', () => {
  let dropdown: ResumeSessionDropdown;
  let list: HTMLElement;
  let ancestor: HTMLElement;
  let options: HTMLElement[];
  let scrollIntoView: jest.Mock;
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeEach(() => {
    scrollIntoView = jest.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    ancestor = document.body.appendChild(document.createElement('div'));
    ancestor.scrollTop = 120;
    const container = ancestor.appendChild(document.createElement('div'));
    const input = container.appendChild(document.createElement('textarea'));
    dropdown = new ResumeSessionDropdown(container, input, [1, 2, 3].map(index => ({
      id: `conv-${index}`, providerId: 'claude', title: `Chat ${index}`,
      createdAt: 1000, lastActivityAt: 4000 - index, messageCount: 1, preview: '',
    })), null, { onSelect: jest.fn(), onDismiss: jest.fn() });
    list = screen.getByRole('listbox');
    options = screen.getAllByRole('option');
    list.getBoundingClientRect = () => new DOMRect(0, 0, 300, 100);
    options.forEach((option, index) => {
      option.getBoundingClientRect = () => new DOMRect(0, index * 50 - list.scrollTop, 300, 50);
    });
  });

  afterEach(() => {
    dropdown.destroy();
    document.body.replaceChildren();
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  it('changes only the two affected rows when navigating a long list', () => {
    dropdown.updateConversations(Array.from({ length: 150 }, (_, index) => ({
      id: `conv-${index + 1}`, providerId: 'claude', title: `Chat ${index + 1}`,
      createdAt: 1000, lastActivityAt: 4000 - index, messageCount: 1, preview: '',
    })));
    const rows = list.querySelectorAll<HTMLElement>('[role="option"]');
    const observer = new MutationObserver(() => undefined);
    observer.observe(list, { subtree: true, attributes: true, attributeFilter: ['class', 'aria-selected'] });
    const changed = () => new Set(observer.takeRecords().map(record => record.target));
    try {
      dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
      const affected = changed();
      expect(affected.size).toBe(2);
      expect(affected).toEqual(new Set([rows[0], rows[1]]));
      fireEvent.mouseEnter(rows[80]);
      expect(changed().size).toBe(0);
      fireEvent.mouseMove(rows[80]);
      expect(changed()).toEqual(new Set([rows[1], rows[80]]));
      expect(list.querySelectorAll('.selected')).toHaveLength(1);
      expect(list.querySelector('[aria-selected="true"]')).toBe(rows[80]);
    } finally {
      observer.disconnect();
    }
  });

  it('updates hover selection without scrolling the list or workspace', () => {
    fireEvent.mouseEnter(options[2]);
    expect(options[2].getAttribute('aria-selected')).toBe('true');
    expect(list.scrollTop).toBe(0);
    expect(ancestor.scrollTop).toBe(120);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it.each(['shiftKey', 'ctrlKey', 'metaKey', 'altKey'])(
    'leaves modified Tab to native navigation: %s',
    modifier => {
      const event = new KeyboardEvent('keydown', { key: 'Tab', [modifier]: true, cancelable: true });
      expect(dropdown.handleKeydown(event)).toBe(false);
      expect(event.defaultPrevented).toBe(false);
      expect(dropdown.isVisible()).toBe(true);
    },
  );

  it('adds discovered sessions while preserving the selected conversation', () => {
    dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    dropdown.updateConversations([1, 2, 3, 4].map(index => ({
      id: `conv-${index}`, providerId: 'claude', title: `Chat ${index}`,
      createdAt: 1000, lastActivityAt: index === 4 ? 5000 : 4000 - index, messageCount: 1, preview: '',
    })));
    const selected = screen.getAllByRole('option').find(option => option.getAttribute('aria-selected') === 'true');
    expect(selected?.textContent).toContain('Chat 2');
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });

  it('shows loading while an empty native list is being discovered', () => {
    dropdown.updateConversations([], true);
    expect(screen.getByRole('listbox').textContent).toContain('Loading');
    dropdown.updateConversations([], false);
    expect(screen.getByRole('listbox').textContent).not.toContain('Loading');
  });

  it('retains keyboard selection when scrolling changes the row under a stationary pointer', () => {
    fireEvent.mouseEnter(options[2]);
    dropdown.handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
    fireEvent.mouseEnter(options[0]);
    expect(options[1].getAttribute('aria-selected')).toBe('true');
    fireEvent.mouseMove(options[0]);
    expect(options[0].getAttribute('aria-selected')).toBe('true');
    expect(list.scrollTop).toBe(0);
    expect(ancestor.scrollTop).toBe(120);
  });

  it('keeps keyboard selection visible by scrolling only its list in both directions', () => {
    const arrow = (key: string) => dropdown.handleKeydown(new KeyboardEvent('keydown', { key }));
    arrow('ArrowDown');
    expect(list.scrollTop).toBe(0);
    arrow('ArrowDown');
    expect(list.scrollTop).toBe(50);
    arrow('ArrowUp');
    arrow('ArrowUp');
    expect(list.scrollTop).toBe(0);
    expect(ancestor.scrollTop).toBe(120);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});

it('owns and restores the accessible composer textbox while the resume list is open', () => {
  const container = document.body.createDiv();
  const textbox = container.createDiv();
  textbox.setAttribute('aria-autocomplete', 'both');
  const input = Object.assign(container.createEl('textarea'), { getAccessibleTextbox: () => textbox });
  const picker = new ResumeSessionDropdown(container, input, [{
    id: 'note', providerId: 'claude', title: 'Note', createdAt: 1, lastActivityAt: 2, messageCount: 1, preview: '',
  }], null, { onSelect: jest.fn(), onDismiss: jest.fn() });
  try {
    expect(input.hasAttribute('aria-controls')).toBe(false);
    expect(textbox.getAttribute('aria-controls')).toBe(container.querySelector('[role="listbox"]')?.id);
    expect(textbox.getAttribute('aria-activedescendant')).toBe(container.querySelector('[role="option"]')?.id);
  } finally {
    picker.destroy();
    container.remove();
  }
  expect(textbox.getAttribute('aria-autocomplete')).toBe('both');
  expect(textbox.hasAttribute('aria-controls')).toBe(false);
  expect(textbox.hasAttribute('aria-activedescendant')).toBe(false);
});
