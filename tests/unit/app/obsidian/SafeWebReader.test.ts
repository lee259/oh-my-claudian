import { Readable } from 'node:stream';

import { isPublicAddress, readWebPage } from '@/app/obsidian/SafeWebReader';

describe('public HTTPS reader', () => {
  it.each(['127.0.0.1', '0.0.0.0', '10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1',
    '169.254.169.254', '192.0.2.3', '224.0.0.1', '198.18.0.1', '::1', '::ffff:127.0.0.1',
    '64:ff9b::a00:1', 'fe80::1', 'fd00::1', '2001:db8::1', '2002::1', '3fff::1', '2::1', '30::1', '200::1', 'invalid'])(
    'rejects %s', address => expect(isPublicAddress(address)).toBe(false),
  );

  const signal = new AbortController().signal;
  const lookup = jest.fn(async () => ['1.1.1.1', '2606:4700:4700::1111']);
  const response = (statusCode = 200, headers = {}, body = 'page') => Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode, headers: { 'content-type': 'text/plain; charset=UTF-8', ...headers },
  });
  const get = jest.fn(async () => response());
  beforeEach(() => jest.clearAllMocks());

  it.each(['http://example.org/', 'https://user:pass@example.org/', 'https://example.org:8443/',
    'file:///etc/passwd', 'opencode:///api/session', 'https://2130706433/', 'https://[::1]/',
    'https://localhost/', 'https://host.local/', 'https://example.org\\@private/'])(
    'rejects %s before resolution', async url => {
      await expect(readWebPage(url, signal, { lookup, get })).rejects.toThrow();
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('extracts formatted HTML text without a browser DOM', async () => {
    const html = '<h1>A &amp; B</h1><script>hidden</script><style>hidden</style><svg>hidden</svg>'
      + '<template>hidden</template><noscript>hidden</noscript><iframe>hidden</iframe><object>hidden</object>'
      + '<p>One   <b>two</b><br>three</p>';
    get.mockResolvedValueOnce(response(200, { 'content-type': 'text/html' }, html));
    await expect(readWebPage('https://example.org/', signal, { lookup, get })).resolves.toBe('A & B\nOne two\nthree');
  });

  it('rejects with an Error when cancelled during DNS lookup with a string reason', async () => {
    const controller = new AbortController();
    lookup.mockReturnValueOnce(new Promise(() => {}));
    const page = readWebPage('https://example.org/', controller.signal, { lookup, get });
    controller.abort('cancelled');
    await expect(page).rejects.toBeInstanceOf(Error);
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects mixed DNS answers before opening a socket', async () => {
    lookup.mockResolvedValueOnce(['1.1.1.1', '::1']);
    await expect(readWebPage('https://example.org/', signal, { lookup, get })).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });

  it('pins a verified address and bounds output', async () => {
    get.mockResolvedValueOnce(response(200, {}, 'x'.repeat(50000)));
    const text = await readWebPage('https://example.org/path?q=1', signal, { lookup, get });
    expect(text).toHaveLength(30000);
    expect(get).toHaveBeenCalledWith(new URL('https://example.org/path?q=1'), '1.1.1.1', expect.anything());
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    response(302, { location: 'https://example.org/next' }),
    response(200, { 'content-type': 'application/octet-stream' }),
    response(200, { 'content-encoding': 'gzip' }),
    response(200, { 'content-length': '3000000' }),
    response(200, {}, 'x'.repeat(2097153)),
  ])('rejects unsafe responses without following redirects', async res => {
    get.mockResolvedValueOnce(res);
    await expect(readWebPage('https://example.org/', signal, { lookup, get })).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(1);
    expect(res.destroyed).toBe(true);
  });
});
