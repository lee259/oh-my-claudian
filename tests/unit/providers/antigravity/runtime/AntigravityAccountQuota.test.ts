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
