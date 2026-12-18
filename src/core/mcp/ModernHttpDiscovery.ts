import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ImplementationSchema, ListToolsResultSchema, ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import * as z from 'zod/v4';

const REVISION = '2026-07-28';
const META_PREFIX = 'io.modelcontextprotocol/';
const DiscoverySchema = z.object({
  supportedVersions: z.array(z.string()),
  capabilities: z.object({ tools: z.object({}).optional() }),
  _meta: z.record(z.string(), z.unknown()).optional(),
});
const UnsupportedRevisionSchema = z.object({
  code: z.literal(-32022),
  data: z.object({ supported: z.array(z.string()).min(1) }),
});
const ModernToolSchema = ToolSchema.omit({ outputSchema: true, execution: true }).extend({
  inputSchema: z.looseObject({ type: z.literal('object'), $schema: z.string().optional() }),
  outputSchema: z.looseObject({ $schema: z.string().optional() }).optional(),
});
const ModernListSchema = ListToolsResultSchema.extend({
  tools: z.array(ModernToolSchema),
  resultType: z.literal('complete'),
  ttlMs: z.number().int().nonnegative(),
  cacheScope: z.enum(['public', 'private']),
});

type ClientInfo = { name: string; version: string };
type DiscoveryMethod = 'server/discover' | 'tools/list';
type HttpProbe = {
  url: URL;
  fetch: typeof fetch;
  requestInit?: RequestInit;
  signal: AbortSignal;
  clientInfo: ClientInfo;
};
type Exchange =
  | { kind: 'result'; result: unknown }
  | { kind: 'rpc-error'; error: unknown }
  | { kind: 'http-error'; status: number; body: string };

class HttpProbeResponse extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`HTTP ${status} during version negotiation`);
  }
}

async function exchange(probe: HttpProbe, method: DiscoveryMethod, id: string): Promise<Exchange> {
  const headers = new Headers(probe.requestInit?.headers);
  headers.set('mcp-protocol-version', REVISION);
  headers.set('mcp-method', method);
  // Each modern request is stateless. The existing transport handles JSON and SSE framing.
  const transport = new StreamableHTTPClientTransport(probe.url, {
    requestInit: { ...probe.requestInit, headers },
    fetch: async (input, init) => {
      const response = await probe.fetch(input, init);
      if (!response.ok) throw new HttpProbeResponse(response.status, await response.text());
      return response;
    },
  });
  const abort = () => { void transport.close(); };
  await transport.start();
  try {
    return await new Promise((resolve, reject) => {
      transport.onclose = () => reject(
        probe.signal.reason instanceof Error ? probe.signal.reason : new Error('Connection closed during MCP request'),
      );
      transport.onerror = reject;
      transport.onmessage = message => {
        if (!('id' in message) || message.id !== id) return;
        if ('result' in message) resolve({ kind: 'result', result: message.result });
        else if ('error' in message) resolve({ kind: 'rpc-error', error: message.error });
      };
      probe.signal.addEventListener('abort', abort, { once: true });
      if (probe.signal.aborted) { abort(); return; }
      void transport.send({
        jsonrpc: '2.0', id, method,
        params: { _meta: {
          [META_PREFIX + 'protocolVersion']: REVISION,
          [META_PREFIX + 'clientInfo']: probe.clientInfo,
          [META_PREFIX + 'clientCapabilities']: {},
        } },
      }).catch(reject);
    });
  } catch (error) {
    if (error instanceof HttpProbeResponse) return { kind: 'http-error', status: error.status, body: error.body };
    throw error;
  } finally {
    probe.signal.removeEventListener('abort', abort);
    await transport.close();
  }
}

function readHttpRpcError(body: string): unknown {
  try { return (JSON.parse(body) as { error?: unknown } | null)?.error; }
  catch { return undefined; }
}

async function discover(probe: HttpProbe) {
  // UnsupportedProtocolVersion can request one corrective retry on a mutual version.
  for (const id of ['discover-1', 'discover-2']) {
    const reply = await exchange(probe, 'server/discover', id);
    if (reply.kind === 'result') {
      const parsed = DiscoverySchema.safeParse(reply.result);
      return parsed.success && parsed.data.supportedVersions.includes(REVISION) ? parsed.data : null;
    }
    if (reply.kind === 'http-error' && (reply.status === 401 || reply.status === 403 || reply.status >= 500)) {
      throw new Error(`HTTP ${reply.status} during MCP version negotiation`);
    }
    const error = UnsupportedRevisionSchema.safeParse(reply.kind === 'rpc-error' ? reply.error : readHttpRpcError(reply.body));
    if (!error.success) return null;
    if (error.data.data.supported.includes(REVISION) && id === 'discover-1') continue;
    if (error.data.data.supported.some(version => /^\d{4}-\d{2}-\d{2}$/.test(version) && version >= REVISION)) {
      throw new Error('Unsupported protocol version during MCP discovery');
    }
    return null;
  }
  return null;
}

export async function tryDiscoverModernHttp(probe: HttpProbe) {
  const result = await discover(probe);
  if (!result) return null;
  const identity = ImplementationSchema.safeParse(result._meta?.[META_PREFIX + 'serverInfo']);
  let tools: z.infer<typeof ModernListSchema>['tools'] = [];
  if (result.capabilities.tools) {
    try {
      const response = await exchange(probe, 'tools/list', 'list-tools');
      if (response.kind === 'result') tools = ModernListSchema.parse(response.result).tools;
    } catch {
      // A successful discovery is still shown if the tools probe fails.
    }
  }
  return {
    success: true,
    serverName: identity.data?.name,
    serverVersion: identity.data?.version,
    tools: tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
  };
}
