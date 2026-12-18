import type { ProviderExecutionTransitionHook } from '@/core/execution/ProviderExecutionLifecycleRegistry';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

import type { OpencodeProviderSettings } from '../settings';

export type MetadataPatch = Partial<Pick<OpencodeProviderSettings,
  'availableModes' | 'selectedMode' | 'discoveredModels' | 'thinkingOptionsByModel'>>;

export interface OpencodeWorkerHost extends ProviderWorkerHost {
  commitMetadata(patch: MetadataPatch, signal?: AbortSignal): Promise<void>;
}

export interface OpencodeDiscoveryHost extends OpencodeWorkerHost {
  registerTransitionHook(hook: ProviderExecutionTransitionHook): () => void;
}
