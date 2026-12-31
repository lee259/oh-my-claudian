import { createAntigravityQuota, decodeAntigravityQuota } from '@/providers/antigravity/runtime/AntigravityAccountQuota';

it('uses only native buckets and never includes account descriptions or raw response', () => {
  const command = { data: { description: 'secret', groups: [{ buckets: [
    { name: 'Gemini', remaining_fraction: 0 }, { name: 'Other', remaining_fraction: null },
  ] }] } };
  expect(decodeAntigravityQuota({ response: 'secret', command })).toEqual({ windows: [
    { label: 'Gemini', used: 100 }, { label: 'Other', used: null },
  ] });
  expect(() => decodeAntigravityQuota({ status: 'error' })).toThrow();
});

it('preserves group names and normalizes generic limit buckets into structured windows', () => {
  const command = {
    data: {
      groups: [
        {
          name: 'Gemini',
          buckets: [
            { name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.609 },
            { name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.977 },
          ],
        },
        {
          buckets: [
            { name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
          ],
        },
      ],
    },
  };
  const decoded = decodeAntigravityQuota({ command });
  expect(decoded.windows).toHaveLength(3);
  expect(decoded.windows[0]).toMatchObject({ label: 'Gemini', minutes: 10080 });
  expect(decoded.windows[0].used).toBeCloseTo(39.1, 1);
  expect(decoded.windows[1]).toMatchObject({ label: 'Gemini', minutes: 300 });
  expect(decoded.windows[1].used).toBeCloseTo(2.3, 1);
  expect(decoded.windows[2]).toEqual({ label: undefined, minutes: 10080, used: 0, resetAt: undefined });
});

it('never runs usage on an unverified agy and only requests structured output on supported versions', async () => {
  const run = jest.spyOn(await import('@/core/process/ProcessProbe'), 'runProcessProbe')
    .mockResolvedValueOnce('1.5.30').mockResolvedValueOnce('1.6.4\n')
    .mockResolvedValueOnce(JSON.stringify({ command: { data: { groups: [] } } }));
  const host = { workingDirectory: '/fixture', environmentText: '', resolveCliPath: async () => '/fixture/agy' };
  try {
    const service = createAntigravityQuota(host as never);
    await expect(service.read()).rejects.toThrow('unavailable');
    await expect(service.read()).resolves.toEqual({ windows: [] });
    expect(run.mock.calls.map(([spec]) => spec.args)).toEqual([['--version'], ['--version'], ['usage', '--json']]);
  } finally {
    run.mockRestore();
  }
});
