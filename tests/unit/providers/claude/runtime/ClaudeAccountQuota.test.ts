import { createClaudeQuota, decodeClaudeQuota } from '@/providers/claude/runtime/ClaudeAccountQuota';

it('distinguishes no subscription, unknown utilization, and an exhausted plan', () => {
  expect(decodeClaudeQuota({ rate_limits_available: false })).toEqual({ windows: [], noPlan: true });
  expect(decodeClaudeQuota({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: null }, seven_day: { utilization: 100, resets_at: '2030-01-01T00:00:00Z' },
  } }).windows).toEqual([{ minutes: 300, used: null }, { minutes: 10080, used: 100, resetAt: 1893456000000 }]);
});

it('runs only usage control, closes the promptless SDK query and isolates CLI and environment changes', async () => {
  const previous = process.env.CLAUDE_AGENT_SDK_VERSION;
  const usage = jest.fn(async () => {
    // The SDK sets this on first import inside Obsidian.
    process.env.CLAUDE_AGENT_SDK_VERSION = 'test';
    return { rate_limits_available: false };
  });
  const close = jest.fn();
  const query = jest.fn((_input: { prompt: AsyncIterable<unknown> }) => ({
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: usage, close,
  }));
  const sdk = jest.spyOn(await import('@/providers/claude/loadClaudeAgentSdk'), 'loadClaudeAgentQuery')
    .mockResolvedValue(query as never);
  let cli = '/fixture/claude';
  const host = { resolveCliPath: async () => cli, vaultPath: '/fixture', environmentText: '' };
  try {
    const service = createClaudeQuota(host as never, () => '/fixture');
    await service.read();
    await service.read();
    expect(usage).toHaveBeenCalledTimes(1);
    expect(usage).toHaveBeenCalledWith({ skipBehaviors: true });
    expect(await query.mock.calls[0][0].prompt[Symbol.asyncIterator]().next()).toMatchObject({ done: true });
    cli = '/fixture/other';
    await service.read();
    host.environmentText = 'CLAUDE_CONFIG_DIR=/new';
    await service.read();
    expect(close).toHaveBeenCalledTimes(3);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_AGENT_SDK_VERSION;
    else process.env.CLAUDE_AGENT_SDK_VERSION = previous;
    sdk.mockRestore();
  }
});
