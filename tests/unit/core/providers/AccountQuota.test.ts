import { AccountQuotaService } from '@/core/providers/AccountQuota';

it('shares one read across windows and expires on refresh, identity, or time changes', async () => {
  let identity = 'first';
  const read = jest.fn(async () => ({ windows: [] }));
  const service = new AccountQuotaService(() => identity, read);
  expect(read).not.toHaveBeenCalled();
  await Promise.all([service.read(), service.read()]);
  await service.read();
  expect(read).toHaveBeenCalledTimes(1);
  await service.read(true);
  identity = 'second';
  await service.read();
  expect(read).toHaveBeenCalledTimes(3);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
  try { await service.read(); } finally { clock.mockRestore(); }
  expect(read).toHaveBeenCalledTimes(4);
});

it('drops stale reads, redacts failures and retries independently', async () => {
  let identity = 'a';
  const read = jest.fn(async () => ({ windows: [] }));
  const service = new AccountQuotaService(() => identity, read);
  read.mockImplementationOnce(async () => { identity = 'b'; return { windows: [] }; });
  await expect(service.read()).rejects.toThrow('unavailable');
  read.mockRejectedValueOnce(Error('private-token'));
  await expect(service.read()).rejects.toThrow(/^Account quota unavailable$/);
  await expect(service.read()).resolves.toEqual({ windows: [] });
  service.suspend();
  await expect(service.read()).rejects.toThrow('unavailable');
  service.resume();
  await service.read();
  expect(read).toHaveBeenCalledTimes(4);
});

it('expires at the earliest reset and aborts pending reads across a workspace transition', async () => {
  const now = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
  const read = jest.fn(async (_signal: AbortSignal) => ({ windows: [{ used: 80, resetAt: now + 1000 }] }));
  const service = new AccountQuotaService(() => 'current', read);
  try {
    await service.read();
    clock.mockReturnValue(now + 1000);
    await service.read();
    expect(read).toHaveBeenCalledTimes(2);
    read.mockImplementationOnce(() => new Promise(() => {}));
    const pending = service.read(true);
    await Promise.resolve();
    service.suspend();
    expect(read.mock.calls[2][0].aborted).toBe(true);
    await expect(pending).rejects.toThrow('unavailable');
    service.resume();
    await service.read();
    expect(read).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
  }
});
