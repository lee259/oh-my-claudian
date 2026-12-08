import { forkOpencodeHttpSession } from '@/providers/opencode/history/OpencodeSessionFork';

describe('forkOpencodeHttpSession', () => {
  it('retains the selected reply and excludes later native messages', async () => {
    const client = {
      request: jest.fn()
        .mockResolvedValueOnce({
          data: [
            { id: 'user-1', type: 'user' },
            { id: 'assistant-1', type: 'assistant' },
            { id: 'idle-1', type: 'idle' },
            { id: 'user-2', type: 'user' },
            { id: 'assistant-2', type: 'assistant' },
          ],
          cursor: {},
        })
        .mockResolvedValueOnce({ data: { id: 'child-session' } }),
    };

    await expect(forkOpencodeHttpSession(client, 'source-session', 'assistant-1'))
      .resolves.toBe('child-session');

    expect(client.request).toHaveBeenNthCalledWith(
      1,
      '/api/session/source-session/message?limit=200&order=asc',
    );
    expect(client.request).toHaveBeenNthCalledWith(
      2,
      '/api/session/source-session/fork',
      { method: 'POST', body: { before: 'idle-1' } },
    );
  });

  it('checks the copied row count when the selected reply is the native tip', async () => {
    const client = {
      request: jest.fn()
        .mockResolvedValueOnce({ data: [{ id: 'assistant-last', type: 'assistant' }] })
        .mockResolvedValueOnce({ data: { id: 'child-session' } })
        .mockResolvedValueOnce({ data: [{ id: 'renumbered', type: 'assistant' }] }),
    };

    await expect(forkOpencodeHttpSession(client, 'source-session', 'assistant-last')).resolves.toBe('child-session');
    expect(client.request).toHaveBeenNthCalledWith(
      2, '/api/session/source-session/fork', { method: 'POST', body: {} },
    );
    expect(client.request).toHaveBeenLastCalledWith('/api/session/child-session/message?limit=200&order=asc');
  });

  it('discards an unpublished tip fork that picked up a racing turn and retries at the exact boundary', async () => {
    const assistant = { id: 'checkpoint', type: 'assistant' };
    const later = { id: 'new-prompt', type: 'user' };
    const client = {
      request: jest.fn()
        .mockResolvedValueOnce({ data: [assistant] })
        .mockResolvedValueOnce({ data: { id: 'unreturned-child' } })
        .mockResolvedValueOnce({ data: [assistant, later] })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ data: [assistant, later] })
        .mockResolvedValueOnce({ data: { id: 'bounded-child' } }),
    };

    await expect(forkOpencodeHttpSession(client, 'source-session', assistant.id)).resolves.toBe('bounded-child');
    expect(client.request).toHaveBeenNthCalledWith(4, '/api/session/unreturned-child', { method: 'DELETE' });
    expect(client.request).toHaveBeenLastCalledWith(
      '/api/session/source-session/fork', { method: 'POST', body: { before: later.id } },
    );
  });

  it('follows native history cursors without repeating the initial order', async () => {
    const client = {
      request: jest.fn()
        .mockResolvedValueOnce({
          data: [{ id: 'assistant-1', type: 'assistant' }],
          cursor: { next: 'next-page' },
        })
        .mockResolvedValueOnce({ data: [{ id: 'user-2', type: 'user' }], cursor: {} })
        .mockResolvedValueOnce({ data: { id: 'child-session' } }),
    };

    await forkOpencodeHttpSession(client, 'source-session', 'assistant-1');

    expect(client.request).toHaveBeenNthCalledWith(
      2,
      '/api/session/source-session/message?limit=200&cursor=next-page',
    );
    expect(client.request).toHaveBeenLastCalledWith(
      '/api/session/source-session/fork',
      { method: 'POST', body: { before: 'user-2' } },
    );
  });

  it('rejects a missing checkpoint without creating a native fork', async () => {
    const client = {
      request: jest.fn().mockResolvedValue({ data: [{ id: 'other', type: 'assistant' }], cursor: {} }),
    };

    await expect(forkOpencodeHttpSession(client, 'source-session', 'missing'))
      .rejects.toThrow('OpenCode fork checkpoint not found');
    expect(client.request).toHaveBeenCalledTimes(1);
  });
});
