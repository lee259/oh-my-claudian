import { setImmediate } from 'node:timers/promises';

import { loadDeepSeekHistory } from '@/providers/deepseek/history/DeepSeekHistoryStore';
import type { DeepSeekRecord } from '@/providers/deepseek/history/DeepSeekJournal';
import type { DeepSeekReader } from '@/providers/deepseek/remote/DeepSeekRemoteClient';

const image = (attachmentId: string) => ({ type: 'image', attachment: { attachmentId } });

function createReader() {
  const ids = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
  const records: DeepSeekRecord[] = [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 2, type: 'step/start', data: { turn: 1, step: 0 } },
    { seq: 3, time: 3, type: 'assistant/attempt', data: {} },
    { seq: 4, time: 4, type: 'user/message', data: { source: { kind: 'tool-jobs' }, content: [image('notice')] } },
    {
      seq: 5, time: 5, type: 'user/message', surfaceOp: { op: 'replace' },
      data: { source: { kind: 'user' }, content: [image('replacement')] },
    },
    ...ids.map((id, index) => ({
      seq: index + 6,
      time: index + 6,
      type: 'user/message',
      data: { id, source: { kind: 'user' }, content: [image(id)] },
    })),
  ];
  const pending = new Map(ids.map(id => {
    let resolve!: (value: unknown) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<unknown>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return [id, { promise, resolve, reject }];
  }));
  const requested: string[] = [];
  const aborted: string[] = [];
  const reader: DeepSeekReader = {
    call: async (method, args, options) => {
      if (method === 'session/page') {
        return { records: records.map(event => ({ type: 'event', event })), hasMore: false };
      }
      if (method !== 'session/attachment') throw new Error(`Unexpected native call ${method}`);
      const { attachmentId } = args?.request as { attachmentId: string };
      requested.push(attachmentId);
      const response = pending.get(attachmentId);
      if (!response) throw new Error(`Unexpected attachment ${attachmentId}`);
      const signal = options?.signal;
      const onAbort = () => {
        aborted.push(attachmentId);
        response.reject(new Error('Read cancelled'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        return await response.promise;
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    },
  };
  const resolve = (id: string): void => {
    pending.get(id)?.resolve({ attachment: { attachmentId: id, mediaType: 'image/png' }, data: 'aW1hZ2U=' });
  };
  return {
    ids,
    requested,
    aborted,
    resolve,
    reject: (id: string, error: Error) => pending.get(id)?.reject(error),
    load: () => loadDeepSeekHistory(reader, 'session', records.at(-1)!.seq),
  };
}

it('prefetches a bounded window of image records while replaying in journal order', async () => {
  const fixture = createReader();
  const history = fixture.load();
  try {
    await setImmediate();
    expect(fixture.requested).toEqual(fixture.ids.slice(0, 4));
    fixture.resolve('second');
    await setImmediate();
    expect(fixture.requested).toEqual(fixture.ids.slice(0, 4));
    fixture.resolve('first');
    await setImmediate();
    expect(fixture.requested).toEqual(fixture.ids);
  } finally {
    fixture.ids.forEach(fixture.resolve);
    await history;
  }
  const messages = await history;
  expect(messages.filter(message => message.role === 'user').map(message => [
    message.userMessageId, message.images?.[0]?.id,
  ])).toEqual(fixture.ids.map(id => [id, id]));
});

it('stops starting new reads after a failure and reports the first error in journal order', async () => {
  const fixture = createReader();
  const history = fixture.load();
  await setImmediate();
  expect(fixture.requested).toEqual(fixture.ids.slice(0, 4));
  fixture.reject('third', new Error('Later attachment failed'));
  fixture.resolve('first');
  await setImmediate();
  fixture.reject('second', new Error('Earlier attachment failed'));

  await expect(history).rejects.toThrow('Earlier attachment failed');
  expect(fixture.requested).toEqual(fixture.ids.slice(0, 4));
  expect(fixture.aborted).toEqual(['fourth']);
});
