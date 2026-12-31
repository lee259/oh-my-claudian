import { OBSIDIAN_WORKSPACE_MCP_SERVER_NAME } from '@/core/obsidian/ObsidianWorkspaceTool';

import type { OpencodeExecutionProfile } from '../execution/OpencodeSessionContract';
import type { OpencodeManagedAgentConfig } from './OpencodeLaunchArtifacts';

export const AUX_AGENT_IDS: Record<Exclude<OpencodeExecutionProfile, 'managed'>, string> = {
  passive: 'claudian-execution-passive',
  readonly: 'claudian-execution-readonly',
};

export const WEB_GET_ACTION = `${OBSIDIAN_WORKSPACE_MCP_SERVER_NAME}_web_get`;

const READ_PERMISSION = Object.freeze({
  '*': 'allow',
  '*.env': 'deny',
  '*.env.*': 'deny',
  '*.env.example': 'allow',
});

export function buildAgentConfig(
  profile: Exclude<OpencodeExecutionProfile, 'managed'>,
  enableObsidianWorkspaceTool = false,
  enableWebGet = false,
): OpencodeManagedAgentConfig {
  return profile === 'readonly'
    ? {
      definition: {
        description: 'Claudian read-only execution agent.',
        mode: 'primary',
        permission: {
          '*': 'deny',
          codesearch: 'allow',
          external_directory: 'deny',
          glob: 'allow',
          grep: 'allow',
          lsp: 'allow',
          read: READ_PERMISSION,
          webfetch: 'allow',
          websearch: 'allow',
          ...(enableObsidianWorkspaceTool && enableWebGet ? {
            [`${OBSIDIAN_WORKSPACE_MCP_SERVER_NAME}_vault`]: 'allow',
            [WEB_GET_ACTION]: 'allow',
          } : enableObsidianWorkspaceTool ? { [`${OBSIDIAN_WORKSPACE_MCP_SERVER_NAME}_*`]: 'allow' } : {}),
        },
      },
      id: AUX_AGENT_IDS.readonly,
    }
    : {
      definition: {
        description: 'Claudian passive execution agent.',
        mode: 'primary',
        permission: {
          '*': 'deny',
          external_directory: 'deny',
          ...(enableObsidianWorkspaceTool ? { [`${OBSIDIAN_WORKSPACE_MCP_SERVER_NAME}_*`]: 'allow' } : {}),
        },
      },
      id: AUX_AGENT_IDS.passive,
    };
}
