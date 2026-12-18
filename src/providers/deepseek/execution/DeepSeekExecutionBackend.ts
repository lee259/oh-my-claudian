import type { ProviderExecutionBackend,  ProviderSessionConfig } from '@/core/execution';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { SlashCommand } from '@/core/types';

import type { DeepSeekHost } from '../runtime/DeepSeekHost';
import { DeepSeekExecutionSession } from './DeepSeekExecutionSession';

export class DeepSeekExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'deepseek';
  constructor(private readonly host: ProviderWorkerHost, private readonly deepseek: () => DeepSeekHost, private readonly commandCatalog?: { setCommandSnapshot(commands: SlashCommand[]): void }) {}
  createSession(config: ProviderSessionConfig): DeepSeekExecutionSession {
    return new DeepSeekExecutionSession(this.host, config, this.deepseek(), this.commandCatalog);
  }
}
