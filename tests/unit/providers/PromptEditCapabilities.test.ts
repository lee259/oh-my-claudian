import '@/providers';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';

it('opts into prompt edits only for checkpoint-capable sessions', () => {
  for (const id of ['claude', 'codex', 'pi', 'grok', 'deepseek'] as const) {
    expect(ProviderRegistry.getCapabilities(id).forkMode).toBe('checkpoint');
  }
  for (const id of ['omp', 'cursor', 'hermes', 'antigravity', 'opencode'] as const) {
    expect(ProviderRegistry.getCapabilities(id).forkMode).not.toBe('checkpoint');
  }
  expect(ProviderRegistry.getCapabilities('opencode', { nativeVersion: 2 }).forkMode).toBe('checkpoint');
  expect(ProviderRegistry.getCapabilities('antigravity', { checkpointForks: true }).forkMode).toBe('checkpoint');
});
