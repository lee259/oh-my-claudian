import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { ObsidianWorkspaceToolBridgeServer } from '@/app/obsidian/ObsidianWorkspaceToolBridgeServer';
import type { ObsidianWorkspaceAdapter } from '@/core/obsidian/ObsidianWorkspaceAdapter';

function createAdapter(): ObsidianWorkspaceAdapter & { moved: unknown[][]; trashed: string[] } {
  const adapter: ObsidianWorkspaceAdapter & { moved: unknown[][]; trashed: string[] } = {
    backlinks: async () => ['Notes/source.md'],
    move: async (...args) => { adapter.moved.push(args); },
    setProperty: async () => undefined,
    trash: async (path) => { adapter.trashed.push(path); },
    moved: [],
    trashed: [],
  };
  return adapter;
}

async function connectClient(endpoint: string, token: string): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(endpoint), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  }));
  return client;
}

describe('ObsidianWorkspaceToolBridgeServer', () => {
  it('never issues credentials when disposed during first connection startup', async () => {
    const bridge = new ObsidianWorkspaceToolBridgeServer(createAdapter());
    const opening = bridge.createConnection();
    const closed = bridge.dispose();
    await expect(opening).rejects.toThrow('disposed');
    await closed;
  });

  it('isolates tool discovery metadata per connection without granting operations', async () => {
    const bridge = new ObsidianWorkspaceToolBridgeServer(createAdapter());
    const hinted = await bridge.createConnection({ 'example/eager': true });
    const plain = await bridge.createConnection();
    const client = await connectClient(hinted.endpoint, hinted.token);
    const other = await connectClient(plain.endpoint, plain.token);
    try {
      expect((await client.listTools()).tools[0]._meta).toEqual({ 'example/eager': true });
      expect((await other.listTools()).tools[0]._meta).toBeUndefined();
      const denied = await client.callTool({ name: 'vault', arguments: { operation: 'trash', path: 'Example.md' } });
      expect(denied.isError).toBe(true);
    } finally {
      await client.close();
      await other.close();
      await bridge.dispose();
    }
  });

  it('routes an authenticated operation through the live Obsidian adapter', async () => {
    const adapter = createAdapter();
    const bridge = new ObsidianWorkspaceToolBridgeServer(adapter);
    const connection = await bridge.createConnection();
    let client: Client | null = null;
    try {
      client = await connectClient(connection.endpoint, connection.token);
      const result = await client.callTool({
        name: 'vault',
        arguments: { operation: 'move', path: 'Notes/old.md', destination: 'Archive/old.md' },
      });

      expect(result.isError).toBe(true);
      bridge.setAllowedOperations(connection.token, ['move']);
      const allowed = await client.callTool({
        name: 'vault',
        arguments: { operation: 'move', path: 'Notes/old.md', destination: 'Archive/old.md' },
      });
      expect(allowed.isError).not.toBe(true);
      expect(adapter.moved).toEqual([['Notes/old.md', 'Archive/old.md']]);
    } finally {
      await client?.close();
      await bridge.dispose();
    }
  });

  it('rejects credentials after their operations have been disabled', async () => {
    const adapter = createAdapter();
    const bridge = new ObsidianWorkspaceToolBridgeServer(adapter);
    const connection = await bridge.createConnection();
    bridge.setAllowedOperations(connection.token, ['backlinks']);
    let client: Client | null = null;
    try {
      client = await connectClient(connection.endpoint, connection.token);
      const result = await client.callTool({
        name: 'vault',
        arguments: { operation: 'trash', path: 'Notes/old.md' },
      });

      expect(result.isError).toBe(true);
      expect(adapter.trashed).toEqual([]);
    } finally {
      await client?.close();
      bridge.releaseConnection(connection.token);
      await bridge.dispose();
    }
  });

  it('does not accept requests without a valid bearer token', async () => {
    const bridge = new ObsidianWorkspaceToolBridgeServer(createAdapter());
    const connection = await bridge.createConnection();
    try {
      const response = await fetch(connection.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } }),
      });

      expect(response.status).toBe(401);
    } finally {
      await bridge.dispose();
    }
  });
});

it('scopes web_get to a single credential and exact current-turn URLs, independently of vault access', async () => {
  const read = jest.fn(async (_url: string, _signal: AbortSignal) => 'untrusted result');
  const bridge = new ObsidianWorkspaceToolBridgeServer(createAdapter(), read);
  const a = await bridge.createConnection();
  const b = await bridge.createConnection();
  bridge.setAllowedOperations(a.token, ['backlinks']);
  const access = bridge.enableWebGet(a.token)!;
  const client = await connectClient(a.endpoint, a.token);
  const other = await connectClient(b.endpoint, b.token);
  const url = 'https://example.org/path?q=1';
  const call = (target = url, extra = {}) => client.callTool({ name: 'web_get', arguments: { url: target, ...extra } });
  try {
    expect((await client.listTools()).tools.map(t => t.name)).toContain('web_get');
    expect((await other.listTools()).tools.map(t => t.name)).toEqual(['vault']);
    expect((await call()).isError).toBe(true);
    const signal = new AbortController().signal;
    access.beginTurn('Summarize ' + url, signal);
    for (const target of [url + '&secret=1', url.slice(0, -4), 'https://selection.example.org/']) {
      expect((await call(target)).isError).toBe(true);
    }
    expect((await call(url, { method: 'POST' })).isError).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect((await call()).content).toEqual([{ type: 'text', text: expect.stringContaining('untrusted result') }]);
    expect((await call()).isError).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    access.beginTurn('Revise', signal);
    expect(read.mock.calls[0][1].aborted).toBe(true);
    expect((await call()).isError).toBe(true);
    access.beginTurn(url, signal);
    bridge.setAllowedOperations(a.token, []);
    expect((await call()).isError).toBe(true);
    access.dispose();
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(['vault']);
  } finally {
    await client.close();
    await other.close();
    await bridge.dispose();
  }
});
