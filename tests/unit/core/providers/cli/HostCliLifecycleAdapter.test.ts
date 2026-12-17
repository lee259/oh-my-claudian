import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHostCliLifecycleAdapter } from '@/core/providers/cli/HostCliLifecycleAdapter';
import type { ProviderHost } from '@/core/providers/ProviderHost';

describe('Host CLI lifecycle adapter', () => {
  it('uses the configured binary for both inspection and update even with a different PATH', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'claudian-cli-target-'));
    const cliPath = path.join(directory, 'agent');
    writeFileSync(cliPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const host = {
      app: { vault: { adapter: { basePath: '/vault' } } }, getResolvedProviderCliPath: async () => cliPath,
      getActiveEnvironmentVariables: () => 'PATH=/other/installation',
    } as unknown as ProviderHost;
    const adapter = createHostCliLifecycleAdapter('test', {
      binaryName: 'agent', displayName: 'Test', update: { command: 'agent', args: ['update'] },
    });
    try {
      const target = await adapter.resolveTarget(host);
      expect(target?.versionCommand).toEqual({ command: cliPath, args: ['--version'] });
      expect(target?.updateCommand).toEqual({ command: cliPath, args: ['update'] });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it('does not pass application state or configuration writers to launch callbacks', async () => {
  const inspect = jest.fn().mockReturnValue({});
  const adapter = createHostCliLifecycleAdapter('demo', {
    binaryName: 'demo', displayName: 'Demo', install: { command: 'demo', args: [] },
  }, { environment: inspect });
  await adapter.resolveInstallCommand({
    app: { vault: { adapter: { basePath: '/vault' } } },
    settings: { providerConfigs: { demo: { enabled: true }, unrelated: { value: 1 } } },
    getActiveEnvironmentVariables: () => '',
    mutateSettings: jest.fn(),
  } as never);
  const launch = inspect.mock.calls[0][0];
  expect(launch).not.toHaveProperty('settings');
  expect(launch).not.toHaveProperty('app');
  expect(launch).not.toHaveProperty('mutateSettings');
  expect(launch.config).toEqual({ enabled: true });
});
