/** @jest-environment jsdom */

import { axe } from 'jest-axe';

import { type MentionDropdownCallbacks, MentionDropdownController } from '@/shared/mention/MentionDropdownController';

jest.mock('@/utils/externalContextScanner', () => ({
  externalContextScanner: { scanPaths: jest.fn().mockReturnValue([]) },
}));

HTMLElement.prototype.setText ??= function (text: string): void { this.textContent = text; };
HTMLElement.prototype.setCssProps ??= function (props: Record<string, string>): void {
  for (const [name, value] of Object.entries(props)) this.style.setProperty(name, value);
};
HTMLElement.prototype.scrollIntoView ??= jest.fn();

describe('mention picker interactions', () => {
  let container: HTMLElement;
  let input: HTMLTextAreaElement;
  let controller: MentionDropdownController;
  let callbacks: MentionDropdownCallbacks;

  beforeEach(() => {
    jest.useFakeTimers();
    container = document.body.createDiv();
    input = container.createEl('textarea', { attr: { 'aria-label': 'Message' } });
    callbacks = {
      getMentionedMcpServers: () => new Set(),
      setMentionedMcpServers: () => false,
      addMentionedMcpServer: jest.fn(),
      getExternalContexts: () => [],
      getCachedVaultFolders: () => [],
      getCachedVaultFiles: () => [
        { name: 'plan.md', path: 'projects/one/plan.md', stat: { mtime: 2 } },
        { name: 'plan.md', path: 'projects/two/plan.md', stat: { mtime: 1 } },
      ] as any,
      normalizePathForVault: path => path ?? null,
    };
    controller = new MentionDropdownController(container, input, callbacks);
    input.addEventListener('input', () => controller.handleInputChange());
  });

  afterEach(() => {
    controller.destroy();
    container.remove();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  function type(query: string) {
    input.value = query;
    input.selectionStart = input.selectionEnd = query.length;
    input.dispatchEvent(new Event('input'));
    jest.advanceTimersByTime(200);
  }

  it.each(['Enter', 'Tab'])('leaves %s to the editor after a caret-only move', key => {
    type('Keep @plan');
    input.setSelectionRange(2, 2);
    const event = new KeyboardEvent('keydown', { key, cancelable: true });
    expect(controller.handleKeydown(event)).toBe(false);
    expect(event.defaultPrevented).toBe(false);
    expect(input.value).toBe('Keep @plan');
    expect(controller.isVisible()).toBe(false);
  });

  it('rejects a stale click after a caret-only move', () => {
    type('Keep @plan');
    input.setSelectionRange(2, 2);
    container.querySelector<HTMLElement>('[role="option"]')!.click();
    expect(input.value).toBe('Keep @plan');
    expect(controller.isVisible()).toBe(false);
  });

  it('does not replace a selection with an old suggestion', () => {
    type('@plan');
    input.setSelectionRange(2, 5);
    container.querySelector<HTMLElement>('[role="option"]')!.click();
    expect(input.value).toBe('@plan');
    expect(controller.isVisible()).toBe(false);
  });

  it.each([
    [' next', ' next'],
    ['  next', '  next'],
    ['\tnext', '\tnext'],
    ['\nnext', ' \nnext'],
    ['\n\nnext', ' \n\nnext'],
  ])('reuses a horizontal separator and preserves paragraphs before %j', (suffix, expected) => {
    input.value = '@plan' + suffix;
    input.setSelectionRange(5, 5);
    input.dispatchEvent(new Event('input'));
    jest.advanceTimersByTime(200);
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'Enter' }));
    const mention = '@projects/one/plan.md';
    expect(input.value).toBe(mention + expected);
    expect(input.selectionStart).toBe(mention.length + 1);
    expect(input.selectionEnd).toBe(input.selectionStart);
  });

  it('shows ready vault rows on the next task and rejects a click from the previous query', () => {
    input.value = '@plan'; input.selectionStart = input.selectionEnd = input.value.length;
    input.dispatchEvent(new Event('input'));
    expect(container.querySelector('[role="option"]')).toBeNull();
    jest.advanceTimersByTime(0);
    const oldRow = container.querySelector<HTMLElement>('[role="option"]')!;
    expect(oldRow).not.toBeNull();
    input.value = '@missing'; input.selectionStart = input.selectionEnd = input.value.length;
    input.dispatchEvent(new Event('input'));
    oldRow.click();
    expect(input.value).toBe('@missing');
    expect(container.querySelector('[role="option"]')).toBeNull();
  });

  it('distinguishes duplicate filenames and inserts the keyboard-selected full path', async () => {
    type('@plan');
    const rows = [...container.querySelectorAll('[role="option"]')];
    expect(rows.map(row => row.querySelector('.claudian-mention-name')?.textContent)).toEqual(['@plan.md', '@plan.md']);
    expect(rows.map(row => row.querySelector('.claudian-mention-desc')?.textContent)).toEqual(['projects/one/', 'projects/two/']);
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'ArrowDown' }));
    expect(input.getAttribute('aria-activedescendant')).toBe(rows[1].id);
    // axe uses timers internally.
    jest.useRealTimers();
    expect((await axe(container)).violations).toEqual([]);
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(input.value).toBe('@projects/two/plan.md ');
    expect(input.hasAttribute('aria-controls')).toBe(false);
  });

  it('suspends suggestions throughout IME composition and resumes on completion', () => {
    type('@plan');
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    type('@计划');
    expect(controller.isVisible()).toBe(false);
    input.dispatchEvent(new CompositionEvent('compositionend'));
    jest.advanceTimersByTime(200);
    expect(controller.isVisible()).toBe(true);
    expect(container.querySelector('.claudian-mention-empty')?.textContent).toBeTruthy();
  });

  it('keeps agent browsing searchable after opening the submenu and supports Escape back', () => {
    controller.setAgentService({ searchAgents: query => [
      { id: 'review', name: 'Review', source: 'builtin' as const },
    ].filter(agent => agent.id.includes(query)) });
    type('@agents');
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(input.value).toBe('@Agents/');
    type(`${input.value}rev`);
    expect(container.querySelector('[role="option"]')?.textContent).toContain('@review');
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(input.value).toBe('@');
    expect(controller.isVisible()).toBe(true);
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(controller.isVisible()).toBe(false);
  });

  it('does not reopen from an old mention after starting a new line', () => {
    type('@plan\nnext');
    expect(controller.isVisible()).toBe(false);
  });

  it('reopens when a dismissed trigger is deleted and typed again at the same position', () => {
    type('Review @');
    expect(controller.isVisible()).toBe(true);
    controller.handleKeydown(new KeyboardEvent('keydown', { key: 'Escape' }));
    type('Review @plan');
    expect(controller.isVisible()).toBe(false);

    input.value = 'Review ';
    input.dispatchEvent(new Event('input'));
    type('Review @');
    expect(controller.isVisible()).toBe(true);
  });

  it('keeps the fixed picker within a narrow viewport and opens below a top anchor', () => {
    controller.destroy();
    controller = new MentionDropdownController(container, input, callbacks, { fixed: true });
    jest.replaceProperty(window, 'innerWidth', 240);
    jest.replaceProperty(window, 'innerHeight', 300);
    jest.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(110, 4, 120, 40));
    type('@');
    const panel = container.querySelector<HTMLElement>('.claudian-mention-dropdown-fixed')!;
    Object.defineProperty(panel, 'offsetHeight', { value: 80 });
    type('@plan');
    expect(panel.style.getPropertyValue('--claudian-fixed-dropdown-top')).toBe('52px');
    expect(panel.style.getPropertyValue('--claudian-fixed-dropdown-left')).toBe('8px');
    expect(panel.style.getPropertyValue('--claudian-fixed-dropdown-width')).toBe('224px');
  });
});
