import type * as childProcess from 'child_process';
import { execFile } from 'child_process';
import type * as util from 'util';
import { promisify } from 'util';

import {
  parseDefaultWslDistroListOutput,
  resolveCodexExecutionTarget,
  resolveCodexExecutionTargetAsync,
} from '@/providers/codex/runtime/CodexExecutionTargetResolver';

jest.mock('child_process', () => {
  const { promisify } = jest.requireActual<typeof util>('util');
  return {
    ...jest.requireActual<typeof childProcess>('child_process'),
    execFile: Object.assign(jest.fn(), { [promisify.custom]: jest.fn() }),
  };
});

type WslListOutput = { stdout: Buffer; stderr: Buffer };
const probeWsl = jest.mocked(
  promisify(execFile) as (file: string, args: string[], options: object) => Promise<WslListOutput>,
);
const wslListOutput = (distro: string): WslListOutput => ({
  stdout: Buffer.from(`* ${distro}  Running  2`, 'utf16le'),
  stderr: Buffer.alloc(0),
});

describe('resolveCodexExecutionTarget', () => {
  it('infers the WSL distro from a \\\\wsl$ workspace path', () => {
    const target = resolveCodexExecutionTarget({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
          },
        },
      },
      hostPlatform: 'win32',
      hostVaultPath: '\\\\wsl$\\Ubuntu\\home\\user\\repo',
    });

    expect(target).toMatchObject({
      method: 'wsl',
      platformFamily: 'unix',
      platformOs: 'linux',
      distroName: 'Ubuntu',
    });
  });

  it('uses the explicit WSL distro override when the workspace path is a Windows drive path', () => {
    const target = resolveCodexExecutionTarget({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
            wslDistroOverride: 'Debian',
          },
        },
      },
      hostPlatform: 'win32',
      hostVaultPath: 'C:\\repo',
    });

    expect(target).toMatchObject({
      method: 'wsl',
      distroName: 'Debian',
    });
  });

  it('falls back to the default WSL distro when the workspace path is a Windows drive path', () => {
    const target = resolveCodexExecutionTarget({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
          },
        },
      },
      hostPlatform: 'win32',
      hostVaultPath: 'C:\\repo',
      resolveDefaultWslDistro: () => 'Ubuntu',
    });

    expect(target).toMatchObject({
      method: 'wsl',
      distroName: 'Ubuntu',
    });
  });

  it('preserves native host execution on non-Windows hosts', () => {
    const target = resolveCodexExecutionTarget({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
          },
        },
      },
      hostPlatform: 'darwin',
      hostVaultPath: '/Users/example/repo',
    });

    expect(target).toMatchObject({
      method: 'host-native',
      platformFamily: 'unix',
      platformOs: 'macos',
    });
  });
});

describe('resolveCodexExecutionTargetAsync', () => {
  const options = {
    settings: { providerConfigs: { codex: { installationMethod: 'wsl' } } },
    hostPlatform: 'win32' as const,
    hostVaultPath: 'C:/vault',
  };

  beforeEach(() => { probeWsl.mockReset(); });

  it('shares an active default distro lookup and reads the current default on a later request', async () => {
    let finish!: (output: WslListOutput) => void;
    const listOutput = new Promise<WslListOutput>(resolve => { finish = resolve; });
    probeWsl.mockReturnValue(listOutput);

    const first = resolveCodexExecutionTargetAsync(options);
    const second = resolveCodexExecutionTargetAsync({ ...options, hostVaultPath: 'D:/other-vault' });
    finish(wslListOutput('Ubuntu'));

    const targets = await Promise.all([first, second]);
    expect(probeWsl).toHaveBeenCalledTimes(1);
    expect(targets.map(target => target.distroName)).toEqual(['Ubuntu', 'Ubuntu']);
    expect(probeWsl).toHaveBeenCalledWith('wsl.exe', ['--list', '--verbose'], {
      encoding: null, timeout: 5_000, windowsHide: true,
    });

    probeWsl.mockResolvedValue(wslListOutput('Debian'));
    await expect(resolveCodexExecutionTargetAsync(options)).resolves.toMatchObject({ distroName: 'Debian' });
    expect(probeWsl).toHaveBeenCalledTimes(2);
  });

  it('retries after a failed default distro lookup', async () => {
    probeWsl.mockRejectedValueOnce(new Error('wsl.exe timed out'));
    probeWsl.mockResolvedValueOnce(wslListOutput('Debian'));

    await expect(resolveCodexExecutionTargetAsync(options)).resolves.toMatchObject({ method: 'wsl', distroName: undefined });
    await expect(resolveCodexExecutionTargetAsync(options)).resolves.toMatchObject({ distroName: 'Debian' });
    expect(probeWsl).toHaveBeenCalledTimes(2);
  });

  it('skips the system lookup when the vault or settings name the distro', async () => {
    const inferred = resolveCodexExecutionTargetAsync({ ...options, hostVaultPath: '//wsl$/Ubuntu/home/vault' });
    const configured = resolveCodexExecutionTargetAsync({
      ...options,
      settings: { providerConfigs: { codex: { installationMethod: 'wsl', wslDistroOverride: 'Fedora' } } },
    });
    await expect(inferred).resolves.toMatchObject({ distroName: 'Ubuntu' });
    await expect(configured).resolves.toMatchObject({ distroName: 'Fedora' });
    expect(probeWsl).not.toHaveBeenCalled();
  });
});

describe('parseDefaultWslDistroListOutput', () => {
  const distroListOutput = `
  NAME              STATE           VERSION
* Ubuntu-24.04      Running         2
  Debian            Stopped         2
`;

  it('extracts the starred default distro from wsl --list --verbose output', () => {
    expect(parseDefaultWslDistroListOutput(distroListOutput)).toBe('Ubuntu-24.04');
  });

  it('decodes the native UTF-16LE output emitted by wsl.exe list commands', () => {
    expect(parseDefaultWslDistroListOutput(
      Buffer.from(distroListOutput, 'utf16le'),
    )).toBe('Ubuntu-24.04');
  });

  it('continues to accept UTF-8 output when WSL_UTF8 is enabled', () => {
    expect(parseDefaultWslDistroListOutput(
      Buffer.from(distroListOutput, 'utf8'),
    )).toBe('Ubuntu-24.04');
  });

  it('returns undefined when no default distro marker is present', () => {
    expect(parseDefaultWslDistroListOutput(`
NAME              STATE           VERSION
Ubuntu-24.04      Running         2
Debian            Stopped         2
`)).toBeUndefined();
  });
});
