import * as z from 'zod/v4';

import { OBSIDIAN_WORKSPACE_OPERATIONS } from './ObsidianWorkspaceTool';

export const OBSIDIAN_WORKSPACE_TOOL_INPUT_SCHEMA = {
  operation: z.enum(OBSIDIAN_WORKSPACE_OPERATIONS),
  path: z.string().optional(),
  name: z.string().optional(),
  value: z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(z.string()),
    z.null(),
  ]).optional(),
  destination: z.string().optional(),
};
