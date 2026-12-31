import { buildAgentConfig } from '@/providers/opencode/runtime/OpencodeExecutionAgents';

describe('OpenCode read-only execution', () => {
  it.each([false, true])('keeps legacy webfetch without granting Code Mode (workspace tool enabled: %s)', (enabled) => {
    const agent = buildAgentConfig('readonly', enabled);
    const permission = agent.definition?.permission as Record<string, unknown>;

    // In OpenCode 2.7, execute plus webfetch also permits HTTP POST to the same URL.
    expect(permission).toMatchObject({
      '*': 'deny',
      external_directory: 'deny',
      read: { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny', '*.env.example': 'allow' },
      webfetch: 'allow',
    });
    for (const action of ['execute', 'opencode_api', 'shell', 'bash', 'edit', 'write']) {
      expect(permission[action] ?? permission['*']).toBe('deny');
    }
  });
});
