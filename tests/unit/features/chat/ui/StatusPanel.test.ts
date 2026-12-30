/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import type { TodoItem } from '@/core/tools/todo';
import { StatusPanel } from '@/features/chat/ui/StatusPanel';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  setIcon: jest.fn((el: HTMLElement, iconName: string) => {
    el.setAttribute('data-icon', iconName);
  }),
  Notice: jest.fn(),
}));

function createKeydown(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  jest.spyOn(event, 'preventDefault');
  jest.spyOn(event, 'stopPropagation');
  return event;
}

describe('StatusPanel', () => {
  let containerEl: HTMLDivElement;
  let panel: StatusPanel;
  let writeTextMock: jest.Mock;

  beforeEach(() => {
    writeTextMock = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });
    containerEl = document.createElement('div');
    document.body.appendChild(containerEl);
    panel = new StatusPanel();
  });

  afterEach(() => {
    panel.destroy();
    containerEl.remove();
  });

  describe('mount', () => {
    it('should create panel element when mounted', () => {
      panel.mount(containerEl as unknown as HTMLElement);

      expect(containerEl.querySelector('.claudian-status-panel')).not.toBeNull();
    });

    it('should create hidden todo container initially', () => {
      panel.mount(containerEl as unknown as HTMLElement);

      const todoContainer = containerEl.querySelector('.claudian-status-panel-todos');
      expect(todoContainer).not.toBeNull();
      expect(todoContainer!.classList.contains('claudian-hidden')).toBe(true);
    });

    it('should not reserve panel spacing before content is shown', () => {
      panel.mount(containerEl as unknown as HTMLElement);

      const panelEl = containerEl.querySelector('.claudian-status-panel');
      expect(panelEl?.hasClass('claudian-status-panel--visible')).toBe(false);
    });
  });

  describe('updateTodos', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
    });

    it('should show panel when todos are provided', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'pending', activeForm: 'Doing Task 1' },
      ];

      panel.updateTodos(todos);

      const todoContainer = containerEl.querySelector('.claudian-status-panel-todos');
      expect(todoContainer!.classList.contains('claudian-hidden')).toBe(false);
      expect(containerEl.querySelector('.claudian-status-panel')
        ?.hasClass('claudian-status-panel--visible')).toBe(true);
    });

    it('should hide panel when todos is null', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'pending', activeForm: 'Doing Task 1' },
      ];

      panel.updateTodos(todos);
      panel.updateTodos(null);

      const todoContainer = containerEl.querySelector('.claudian-status-panel-todos');
      expect(todoContainer!.classList.contains('claudian-hidden')).toBe(true);
      expect(containerEl.querySelector('.claudian-status-panel')
        ?.hasClass('claudian-status-panel--visible')).toBe(false);
    });

    it('should hide panel when todos is empty array', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'pending', activeForm: 'Doing Task 1' },
      ];

      panel.updateTodos(todos);
      panel.updateTodos([]);

      const todoContainer = containerEl.querySelector('.claudian-status-panel-todos');
      expect(todoContainer!.classList.contains('claudian-hidden')).toBe(true);
    });

    it('should display correct task count', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'completed', activeForm: 'Doing Task 1' },
        { content: 'Task 2', status: 'pending', activeForm: 'Doing Task 2' },
        { content: 'Task 3', status: 'in_progress', activeForm: 'Working on Task 3' },
      ];

      panel.updateTodos(todos);

      const label = containerEl.querySelector('.claudian-status-panel-label');
      expect(label?.textContent).toBe('Tasks (1/3)');
    });

    it('should show current task in collapsed header', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'pending', activeForm: 'Doing Task 1' },
        { content: 'Task 2', status: 'in_progress', activeForm: 'Working on Task 2' },
      ];

      panel.updateTodos(todos);

      const current = containerEl.querySelector('.claudian-status-panel-current');
      expect(current?.textContent).toBe('Working on Task 2');
    });

    it('should render all todo items in content area', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'pending', activeForm: 'Doing Task 1' },
        { content: 'Task 2', status: 'completed', activeForm: 'Doing Task 2' },
      ];

      panel.updateTodos(todos);

      const items = containerEl.querySelectorAll('.claudian-todo-item');
      expect(items.length).toBe(2);
    });

    it('should apply correct status classes to items', () => {
      const todos: TodoItem[] = [
        { content: 'Task 1', status: 'pending', activeForm: 'Task 1' },
        { content: 'Task 2', status: 'in_progress', activeForm: 'Task 2' },
        { content: 'Task 3', status: 'completed', activeForm: 'Task 3' },
      ];

      panel.updateTodos(todos);

      expect(containerEl.querySelector('.claudian-todo-pending')).not.toBeNull();
      expect(containerEl.querySelector('.claudian-todo-in_progress')).not.toBeNull();
      expect(containerEl.querySelector('.claudian-todo-completed')).not.toBeNull();
    });

    it('should handle updateTodos called before mount with todos to display', () => {
      const unmountedPanel = new StatusPanel();

      // Should not throw, just silently handle unmounted state
      expect(() => {
        unmountedPanel.updateTodos([{ content: 'Task', status: 'pending', activeForm: 'Task' }]);
      }).not.toThrow();
    });

    it('should handle updateTodos called with null before mount', () => {
      const unmountedPanel = new StatusPanel();

      // Should not throw
      expect(() => {
        unmountedPanel.updateTodos(null);
      }).not.toThrow();
    });
  });

  describe('toggle', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
      panel.updateTodos([
        { content: 'Task 1', status: 'in_progress', activeForm: 'Doing Task 1' },
      ]);
    });

    it('should expand content on header click', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      const content = containerEl.querySelector('.claudian-status-panel-content');

      expect(content!.classList.contains('claudian-hidden')).toBe(true);

      (header as HTMLElement).click();

      expect(content!.classList.contains('claudian-hidden')).toBe(false);
    });

    it('should collapse content on second click', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      const content = containerEl.querySelector('.claudian-status-panel-content');

      (header as HTMLElement).click();
      expect(content!.classList.contains('claudian-hidden')).toBe(false);

      (header as HTMLElement).click();
      expect(content!.classList.contains('claudian-hidden')).toBe(true);
    });

    it('should show list icon in header', () => {
      const icon = containerEl.querySelector('.claudian-status-panel-icon');
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute('data-icon')).toBe('list-checks');
    });

    it('should hide current task when expanded', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');

      expect(containerEl.querySelector('.claudian-status-panel-current')).not.toBeNull();

      (header as HTMLElement).click();

      expect(containerEl.querySelector('.claudian-status-panel-current')).toBeNull();
    });

    it('should toggle on Enter key', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      const content = containerEl.querySelector('.claudian-status-panel-content');

      const event = createKeydown('Enter');
      header!.dispatchEvent(event);

      expect(content!.classList.contains('claudian-hidden')).toBe(false);
      expect(event.preventDefault).toHaveBeenCalled();
    });

    it('should toggle on Space key', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      const content = containerEl.querySelector('.claudian-status-panel-content');

      const event = createKeydown(' ');
      header!.dispatchEvent(event);

      expect(content!.classList.contains('claudian-hidden')).toBe(false);
      expect(event.preventDefault).toHaveBeenCalled();
    });

    it('should not toggle on other keys', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      const content = containerEl.querySelector('.claudian-status-panel-content');

      const event = createKeydown('Tab');
      header!.dispatchEvent(event);

      expect(content!.classList.contains('claudian-hidden')).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
    });

    it('should notify onExpandedChange on toggle and collapse programmatically without firing callback', () => {
      const onExpandedChange = jest.fn();
      const coordinated = new StatusPanel({ onExpandedChange });
      const host = document.createElement('div');
      document.body.appendChild(host);
      coordinated.mount(host);
      coordinated.updateTodos([
        { content: 'Task 1', status: 'in_progress', activeForm: 'Doing Task 1' },
      ]);

      const header = host.querySelector('.claudian-status-panel-header') as HTMLElement;
      const content = host.querySelector('.claudian-status-panel-content') as HTMLElement;
      header.click();
      expect(content.classList.contains('claudian-hidden')).toBe(false);
      expect(onExpandedChange).toHaveBeenLastCalledWith(true);

      onExpandedChange.mockClear();
      coordinated.collapse();
      expect(content.classList.contains('claudian-hidden')).toBe(true);
      expect(onExpandedChange).not.toHaveBeenCalled();
      coordinated.destroy();
      host.remove();
    });
  });

  describe('tool activity', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
    });

    it('should show the active tool and hide it after removal', () => {
      panel.updateToolActivity({
        id: 'tool-1',
        name: 'Read',
        summary: 'notes/test.md',
      });

      const activity = containerEl.querySelector('.claudian-status-panel-activity');
      expect(activity).not.toBeNull();
      expect(containerEl.querySelector('.claudian-status-panel-activity-tool')?.textContent)
        .toBe('Read · notes/test.md');
      expect(containerEl.querySelector('.claudian-status-panel')
        ?.hasClass('claudian-status-panel--visible')).toBe(true);

      panel.removeToolActivity('tool-1');

      expect(activity?.classList.contains('claudian-hidden')).toBe(true);
      expect(containerEl.querySelector('.claudian-status-panel')
        ?.hasClass('claudian-status-panel--visible')).toBe(false);
    });

    it('should open an async subagent transcript from the activity row', () => {
      const onOpenSubagentTranscript = jest.fn();
      panel.setSubagentTranscriptHandler(onOpenSubagentTranscript);
      panel.updateToolActivity({
        id: 'agent:task-1',
        name: 'Agent',
        summary: 'Find recent notes',
        kind: 'agent',
        subagent: {
          taskToolId: 'task-1',
          agentId: 'agent-1',
          description: 'Find recent notes',
          status: 'running',
        },
      });

      const row = containerEl.querySelector('.claudian-status-panel-activity-row');
      expect(row?.getAttribute('role')).toBe('button');
      expect(row?.getAttribute('tabindex')).toBe('0');

      (row as HTMLElement).click();

      expect(onOpenSubagentTranscript).toHaveBeenCalledWith({
        taskToolId: 'task-1',
        agentId: 'agent-1',
        description: 'Find recent notes',
        status: 'running',
      });
    });

    it('should keep a pending async subagent activity non-clickable until it has an agent id', () => {
      const onOpenSubagentTranscript = jest.fn();
      panel.setSubagentTranscriptHandler(onOpenSubagentTranscript);
      panel.updateToolActivity({
        id: 'agent:task-1',
        name: 'Agent',
        summary: 'Find recent notes',
        kind: 'agent',
        subagent: {
          taskToolId: 'task-1',
          description: 'Find recent notes',
          status: 'pending',
        },
      });

      const row = containerEl.querySelector('.claudian-status-panel-activity-row');
      expect(row?.getAttribute('role')).toBeNull();

      (row as HTMLElement).click();

      expect(onOpenSubagentTranscript).not.toHaveBeenCalled();
    });
  });

  describe('accessibility', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
    });

    it('should set tabindex on header', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      expect(header?.getAttribute('tabindex')).toBe('0');
    });

    it('should set role button on header', () => {
      const header = containerEl.querySelector('.claudian-status-panel-header');
      expect(header?.getAttribute('role')).toBe('button');
    });

    it('should update aria-expanded on toggle', () => {
      panel.updateTodos([{ content: 'Task', status: 'pending', activeForm: 'Task' }]);
      const header = containerEl.querySelector('.claudian-status-panel-header');

      expect(header!.getAttribute('aria-expanded')).toBe('false');

      (header as HTMLElement).click();
      expect(header!.getAttribute('aria-expanded')).toBe('true');

      (header as HTMLElement).click();
      expect(header!.getAttribute('aria-expanded')).toBe('false');
    });

    it('should set descriptive aria-label', () => {
      panel.updateTodos([
        { content: 'Task 1', status: 'completed', activeForm: 'Task 1' },
        { content: 'Task 2', status: 'pending', activeForm: 'Task 2' },
      ]);

      const header = containerEl.querySelector('.claudian-status-panel-header');
      expect(header?.getAttribute('aria-label')).toBe('Expand task list - 1 of 2 completed');
    });

    it('should hide status icons from screen readers', () => {
      panel.updateTodos([{ content: 'Task', status: 'pending', activeForm: 'Task' }]);

      const icon = containerEl.querySelector('.claudian-todo-status-icon');
      expect(icon?.getAttribute('aria-hidden')).toBe('true');
    });
  });

  describe('remount', () => {
    it('should re-create panel structure after remount', () => {
      panel.mount(containerEl as unknown as HTMLElement);

      panel.updateTodos([
        { content: 'Task 1', status: 'completed', activeForm: 'Doing Task 1' },
        { content: 'Task 2', status: 'in_progress', activeForm: 'Doing Task 2' },
      ]);

      panel.remount();

      expect(containerEl.querySelector('.claudian-status-panel')).not.toBeNull();
      const label = containerEl.querySelector('.claudian-status-panel-label');
      expect(label?.textContent).toBe('Tasks (1/2)');
    });

    it('should not throw when called without mount', () => {
      const unmountedPanel = new StatusPanel();
      expect(() => unmountedPanel.remount()).not.toThrow();
    });

    it('should clean up event listeners before remounting', () => {
      panel.mount(containerEl as unknown as HTMLElement);
      panel.updateTodos([
        { content: 'Task 1', status: 'in_progress', activeForm: 'Doing Task 1' },
      ]);

      const header = containerEl.querySelector('.claudian-status-panel-header');
      (header as HTMLElement).click();

      panel.remount();

      const content = containerEl.querySelector('.claudian-status-panel-content');
      expect(content!.classList.contains('claudian-hidden')).toBe(true);
    });
  });

  describe('completion status icon', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
    });

    it('should show check icon when all todos are completed', () => {
      panel.updateTodos([
        { content: 'Task 1', status: 'completed', activeForm: 'Task 1' },
        { content: 'Task 2', status: 'completed', activeForm: 'Task 2' },
      ]);

      const status = containerEl.querySelector('.status-completed');
      expect(status).not.toBeNull();
      expect(status?.getAttribute('data-icon')).toBe('check');
    });

    it('should not show check icon when some todos are incomplete', () => {
      panel.updateTodos([
        { content: 'Task 1', status: 'completed', activeForm: 'Task 1' },
        { content: 'Task 2', status: 'pending', activeForm: 'Task 2' },
      ]);

      const status = containerEl.querySelector('.status-completed');
      expect(status).toBeNull();
    });
  });

  describe('destroy', () => {
    it('should remove panel from DOM', () => {
      panel.mount(containerEl as unknown as HTMLElement);

      expect(containerEl.querySelector('.claudian-status-panel')).not.toBeNull();

      panel.destroy();

      expect(containerEl.querySelector('.claudian-status-panel')).toBeNull();
    });

    it('should be safe to call multiple times', () => {
      panel.mount(containerEl as unknown as HTMLElement);

      expect(() => {
        panel.destroy();
        panel.destroy();
      }).not.toThrow();
    });

    it('should handle destroy without mount', () => {
      const unmountedPanel = new StatusPanel();

      expect(() => {
        unmountedPanel.destroy();
      }).not.toThrow();
    });
  });

  describe('bash outputs', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
    });

    it('should render bash section with header and entries', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const bashContainer = containerEl.querySelector('.claudian-status-panel-bash');
      expect(bashContainer).not.toBeNull();
      expect(bashContainer!.classList.contains('claudian-hidden')).toBe(false);

      const header = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(header).not.toBeNull();
      const label = header!.querySelector('.claudian-tool-label');
      expect(label).not.toBeNull();
      expect(label!.textContent).toBe('Command panel');

      const entries = containerEl.querySelectorAll('.claudian-status-panel-bash-entry');
      expect(entries.length).toBe(1);
    });

    it('should collapse and expand the bash section', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const content = containerEl.querySelector('.claudian-status-panel-bash-content');
      expect(content).not.toBeNull();
      expect(content!.classList.contains('claudian-hidden')).toBe(false);

      const header = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(header).not.toBeNull();
      const label = header!.querySelector('.claudian-tool-label');
      expect(label).not.toBeNull();
      expect(label!.textContent).toBe('Command panel');

      (header as HTMLElement).click();
      expect(content!.classList.contains('claudian-hidden')).toBe(true);
      const collapsedHeader = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(collapsedHeader).not.toBeNull();
      const collapsedLabel = collapsedHeader!.querySelector('.claudian-tool-label');
      expect(collapsedLabel).not.toBeNull();
      expect(collapsedLabel!.textContent).toBe('echo hello');

      (header as HTMLElement).click();
      expect(content!.classList.contains('claudian-hidden')).toBe(false);
      const expandedHeaderAgain = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(expandedHeaderAgain).not.toBeNull();
      const expandedLabelAgain = expandedHeaderAgain!.querySelector('.claudian-tool-label');
      expect(expandedLabelAgain).not.toBeNull();
      expect(expandedLabelAgain!.textContent).toBe('Command panel');
    });

    it('should collapse and expand individual bash output entries', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const entry = containerEl.querySelector('.claudian-status-panel-bash-entry');
      expect(entry).not.toBeNull();

      const entryHeader = entry!.querySelector('.claudian-tool-header');
      const entryContent = entry!.querySelector('.claudian-tool-content');

      expect(entryContent).not.toBeNull();
      expect(entryContent!.classList.contains('claudian-hidden')).toBe(false);
      expect(entryHeader!.getAttribute('aria-expanded')).toBe('true');

      (entryHeader as HTMLElement).click();

      const entryAfterClick = containerEl.querySelector('.claudian-status-panel-bash-entry');
      const contentAfterClick = entryAfterClick!.querySelector('.claudian-tool-content');
      const headerAfterClick = entryAfterClick!.querySelector('.claudian-tool-header');

      expect(contentAfterClick!.classList.contains('claudian-hidden')).toBe(true);
      expect(headerAfterClick!.getAttribute('aria-expanded')).toBe('false');

      const event = createKeydown('Enter');
      headerAfterClick!.dispatchEvent(event);

      const entryAfterKeydown = containerEl.querySelector('.claudian-status-panel-bash-entry');
      const contentAfterKeydown = entryAfterKeydown!.querySelector('.claudian-tool-content');
      const headerAfterKeydown = entryAfterKeydown!.querySelector('.claudian-tool-header');

      expect(event.preventDefault).toHaveBeenCalled();
      expect(contentAfterKeydown!.classList.contains('claudian-hidden')).toBe(false);
      expect(headerAfterKeydown!.getAttribute('aria-expanded')).toBe('true');
    });

    it('should clear bash outputs via action button', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const clearButton = containerEl.querySelector('.claudian-status-panel-bash-action-clear');
      expect(clearButton).not.toBeNull();

      (clearButton as HTMLElement).click();

      const bashContainer = containerEl.querySelector('.claudian-status-panel-bash');
      expect(bashContainer).not.toBeNull();
      expect(bashContainer!.classList.contains('claudian-hidden')).toBe(true);
    });

    it('should stopPropagation on clear button keydown to prevent header toggle', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const content = containerEl.querySelector('.claudian-status-panel-bash-content');
      expect(content!.classList.contains('claudian-hidden')).toBe(false);

      const clearButton = containerEl.querySelector('.claudian-status-panel-bash-action-clear');
      expect(clearButton).not.toBeNull();

      const event = createKeydown('Enter');
      clearButton!.dispatchEvent(event);

      expect(event.preventDefault).toHaveBeenCalled();
      expect(event.stopPropagation).toHaveBeenCalled();
    });

    it('should copy latest bash output via action button', async () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const copyButton = containerEl.querySelector('.claudian-status-panel-bash-action-copy');
      expect(copyButton).not.toBeNull();

      (copyButton as HTMLElement).click();

      await Promise.resolve();
      expect(writeTextMock).toHaveBeenCalledWith('$ echo hello\nhello');
    });

    it('should stopPropagation on copy button keydown to prevent header toggle', async () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const content = containerEl.querySelector('.claudian-status-panel-bash-content');
      expect(content!.classList.contains('claudian-hidden')).toBe(false);

      const copyButton = containerEl.querySelector('.claudian-status-panel-bash-action-copy');
      expect(copyButton).not.toBeNull();

      const event = createKeydown(' ');
      copyButton!.dispatchEvent(event);

      expect(event.preventDefault).toHaveBeenCalled();
      expect(event.stopPropagation).toHaveBeenCalled();

      await Promise.resolve();
      expect(writeTextMock).toHaveBeenCalledWith('$ echo hello\nhello');
    });

    it('should cap bash outputs to the most recent entries', () => {
      for (let i = 0; i < 55; i++) {
        panel.addBashOutput({
          id: `bash-${i}`,
          command: `echo ${i}`,
          status: 'completed',
          output: `${i}`,
          exitCode: 0,
        });
      }

      const entries = containerEl.querySelectorAll('.claudian-status-panel-bash-entry');
      expect(entries.length).toBe(50);
    });

    it('should scroll bash content to bottom when outputs update', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const content = containerEl.querySelector('.claudian-status-panel-bash-content');
      expect(content).not.toBeNull();
      expect((content as any).scrollTop).toBe((content as any).scrollHeight);
    });

    it('should update a running bash output to completed with output', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'running',
        output: '',
      });

      let entry = containerEl.querySelector('.claudian-status-panel-bash-entry');
      let text = entry!.querySelector('.claudian-tool-result-text');
      expect(text!.textContent).toBe('Running...');

      panel.updateBashOutput('bash-1', { status: 'completed', output: 'hello', exitCode: 0 });

      entry = containerEl.querySelector('.claudian-status-panel-bash-entry');
      text = entry!.querySelector('.claudian-tool-result-text');
      expect(text!.textContent).toBe('hello');

      const statusEl = entry!.querySelector('.claudian-tool-status');
      expect(statusEl!.classList.contains('status-completed')).toBe(true);
    });

    it('should update a running bash output to error', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'bad-command',
        status: 'running',
        output: '',
      });

      panel.updateBashOutput('bash-1', { status: 'error', output: 'command not found', exitCode: 127 });

      const entry = containerEl.querySelector('.claudian-status-panel-bash-entry');
      const text = entry!.querySelector('.claudian-tool-result-text');
      expect(text!.textContent).toBe('command not found');

      const statusEl = entry!.querySelector('.claudian-tool-status');
      expect(statusEl!.classList.contains('status-error')).toBe(true);
    });

    it('should be a no-op when updating a non-existent bash output', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'running',
        output: '',
      });

      panel.updateBashOutput('nonexistent', { status: 'completed', output: 'done' });

      const entry = containerEl.querySelector('.claudian-status-panel-bash-entry');
      const text = entry!.querySelector('.claudian-tool-result-text');
      expect(text!.textContent).toBe('Running...');
    });

    it('should set aria-expanded on the bash section header', () => {
      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const header = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(header!.getAttribute('aria-expanded')).toBe('true');

      (header as HTMLElement).click();
      const headerAfterCollapse = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(headerAfterCollapse!.getAttribute('aria-expanded')).toBe('false');

      (headerAfterCollapse as HTMLElement).click();
      const headerAfterExpand = containerEl.querySelector('.claudian-status-panel-bash-header');
      expect(headerAfterExpand!.getAttribute('aria-expanded')).toBe('true');
    });

    it('should handle clipboard failure gracefully', async () => {
      writeTextMock.mockRejectedValueOnce(new Error('Clipboard denied'));

      panel.addBashOutput({
        id: 'bash-1',
        command: 'echo hello',
        status: 'completed',
        output: 'hello',
        exitCode: 0,
      });

      const copyButton = containerEl.querySelector('.claudian-status-panel-bash-action-copy');
      expect(copyButton).not.toBeNull();

      (copyButton as HTMLElement).click();

      await Promise.resolve();
      expect(writeTextMock).toHaveBeenCalled();
    });
  });

  describe('todo inline progress bar', () => {
    beforeEach(() => {
      panel.mount(containerEl as unknown as HTMLElement);
    });

    it('renders completion percentage and marks complete when all todos finish', () => {
      const todos: TodoItem[] = [
        { content: 'Step 1', status: 'completed', activeForm: 'Doing step 1' },
        { content: 'Step 2', status: 'in_progress', activeForm: 'Doing step 2' },
      ];
      panel.updateTodos(todos);

      const track = containerEl.querySelector('.claudian-status-panel-progress');
      const fill = containerEl.querySelector('.claudian-status-panel-progress-fill');
      expect(track).not.toBeNull();
      expect(track!.classList.contains('is-complete')).toBe(false);
      expect((fill as HTMLElement).style.width).toBe('50%');

      panel.updateTodos([
        { content: 'Step 1', status: 'completed', activeForm: 'Doing step 1' },
        { content: 'Step 2', status: 'completed', activeForm: 'Doing step 2' },
      ]);

      const completedTrack = containerEl.querySelector('.claudian-status-panel-progress');
      const completedFill = containerEl.querySelector('.claudian-status-panel-progress-fill');
      expect(completedTrack!.classList.contains('is-complete')).toBe(true);
      expect((completedFill as HTMLElement).style.width).toBe('100%');
    });
  });
});
