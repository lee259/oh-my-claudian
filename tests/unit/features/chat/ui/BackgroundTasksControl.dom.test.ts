/** @jest-environment jsdom */

import { getByRole, queryByRole } from '@testing-library/dom';
import { Notice } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { BackgroundTasksControl } from '@/features/chat/ui/BackgroundTasksControl';

it('opens only a linked subagent transcript and keeps Stop independent', () => {
  const root = document.body.createDiv();
  const open = jest.fn();
  const control = new BackgroundTasksControl(root, jest.fn(), open);
  const agent: ProviderBackgroundTask = {
    id: 'agent', description: 'Review code', subagentTranscript: { agentId: 'native-agent', taskToolId: 'tool-1' },
  };
  const stopBackgroundTask = jest.fn();
  let tasks: readonly ProviderBackgroundTask[] = [
    { id: 'shell', description: 'Run tests' },
    agent,
  ];
  const source = {
    getBackgroundTasks: () => tasks,
    subscribeBackgroundTasks: () => jest.fn(),
    stopBackgroundTask,
  };
  try {
    control.setSource(source);
    const trigger = getByRole(root, 'button', { name: 'Running tasks (2)' });
    trigger.click();
    expect(queryByRole(root, 'button', { name: 'Open full conversation of Run tests' })).toBeNull();
    const openButton = getByRole(root, 'button', { name: 'Open full conversation of Review code' });
    openButton.focus();
    openButton.click();
    expect(open).toHaveBeenCalledWith(agent, source);
    expect(stopBackgroundTask).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    trigger.click();
    tasks = [];
    openButton.click();
    expect(open).toHaveBeenCalledTimes(1);
  } finally {
    control.dispose();
    root.remove();
  }
});

it('shows active task rows and sends Stop for just the selected task', async () => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const composer = root.createEl('textarea', { attr: { 'aria-label': 'Message' } });
  const control = new BackgroundTasksControl(root, () => composer.focus());
  const shell: ProviderBackgroundTask = { id: 'shell', description: 'Run tests' };
  const agent: ProviderBackgroundTask = { id: 'agent', description: 'Review code', agentType: 'reviewer' };
  let tasks: readonly ProviderBackgroundTask[] = [];
  const listeners = new Set<() => void>();
  const stopBackgroundTask = jest.fn().mockResolvedValue(true);
  control.setSource({
    getBackgroundTasks: () => tasks,
    subscribeBackgroundTasks: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stopBackgroundTask,
  });
  const update = (next: readonly ProviderBackgroundTask[]) => {
    tasks = next;
    for (const listener of listeners) listener();
  };
  try {
    expect(queryByRole(root, 'button')).toBeNull();
    update([shell, agent]);
    const trigger = getByRole(root, 'button', { name: 'Running tasks (2)' });
    trigger.click();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const list = getByRole(root, 'list');
    expect(trigger.getAttribute('aria-controls')).toBe(list.id);
    expect(list.textContent).toContain('reviewer');
    const shellStop = getByRole(root, 'button', { name: 'Stop Run tests' });
    const agentStop = getByRole(root, 'button', { name: 'Stop Review code' });
    shellStop.focus();
    shellStop.click();
    expect(stopBackgroundTask).toHaveBeenCalledWith('shell');
    expect(shellStop).toHaveProperty('disabled', true);
    expect(document.activeElement).toBe(agentStop);
    update([{ ...shell, stopping: true }, agent]);
    expect(getByRole(root, 'button', { name: 'Stopping Run tests' })).toBe(shellStop);
    expect(agentStop).toHaveProperty('disabled', false);

    update([agent]);
    expect(queryByRole(root, 'button', { name: 'Stop Run tests' })).toBeNull();
    expect(control.close(true)).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    trigger.click();
    stopBackgroundTask.mockRejectedValueOnce(new Error('stop failed'));
    getByRole(root, 'button', { name: 'Stop Review code' }).click();
    await Promise.resolve();
    expect(Notice).toHaveBeenCalledWith('Could not stop the background task.');
    jest.mocked(Notice).mockClear();
    stopBackgroundTask.mockResolvedValueOnce(false);
    agentStop.click();
    await Promise.resolve();
    expect(Notice).toHaveBeenCalledWith('Could not stop the background task.');
    expect(agentStop).toHaveProperty('disabled', false);

    jest.mocked(Notice).mockClear();
    stopBackgroundTask.mockResolvedValueOnce(false);
    agentStop.click();
    trigger.focus();
    update([]);
    await Promise.resolve();
    expect(Notice).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(composer);
    update([agent]);
    composer.focus();
    update([]);
    expect(document.activeElement).toBe(composer);
    control.setSource(null);
    expect(queryByRole(root, 'button')).toBeNull();
    expect(listeners.size).toBe(0);
  } finally {
    control.dispose();
    root.remove();
  }
});

it('ignores a late Stop rejection after the source changes to a task with the same id', async () => {
  const root = document.body.createDiv();
  const control = new BackgroundTasksControl(root, jest.fn());
  let rejectFirstStop!: (error: Error) => void;
  const firstStop = new Promise<boolean>((_resolve, reject) => {
    rejectFirstStop = reject;
  });
  const replacementStop = jest.fn().mockResolvedValue(true);
  const makeSource = (description: string, stopBackgroundTask: (id: string) => Promise<boolean>) => ({
    getBackgroundTasks: () => [{ id: 'same-id', description }],
    subscribeBackgroundTasks: () => jest.fn(),
    stopBackgroundTask,
  });
  jest.mocked(Notice).mockClear();
  try {
    control.setSource(makeSource('First task', () => firstStop));
    getByRole(root, 'button', { name: 'Running tasks (1)' }).click();
    getByRole(root, 'button', { name: 'Stop First task' }).click();
    control.setSource(makeSource('Replacement task', replacementStop));
    getByRole(root, 'button', { name: 'Running tasks (1)' }).click();
    rejectFirstStop(new Error('stale failure'));
    await Promise.resolve();
    expect(Notice).not.toHaveBeenCalled();
    getByRole(root, 'button', { name: 'Stop Replacement task' }).click();
    expect(replacementStop).toHaveBeenCalledWith('same-id');
  } finally {
    control.dispose();
    root.remove();
  }
});

it('keeps ended agents separate from live tasks and clears only the current chat list', () => {
  const root = document.body.createDiv();
  const control = new BackgroundTasksControl(root, jest.fn());
  const open = jest.fn();
  const ended = {
    id: 'spawn', description: 'Check docs', status: 'completed' as const,
    isExpanded: false, toolCalls: [], result: 'Looks good', agentId: 'docs',
  };
  const messages = [{
    id: 'm1', role: 'assistant' as const, timestamp: 1, content: '',
    toolCalls: [{ id: 'spawn', name: 'Agent', status: 'completed' as const, input: {}, subagent: ended }],
  }];
  const owner = {};
  const history = { owner, messages: () => messages, open };
  let tasks: ProviderBackgroundTask[] = [{ id: 'shell', description: 'Tests' }];
  let refresh = () => {};
  const source = {
    getBackgroundTasks: () => tasks,
    subscribeBackgroundTasks: (fn: () => void) => { refresh = fn; return jest.fn(); },
    stopBackgroundTask: jest.fn(),
  };
  try {
    control.setSource(source, history);
    getByRole(root, 'button', { name: 'Running tasks (1)' }).click();
    expect(getByRole(root, 'button', { name: 'Stop Tests' })).toBeTruthy();
    expect(queryByRole(root, 'button', { name: 'Stop Check docs' })).toBeNull();
    tasks = [];
    refresh();
    expect(getByRole(root, 'button', { name: 'Subagents (1)' })).toBeTruthy();
    const review = getByRole(root, 'button', { name: /Check docs/ });
    review.click();
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ description: 'Check docs', status: 'completed' }));
    getByRole(root, 'button', { name: 'Subagents (1)' }).click();
    getByRole(root, 'button', { name: 'Clear finished subagents' }).click();
    expect(queryByRole(root, 'button')).toBeNull();
    expect(messages[0].toolCalls[0].subagent.result).toBe('Looks good');
    control.setSource(null, { ...history, owner: {} });
    expect(getByRole(root, 'button', { name: 'Subagents (1)' })).toBeTruthy();
    review.click();
    expect(open).toHaveBeenCalledTimes(1);
    control.setSource(source, history);
    expect(queryByRole(root, 'button')).toBeNull();
    expect(source.stopBackgroundTask).not.toHaveBeenCalled();
  } finally {
    control.dispose();
    root.remove();
  }
});

it('excludes a live subagent from finished rows by tool id and marks the trigger and row as running', () => {
  const root = document.body.createDiv();
  const control = new BackgroundTasksControl(root, jest.fn());
  const messages = [{
    id: 'm1', role: 'assistant' as const, timestamp: 1, content: '',
    toolCalls: [{
      id: 'call-live',
      name: 'Agent',
      status: 'completed' as const,
      input: {},
      subagent: {
        id: 'call-live',
        description: 'Diagram Worker',
        status: 'completed' as const,
        isExpanded: false,
        toolCalls: [],
        prompt: 'Draw diagram',
      },
    }],
  }];
  try {
    control.setSource(
      {
        getBackgroundTasks: () => [{ id: 'call-live', description: 'Diagram Worker' }],
        subscribeBackgroundTasks: () => jest.fn(),
        stopBackgroundTask: jest.fn(),
      },
      { owner: {}, messages: () => messages, open: jest.fn() },
    );
    const trigger = getByRole(root, 'button', { name: 'Running tasks (1)' });
    expect(trigger.hasAttribute('data-running')).toBe(true);
    trigger.click();
    expect(root.querySelector('.claudian-background-tasks-dot')).not.toBeNull();
    expect(root.querySelector('.claudian-finished-agent')).toBeNull();
    expect(queryByRole(root, 'button', { name: 'Clear finished subagents' })).toBeNull();
  } finally {
    control.dispose();
    root.remove();
  }
});
