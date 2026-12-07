import { GrokBackgroundTasks } from '@/providers/grok/execution/GrokBackgroundTasks';

it('keeps live Unified shell tasks stoppable without resurrecting replayed tasks', async () => {
  const tasks = new GrokBackgroundTasks(jest.fn());
  const started = { sessionUpdate: 'task_backgrounded', task_id: 'shell-1', description: 'Shell' };
  tasks.observe(started, 'session', false);
  expect(tasks.hasTasks).toBe(false);
  tasks.observe(started, 'session', true);
  expect(tasks.list()).toEqual([expect.objectContaining({ description: 'Shell' })]);
  const stop = jest.fn().mockResolvedValue(true);
  await expect(tasks.stop(tasks.list()[0].id, stop)).resolves.toBe(true);
  expect(stop).toHaveBeenCalledWith(expect.objectContaining({ nativeId: 'shell-1' }));
  tasks.observe({ sessionUpdate: 'task_completed', task_snapshot: { task_id: 'shell-1' } }, 'session', true);
  expect(tasks.hasTasks).toBe(false);
});
