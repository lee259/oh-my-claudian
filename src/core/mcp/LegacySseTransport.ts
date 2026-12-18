import * as McpSdkSse from '@modelcontextprotocol/sdk/client/sse.js';
import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

interface LegacySseTransportOptions {
  fetch: FetchLike;
  requestInit?: RequestInit;
}

type LegacySseTransportConstructor = new (
  url: URL,
  options?: LegacySseTransportOptions,
) => Transport;

interface LegacySseModule {
  readonly SSEClientTransport?: LegacySseTransportConstructor;
}

export function createLegacySseTransport(
  url: URL,
  options: LegacySseTransportOptions,
): Transport {
  // The SDK still ships its deprecated SSE transport for servers that have not
  // migrated to Streamable HTTP. Resolve it through a compatibility seam so
  // deprecation checks stay enabled and SDK removal fails with a clear error.
  const legacyConstructor = (McpSdkSse as unknown as LegacySseModule).SSEClientTransport;
  if (typeof legacyConstructor !== 'function') {
    throw new Error('The MCP SDK does not support legacy SSE transports');
  }
  return new legacyConstructor(url, options);
}
