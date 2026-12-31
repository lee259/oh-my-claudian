import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Readable } from 'node:stream';

import { parseFragment } from 'parse5';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_CHARS = 30_000;

// Fail closed on IANA special-use ranges, including transition and mapped addresses.
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blocked = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '168.63.129.16/32',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.31.196.0/24', '192.52.193.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '192.175.48.0/24', '198.18.0.0/15', '198.51.100.0/24',
  '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
  '2001::/23', '2001:db8::/32', '2002::/16', '2620:4f:8000::/48', '3fff::/20',
]) {
  const [address, prefix] = range.split('/');
  blocked.addSubnet(address, Number(prefix), address.includes(':') ? 'ipv6' : 'ipv4');
}

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) return !blocked.check(address, 'ipv4');
  return isIP(address) === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

type PageResponse = Readable & {
  statusCode?: number;
  headers: { 'content-type'?: string; 'content-length'?: string; 'content-encoding'?: string };
};

interface WebTransport {
  lookup(host: string): Promise<string[]>;
  get(url: URL, address: string, signal: AbortSignal): Promise<PageResponse>;
}

const transport: WebTransport = {
  async lookup(host) {
    return (await lookup(host + '.', { all: true })).map(record => record.address);
  },
  get(url, address, signal) {
    // Dial the validated IP directly. Keep the original name for TLS identity and Host only.
    return new Promise((resolve, reject) => {
      get({
        method: 'GET',
        agent: false,
        hostname: address,
        servername: url.hostname,
        rejectUnauthorized: true,
        path: url.pathname + url.search,
        headers: {
          Host: url.hostname,
          Accept: 'text/plain, text/markdown, text/html',
          'Accept-Encoding': 'identity',
        },
        signal,
      }, resolve).once('error', reject);
    });
  },
};

const skippedTags = new Set(['script', 'style', 'noscript', 'iframe', 'object', 'svg', 'template']);
const lineBreakTags = new Set(['br', 'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr']);

function htmlText(html: string): string {
  // Walk the detached parse tree iteratively so deep markup cannot exhaust the call stack.
  const pending = parseFragment(html).childNodes.reverse();
  const parts: string[] = [];
  while (pending.length) {
    const node = pending.pop()!;
    if ('value' in node) {
      parts.push(node.value);
    } else if ('tagName' in node && !skippedTags.has(node.tagName)) {
      if (lineBreakTags.has(node.tagName)) parts.push('\n');
      for (let i = node.childNodes.length - 1; i >= 0; i--) pending.push(node.childNodes[i]);
    }
  }
  return parts.join('').replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
}

export async function readWebPage(raw: string, parent: AbortSignal, network = transport): Promise<string> {
  if (raw.length > 2048 || !/^https:\/\/[a-z0-9.-]+(?::443)?(?:[/?#]|$)/i.test(raw) || /[\\\s\p{Cc}]/u.test(raw)) {
    throw new Error('Invalid HTTPS URL.');
  }
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(url.hostname)
    || !url.hostname.includes('.') || /\.(?:local|localhost|internal|lan|home|arpa|onion|invalid|test)?$/i.test(url.hostname)) {
    throw new Error('Public HTTPS hostname required.');
  }

  const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)]);
  signal.throwIfAborted();
  const addresses = await Promise.race([
    network.lookup(url.hostname),
    new Promise<never>((_, reject) => signal.addEventListener('abort', () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Web request aborted.'));
    }, { once: true })),
  ]);
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(isPublicAddress)) throw new Error('Non-public destination.');
  const response = await network.get(url, addresses.find(ip => isIP(ip) === 4) ?? addresses[0], signal);
  try {
    const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const encoding = response.headers['content-encoding'];
    if (response.statusCode !== 200 || !type || !['text/plain', 'text/markdown', 'text/html'].includes(type)
      || (encoding && encoding !== 'identity') || Number(response.headers['content-length']) > MAX_BYTES) {
      throw new Error('Unsupported web response.');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      signal.throwIfAborted();
      if (!Buffer.isBuffer(chunk)) throw new Error('Invalid response chunk.');
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error('Web response too large.');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    const text = Buffer.concat(chunks).toString('utf8');
    return (type === 'text/html' ? htmlText(text) : text).slice(0, MAX_CHARS);
  } finally {
    response.destroy();
  }
}
