/** @jest-environment jsdom */

import { getByRole, queryByRole } from '@testing-library/dom';
import { Notice } from 'obsidian';

import type { ProviderBackgroundTask } from '@/core/execution';
import { BackgroundTasksControl } from '@/features/chat/ui/BackgroundTasksControl';

it('shows active task rows and sends Stop for just the selected task', async () => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const control = new BackgroundTasksControl(root);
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
    expect(getByRole(root, 'list').textContent).toContain('reviewer');
    getByRole(root, 'button', { name: 'Stop Run tests' }).click();
    expect(stopBackgroundTask).toHaveBeenCalledWith('shell');
    update([{ ...shell, stopping: true }, agent]);
    expect(getByRole(root, 'button', { name: 'Stop Run tests' })).toHaveProperty('disabled', true);
    expect(getByRole(root, 'button', { name: 'Stop Review code' })).toHaveProperty('disabled', false);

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
    control.setSource(null);
    expect(queryByRole(root, 'button')).toBeNull();
    expect(listeners.size).toBe(0);
  } finally {
    control.dispose();
    root.remove();
  }
});
