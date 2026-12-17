import { ConversationWriteQueue } from '@/app/conversations/ConversationWriteQueue';

it('isolates conversations and drains the latest write even after an earlier failure', async () => {
  const queue = new ConversationWriteQueue();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = queue.enqueue('a', async () => {
    order.push('first');
    await gate;
    throw new Error('disk');
  });
  const next = queue.enqueue('a', async () => { order.push('retry'); return 42; });
  const drained = queue.flush('a').then(() => order.push('flush'));
  await queue.enqueue('b', async () => { order.push('independent'); });
  expect(order).toEqual(['first', 'independent']);
  release();
  await expect(first).rejects.toThrow('disk');
  await expect(next).resolves.toBe(42);
  await drained;
  expect(order).toEqual(['first', 'independent', 'retry', 'flush']);
});
