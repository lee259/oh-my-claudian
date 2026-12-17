import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '@/core/execution';

import type { OpencodeCommandCatalog } from '../commands/OpencodeCommandCatalog';
import type { OpencodeWorkerHost } from '../metadata/OpencodeWorkerHost';
import {
  type OpencodeAcpSessionKernelFactory,
  OpencodeExecutionSession,
} from './OpencodeExecutionSession';

export interface OpencodeExecutionBackendOptions {
  readonly commandCatalog?: Pick<OpencodeCommandCatalog, 'setCommandSnapshot'>;
  readonly createKernel?: OpencodeAcpSessionKernelFactory;
  readonly refreshModelCatalog?: (signal?: AbortSignal) => Promise<boolean>;
}

export class OpencodeExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'opencode' as const;

  constructor(
    private readonly plugin: OpencodeWorkerHost,
    private readonly options: OpencodeExecutionBackendOptions = {},
  ) {}

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new OpencodeExecutionSession(this.plugin, config, this.options);
  }
}
