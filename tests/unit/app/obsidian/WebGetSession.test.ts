import { WebGetSession } from '@/app/obsidian/WebGetSession';

describe('turn-scoped web reads', () => {
  const signal = new AbortController().signal;
  const url = 'https://example.org/doc';
  it('authorizes only three distinct complete tokens, once each, even for concurrent calls', async () => {
    const read = jest.fn(async () => 'text');
    const session = new WebGetSession(read, jest.fn());
    session.beginTurn(`Read <${url}> ${url} ${url}2 ${url}3 ${url}4`, signal);
    const first = session.captureRequest()(url, signal);
    await expect(session.captureRequest()(url, signal)).rejects.toThrow();
    await expect(first).resolves.toBe('text');
    await expect(session.captureRequest()(url + '4', signal)).rejects.toThrow();
    await expect(session.captureRequest()(url + '2', signal)).resolves.toBe('text');
    await expect(session.captureRequest()(url + '3', signal)).resolves.toBe('text');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('rejects a request admitted before the current grant without consuming that grant', async () => {
    const session = new WebGetSession(async () => 'page', jest.fn());
    const inactive = session.captureRequest();
    session.beginTurn(url, signal);
    const delayed = session.captureRequest();
    session.beginTurn(url, signal);
    await expect(inactive(url, signal)).rejects.toThrow();
    await expect(delayed(url, signal)).rejects.toThrow();
    await expect(session.captureRequest()(url, signal)).resolves.toBe('page');
  });

  it.each(['cancel', 'end', 'dispose', 'replace'])('drops late results on %s', async event => {
    let finish!: (text: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const read = jest.fn((_url: string, _signal: AbortSignal) => pending);
    const session = new WebGetSession(read, jest.fn());
    const controller = new AbortController();
    session.beginTurn(url, controller.signal);
    const result = session.captureRequest()(url, signal);
    if (event === 'cancel') controller.abort();
    if (event === 'end') session.endTurn();
    if (event === 'dispose') session.dispose();
    if (event === 'replace') session.beginTurn('Revise', signal);
    expect(read.mock.calls[0][1].aborted).toBe(true);
    finish('stale text');
    await expect(result).rejects.toThrow();
    await expect(session.captureRequest()(url, signal)).rejects.toThrow();
  });
});
