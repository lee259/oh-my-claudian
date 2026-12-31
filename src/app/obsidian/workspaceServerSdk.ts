import * as z from 'zod/v4';

export { OBSIDIAN_WORKSPACE_TOOL_INPUT_SCHEMA } from '../../core/obsidian/workspaceToolSchema';
export { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
export { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export const WEB_GET_SCHEMA = z.strictObject({ url: z.string().min(1).max(2048) });
