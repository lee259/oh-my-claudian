import { createCodexQuota, decodeCodexQuota } from '@/providers/codex/runtime/CodexAccountQuota';

it('reads scoped windows once, converts seconds and keeps zero credits', () => {
  const limits = { primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1893456000 },
    secondary: { usedPercent: 99 }, credits: { balance: '0' } };
  expect(decodeCodexQuota({ rateLimits: limits, rateLimitsByLimitId: { codex: limits } })).toEqual({
    windows: [{ minutes: 300, used: 0, resetAt: 1893456000000 }, { used: 99 }], credits: 0,
  });
  expect(decodeCodexQuota({ rateLimits: { credits: { unlimited: true } } }).credits).toBe('unlimited');
});

it('initializes a disposable app server and never opens a thread or starts a turn', async () => {
  const { CodexAppServerProcess } = await import('@/providers/codex/runtime/CodexAppServerProcess');
  const { CodexRpcTransport } = await import('@/providers/codex/runtime/CodexRpcTransport');
  const host = { workingDirectory: process.cwd(), config: {}, environmentText: '', resolveCliPath: async () => 'codex' };
  jest.spyOn(CodexAppServerProcess.prototype, 'start').mockImplementation(() => {});
  const shutdown = jest.spyOn(CodexAppServerProcess.prototype, 'shutdown').mockResolvedValue();
  jest.spyOn(CodexRpcTransport.prototype, 'start').mockImplementation(() => {});
  jest.spyOn(CodexRpcTransport.prototype, 'notify').mockImplementation(() => {});
  const request = jest.spyOn(CodexRpcTransport.prototype, 'request')
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ rateLimits: { primary: { usedPercent: 20 } } });
  try {
    await expect(createCodexQuota(host as never).read()).resolves.toMatchObject({ windows: [{ used: 20 }] });
    expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'account/rateLimits/read']);
    expect(shutdown).toHaveBeenCalledTimes(1);
  } finally {
    jest.restoreAllMocks();
  }
});
