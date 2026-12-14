import { resolve } from 'node:path';

import { checkObsidianCli } from '@/core/obsidian/ObsidianCliCheck';
import { runProcessProbe } from '@/core/process/ProcessProbe';

jest.mock('@/core/process/ProcessProbe');
const probe = jest.mocked(runProcessProbe);
const cwd = resolve('My Notes & Projects');
const signal = new AbortController().signal;
const cli = resolve('obsidian-cli');

beforeEach(() => probe.mockReset());

it('checks the named vault with literal arguments and a bounded direct process', async () => {
  probe.mockResolvedValueOnce(cwd + '\r\n');
  await expect(checkObsidianCli(cli, cwd, signal)).resolves.toBe('ready');
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({
    command: cli, args: ['vault=My Notes & Projects', 'vault', 'info=path'], cwd, directSpawn: true, signal,
  }), 5000);
});

it.each([null, '', 'Command line interface is not enabled.', 'Error: vault not found', cwd + '\nMore'])('does not treat a successful exit with unverified output as ready (%s)', async text => {
  probe.mockResolvedValueOnce(text);
  await expect(checkObsidianCli(cli, cwd, signal)).resolves.toBe('unavailable');
});

it('distinguishes a different vault and never retries without a target', async () => {
  probe.mockResolvedValueOnce(resolve('Other', 'My Notes & Projects'));
  await expect(checkObsidianCli(cli, cwd, signal)).resolves.toBe('mismatch');
  expect(probe).toHaveBeenCalledTimes(1);
});

it('skips execution without a known vault or trusted launcher', async () => {
  await expect(checkObsidianCli(null, cwd, signal)).resolves.toBe('unavailable');
  await expect(checkObsidianCli(cli, null, signal)).resolves.toBe('unavailable');
  expect(probe).not.toHaveBeenCalled();
});
