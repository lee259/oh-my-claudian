import { loadDeepSeekHistory } from '@/providers/deepseek/history/DeepSeekHistoryStore';

function createReader(events: Array<Record<string, unknown>>) {
  return {
    call: jest.fn(async (method: string) => method === 'session/events'
      ? { records: events.map(event => ({ type: 'event', event })), hasMore: false }
      : {}),
  };
}

function records(reason: string): Array<Record<string, unknown>> {
  return [
    { seq: 1, time: 1_000, type: 'turn/start', data: { turn: 1 } },
    { seq: 2, time: 1_001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } },
    {
      seq: 3,
      time: 1_002,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 0,
        message: { content: [{ type: 'text', text: 'partial answer' }] },
        usage: {},
      },
    },
    { seq: 4, time: 1_003, type: 'turn/end', data: { reason: { kind: reason } } },
  ];
}

describe('DeepSeek failed history', () => {
  it.each(['error', 'blocked'])('keeps committed output without a completion checkpoint for %s turns', async (reason) => {
    const messages = await loadDeepSeekHistory(createReader(records(reason)) as never, 'session-1', 4);
    const assistant = messages.find(message => message.role === 'assistant');

    expect(assistant?.content).toBe('partial answer');
    expect(assistant?.assistantMessageId).toBeUndefined();
    expect(assistant?.durationSeconds).toBeUndefined();
    expect(assistant?.turnStats).toBeUndefined();
  });

  it.each([false, true])('withholds a cold repair checkpoint (partial output: %s)', async partial => {
    const events = ['completed', 'interrupted', 'completed'].flatMap((reason, index) =>
      records(reason).filter(event => partial || index !== 1 || event.type !== 'assistant/message')
        .map(event => ({ ...event, seq: Number(event.seq) + index * 4 })));
    const messages = await loadDeepSeekHistory(createReader(events) as never, 'session-1', 12);
    const replies = messages.filter(message => message.role === 'assistant');
    expect(replies.map(reply => reply.assistantMessageId)).toEqual(['deepseek:seq:4', undefined, 'deepseek:seq:12']);
    expect(replies[1]).toMatchObject({ isInterrupt: true, content: partial ? 'partial answer' : '' });
    expect(replies[1].durationSeconds).toBeUndefined();
    expect(replies[1].turnStats).toBeUndefined();
  });

  it.each(['aborted', 'cancelled'])('keeps durable Stop checkpoints for %s', async reason => {
    const messages = await loadDeepSeekHistory(createReader(records(reason)) as never, 'session-1', 4);
    expect(messages.at(-1)).toMatchObject({ isInterrupt: true, assistantMessageId: 'deepseek:seq:4' });
  });

  it('keeps the completion checkpoint for a successful turn', async () => {
    const messages = await loadDeepSeekHistory(createReader(records('completed')) as never, 'session-1', 4);
    const assistant = messages.find(message => message.role === 'assistant');

    expect(assistant?.assistantMessageId).toBeDefined();
    expect(assistant?.durationSeconds).toBeDefined();
  });
});
