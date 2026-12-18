import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '@/core/execution';
import type { ProviderCommandCatalog } from '@/core/providers/commands/ProviderCommandCatalog';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

import type { DefaultHermesAcpSessionKernel} from './HermesAcpSessionKernel';
import { type HermesAcpSessionKernel } from './HermesAcpSessionKernel';
import { HermesExecutionSession } from './HermesExecutionSession';

export interface HermesExecutionBackendOptions {
  readonly createKernel?: (options: ConstructorParameters<typeof DefaultHermesAcpSessionKernel>[0]) => HermesAcpSessionKernel;
  readonly commandCatalog?: Pick<ProviderCommandCatalog, 'setCommandSnapshot'>;
}

export class HermesExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'hermes' as const;

  constructor(
    private readonly plugin: ProviderWorkerHost,
    private readonly options: HermesExecutionBackendOptions = {},
  ) {}

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new HermesExecutionSession(this.plugin, config, this.options);
  }
}
