import type { ServerResponse } from 'node:http';

import { createTestHttpServer, type TestHttpServer } from '@test/helpers/TestHttpServer';

import { testMcpServer } from '@/core/mcp/McpTester';

const MODERN = '2026-07-28';
const LEGACY = '2025-06-18';
const TOKEN = 'Bearer local-test';
const SERVER_INFO = { name: 'test-mcp', version: '1.0.0' };
const TOOL = { name: 'probe_tool', description: 'Test tool', inputSchema: { type: 'object' } };

function send(response: ServerResponse, value: unknown, media: 'json' | 'sse', status = 200): void {
  const json = JSON.stringify(value);
  response.writeHead(status, { 'Content-Type': media === 'sse' ? 'text/event-stream' : 'application/json' });
  response.end(media === 'sse' ? `event: message\ndata: ${json}\n\n` : json);
}

function probe(fixture: TestHttpServer) {
  return testMcpServer({
    name: 'test',
    config: { type: 'http', url: fixture.getUrl(), headers: { Authorization: TOKEN } },
    enabled: true,
    contextSaving: false,
  });
}

describe('MCP HTTP discovery over real HTTP', () => {
  let fixture: TestHttpServer | undefined;

  afterEach(async () => {
    if (!fixture) return;
    const { server } = fixture;
    fixture = undefined;
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  });

  it.each(['json', 'sse'] as const)('discovers and lists tools with modern %s responses', async (media) => {
    fixture = await createTestHttpServer((request, response) => {
      const { method, id } = JSON.parse(request.body);
      const result = method === 'server/discover'
        ? {
          supportedVersions: [MODERN], capabilities: { tools: {} },
          _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
        }
        : { resultType: 'complete', cacheScope: 'private', ttlMs: 0, tools: [TOOL] };
      send(response, { jsonrpc: '2.0', id, result }, media);
    });

    await expect(probe(fixture)).resolves.toEqual({
      success: true, serverName: SERVER_INFO.name, serverVersion: SERVER_INFO.version, tools: [TOOL],
    });

    expect(fixture.received.map(request => JSON.parse(request.body).method)).toEqual(['server/discover', 'tools/list']);
    for (const request of fixture.received) {
      const { method, params } = JSON.parse(request.body);
      expect(request.headers).toMatchObject({
        authorization: TOKEN, 'mcp-method': method, 'mcp-protocol-version': MODERN,
      });
      expect(params._meta).toMatchObject({
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientInfo': { name: 'claudian-tester', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      });
    }
  });

  it('falls back to initialize and uses the negotiated legacy version and session', async () => {
    fixture = await createTestHttpServer((request, response) => {
      if (request.method === 'GET') {
        response.writeHead(405).end();
        return;
      }
      const { method, id } = JSON.parse(request.body);
      if (method === 'server/discover') {
        send(response, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }, 'sse');
      } else if (method === 'initialize') {
        response.setHeader('Mcp-Session-Id', 'legacy-session');
        send(response, {
          jsonrpc: '2.0', id,
          result: { protocolVersion: LEGACY, capabilities: { tools: {} }, serverInfo: SERVER_INFO },
        }, 'sse');
      } else if (method === 'notifications/initialized') {
        response.writeHead(202).end();
      } else {
        send(response, { jsonrpc: '2.0', id, result: { tools: [TOOL] } }, 'sse');
      }
    });

    await expect(probe(fixture)).resolves.toMatchObject({ success: true, tools: [TOOL] });
    const posts = fixture.received.filter(request => request.method === 'POST');
    expect(posts.map(request => JSON.parse(request.body).method)).toEqual([
      'server/discover', 'initialize', 'notifications/initialized', 'tools/list',
    ]);
    expect(posts[1].headers['mcp-protocol-version']).toBeUndefined();
    expect(posts[1].headers['mcp-method']).toBeUndefined();
    expect(posts[3].headers).toMatchObject({
      authorization: TOKEN, 'mcp-protocol-version': LEGACY, 'mcp-session-id': 'legacy-session',
    });
  });

  it('retries discovery once when a server returns a mutual revision', async () => {
    const ids: string[] = [];
    fixture = await createTestHttpServer((request, response) => {
      const { id } = JSON.parse(request.body);
      ids.push(id);
      if (ids.length === 1) {
        send(response, {
          jsonrpc: '2.0', id,
          error: { code: -32022, message: 'Unsupported revision', data: { supported: [MODERN] } },
        }, 'json', 400);
        return;
      }
      send(response, {
        jsonrpc: '2.0', id,
        result: { supportedVersions: [MODERN], capabilities: {} },
      }, 'json');
    });

    await expect(probe(fixture)).resolves.toMatchObject({ success: true, tools: [] });
    expect(fixture.received.map(request => JSON.parse(request.body).method)).toEqual([
      'server/discover', 'server/discover',
    ]);
    expect(new Set(ids).size).toBe(2);
  });

  it.each([401, 403, 503])('does not attempt legacy initialization after HTTP %i', async (status) => {
    fixture = await createTestHttpServer((_request, response) => {
      send(response, {}, 'json', status);
    });

    await expect(probe(fixture)).resolves.toMatchObject({ success: false, error: expect.stringContaining(`HTTP ${status}`) });
    expect(fixture.received.map(request => JSON.parse(request.body).method)).toEqual(['server/discover']);
  });
});
