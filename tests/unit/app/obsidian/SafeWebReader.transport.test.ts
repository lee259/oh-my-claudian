import { Readable } from 'node:stream';

import { readWebPage } from '@/app/obsidian/SafeWebReader';

const mockLookup = jest.fn();
const mockGet = jest.fn();
jest.mock('node:dns/promises', () => ({ lookup: (...args: unknown[]) => mockLookup(...args) }));
jest.mock('node:https', () => ({ get: (...args: unknown[]) => mockGet(...args) }));

describe('web transport', () => {
  beforeEach(() => jest.clearAllMocks());

  it('uses a fixed credential-free GET and pins the socket without disabling certificate checks', async () => {
    mockLookup.mockResolvedValueOnce([{ address: '1.1.1.1' }])
      .mockResolvedValueOnce([{ address: '127.0.0.1' }]);
    mockGet.mockImplementationOnce((_options, accept: (result: unknown) => void) => {
      const response = Object.assign(Readable.from([Buffer.from('body')]), {
        statusCode: 200, headers: { 'content-type': 'text/markdown' },
      });
      accept(response);
      return response;
    });
    await expect(readWebPage('https://example.org/docs?id=1#section', new AbortController().signal)).resolves.toBe('body');
    expect(mockLookup).toHaveBeenCalledTimes(1);
    expect(mockLookup).toHaveBeenCalledWith('example.org.', { all: true });
    expect(mockGet).toHaveBeenCalledWith({
      method: 'GET', hostname: '1.1.1.1', servername: 'example.org', path: '/docs?id=1',
      rejectUnauthorized: true, agent: false, signal: expect.anything(),
      headers: { Host: 'example.org', Accept: 'text/plain, text/markdown, text/html', 'Accept-Encoding': 'identity' },
    }, expect.any(Function));

    // A later grant for the same host must validate its new answer again.
    await expect(readWebPage('https://example.org/docs', new AbortController().signal))
      .rejects.toThrow('Non-public destination');
    expect(mockLookup).toHaveBeenCalledTimes(2);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('does not contact a host after cancellation during DNS lookup', async () => {
    const controller = new AbortController();
    mockLookup.mockReturnValueOnce(new Promise(() => {}));
    const page = readWebPage('https://example.org/', controller.signal);
    controller.abort();
    await expect(page).rejects.toThrow();
    expect(mockGet).not.toHaveBeenCalled();
  });
});
