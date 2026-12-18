import type { ProviderExecutionTransitionHook } from '@/core/execution/ProviderExecutionLifecycleRegistry';
import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { ProviderHost } from '@/core/providers/ProviderHost';

import type { MetadataPatch, OpencodeDiscoveryHost, OpencodeWorkerHost } from '../metadata/OpencodeWorkerHost';
import { updateOpencodeProviderSettings } from '../settings';

export function createOpencodeWorkerHost(plugin: ProviderHost, mode: 'metadata'): OpencodeDiscoveryHost;
export function createOpencodeWorkerHost(plugin: ProviderHost, mode: 'execution'): OpencodeWorkerHost;
export function createOpencodeWorkerHost(plugin: ProviderHost, mode: 'execution' | 'metadata'): OpencodeWorkerHost {
  const host = createProviderWorkerHost(plugin, 'opencode', mode === 'execution' ? 'bridge' : 'metadata');
  return Object.assign(host, {
    async commitMetadata(patch: MetadataPatch, signal?: AbortSignal) {
      await plugin.mutateSettings(settings => {
        signal?.throwIfAborted();
        const { availableModes, selectedMode, discoveredModels, thinkingOptionsByModel } = patch;
        updateOpencodeProviderSettings(settings, {
          ...(availableModes ? { availableModes } : {}),
          ...(selectedMode ? { selectedMode } : {}),
          ...(discoveredModels ? { discoveredModels } : {}),
          ...(thinkingOptionsByModel ? { thinkingOptionsByModel } : {}),
        });
      });
      plugin.notifyProviderChatOptionsChanged('opencode');
    },
    ...(mode === 'metadata' ? {
      registerTransitionHook: (hook: ProviderExecutionTransitionHook) =>
        plugin.executionLifecycleRegistry.registerTransitionHook('opencode', hook),
    } : {}),
  });
}
