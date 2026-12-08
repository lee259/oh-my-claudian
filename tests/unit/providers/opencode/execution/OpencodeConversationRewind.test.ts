import { rewindNativeOpencodeConversation } from '@/providers/opencode/execution/OpencodeConversationRewind';

const sessionId = 'native-session';
const route = '/api/session/native-session';
const metadata = { id: sessionId, time: { busy: 1, idle: 2 } };
const rows = [
  { id: 'keep', type: 'user' },
  { id: 'answer', type: 'assistant' },
  { id: 'copied-prompt', type: 'user' },
  { id: 'discarded', type: 'assistant' },
];

function target(userMessageId = 'copied-prompt', confirmed = true) {
  return { sessionId, userMessageId, confirmed, isIdle: () => true };
}

describe('native OpenCode conversation rewind', () => {
  it('only reads for preview and stages the inherited native prompt without file changes', async () => {
    const client = { request: jest.fn()
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: rows })
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: rows })
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: { messageID: 'copied-prompt', files: [] } })
      .mockResolvedValueOnce(undefined) };
    const resolveInherited = jest.fn().mockResolvedValue('copied-prompt');

    await expect(rewindNativeOpencodeConversation(client, target('ancestor-prompt', false), resolveInherited))
      .resolves.toEqual({ canRewind: true });
    expect(client.request.mock.calls.every(call => call.length === 1)).toBe(true);
    await expect(rewindNativeOpencodeConversation(client, target('ancestor-prompt'), resolveInherited))
      .resolves.toEqual({ canRewind: true, emptied: false, sessionStrategy: 'preserve-provider-session' });
    expect(client.request).toHaveBeenCalledWith(route + '/revert/stage', {
      method: 'POST', body: { messageID: 'copied-prompt', files: false },
    });
    expect(client.request).toHaveBeenLastCalledWith(route + '/revert/commit', { method: 'POST' });
  });

  it.each([
    { ...metadata, time: { busy: 3, idle: 2 } },
    { ...metadata, revert: { messageID: 'pending-other-revert' } },
  ])('leaves an active or already staged native session alone', async native => {
    const client = { request: jest.fn().mockResolvedValue({ data: native }) };
    await expect(rewindNativeOpencodeConversation(client, target(), async () => null))
      .resolves.toMatchObject({ canRewind: false });
    expect(client.request.mock.calls).toEqual([[route]]);
  });

  const aborted = { id: 'aborted', type: 'assistant', content: [], finish: 'error', error: { type: 'aborted' } };
  const interrupted = { id: 'idle', type: 'idle', outcome: 'interrupted' };
  it.each([
    { name: 'an admitted prompt alone', suffix: [], canRewind: true },
    { name: 'empty native interruption records', suffix: [aborted, interrupted], canRewind: true },
    { name: 'a partial reply', suffix: [{ ...aborted, content: [{ type: 'text', text: 'Partial' }] }, interrupted], canRewind: false },
    { name: 'an error other than interruption', suffix: [{ ...aborted, error: { type: 'unknown' } }], canRewind: false },
    { name: 'a completed execution', suffix: [{ ...interrupted, outcome: 'succeeded' }], canRewind: false },
    { name: 'another user prompt', suffix: [{ id: 'newer', type: 'user' }], canRewind: false },
  ])('automatically withdraws only a safe native tail with $name', async ({ suffix, canRewind }) => {
    const client = { request: jest.fn()
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: [...rows.slice(0, 3), ...suffix] })
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: { messageID: 'copied-prompt', files: [] } })
      .mockResolvedValueOnce(undefined) };
    const resolveInherited = jest.fn().mockResolvedValue('copied-prompt');

    await expect(rewindNativeOpencodeConversation(client, { ...target(), automaticWithdrawal: true }, resolveInherited))
      .resolves.toMatchObject({ canRewind });
    expect(client.request.mock.calls.filter(([, options]) => options?.method === 'POST')).toEqual(canRewind ? [
      [route + '/revert/stage', { method: 'POST', body: { messageID: 'copied-prompt', files: false } }],
      [route + '/revert/commit', { method: 'POST' }],
    ] : []);
    expect(resolveInherited).not.toHaveBeenCalled();
  });

  it('does not substitute an inherited checkpoint for an unconfirmed native prompt ID', async () => {
    const client = { request: jest.fn()
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: rows.slice(0, 3) })
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: { messageID: 'copied-prompt', files: [] } }) };
    const resolveInherited = jest.fn().mockResolvedValue('copied-prompt');
    await expect(rewindNativeOpencodeConversation(client, {
      ...target('unknown-prompt'), automaticWithdrawal: true,
    }, resolveInherited)).resolves.toMatchObject({ canRewind: false });
    expect(resolveInherited).not.toHaveBeenCalled();
    expect(client.request.mock.calls).toHaveLength(2);
  });

  it('clears its stage if the commit failed before being applied', async () => {
    const error = new Error('Commit connection closed');
    const client = { request: jest.fn()
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: rows })
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: { messageID: 'copied-prompt' } })
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce({ data: { ...metadata, revert: { messageID: 'copied-prompt' } } })
      .mockResolvedValueOnce(undefined) };
    await expect(rewindNativeOpencodeConversation(client, target(), async () => null)).rejects.toBe(error);
    expect(client.request).toHaveBeenLastCalledWith(route + '/revert', { method: 'DELETE' });
  });

  it('recognizes a lost commit response from a first-prompt rewind without sending a second mutation', async () => {
    const client = { request: jest.fn()
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: rows })
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: { messageID: 'keep' } })
      .mockRejectedValueOnce(new Error('Commit connection closed'))
      .mockResolvedValueOnce({ data: metadata })
      .mockResolvedValueOnce({ data: [] }) };
    await expect(rewindNativeOpencodeConversation(client, target('keep'), async () => null))
      .resolves.toEqual({ canRewind: true, emptied: true, sessionStrategy: 'preserve-provider-session' });
    expect(client.request.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(2);
    expect(client.request).toHaveBeenLastCalledWith(route + '/message?limit=200&order=asc');
  });
});
