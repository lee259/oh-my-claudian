import type { WorkspaceToolHost } from '@/core/providers/createProviderWorkerHost';

import type {
  ProviderExecutionBackend,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ClaudeWorkspaceServices } from '../app/ClaudeWorkspaceServices';
import { ClaudeExecutionSession } from './ClaudeExecutionSession';

type ClaudeExecutionBackendServices = Pick<
  ClaudeWorkspaceServices,
  'agentManager' | 'commandCatalog' | 'mcpManager' | 'pluginManager'
>;

export class ClaudeExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'claude' as const;

  constructor(
    private readonly host: WorkspaceToolHost,
    private readonly services: ClaudeExecutionBackendServices,
  ) {}

  createSession(config: ProviderSessionConfig): ClaudeExecutionSession {
    return new ClaudeExecutionSession(
      this.host,
      this.services,
      config,
    );
  }
}
