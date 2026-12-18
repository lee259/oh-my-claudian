import type { FetchLike, Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import type * as LegacySseTransportModule from '@/core/mcp/LegacySseTransport';

describe('createLegacySseTransport', () => {
  const url = new URL('https://example.com/sse');
  const fetch = jest.fn() as unknown as FetchLike;

  afterEach(() => {
    jest.dontMock('@modelcontextprotocol/sdk/client/sse.js');
  });

  it('constructs the SDK legacy SSE transport through the compatibility seam', () => {
    const transport: Transport = {
      start: jest.fn(),
      send: jest.fn(),
      close: jest.fn(),
    };
    const constructor = jest.fn().mockImplementation(() => transport);
    jest.doMock('@modelcontextprotocol/sdk/client/sse.js', () => ({
      SSEClientTransport: constructor,
    }));

    let created: Transport | undefined;
    jest.isolateModules(() => {
      const { createLegacySseTransport } = jest.requireActual<typeof LegacySseTransportModule>(
        '@/core/mcp/LegacySseTransport',
      );
      created = createLegacySseTransport(url, { fetch });
    });

    expect(created).toBe(transport);
    expect(constructor).toHaveBeenCalledWith(url, { fetch });
  });

  it('fails with a descriptive error when the SDK removes the legacy export', () => {
    jest.doMock('@modelcontextprotocol/sdk/client/sse.js', () => ({}));

    jest.isolateModules(() => {
      const { createLegacySseTransport } = jest.requireActual<typeof LegacySseTransportModule>(
        '@/core/mcp/LegacySseTransport',
      );
      expect(() => createLegacySseTransport(url, { fetch }))
        .toThrow('The MCP SDK does not support legacy SSE transports');
    });
  });
});
