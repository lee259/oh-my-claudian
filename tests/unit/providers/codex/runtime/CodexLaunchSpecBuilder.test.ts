import type * as ChildProcess from 'child_process';

import { buildCodexLaunchSpec } from '@/providers/codex/runtime/CodexLaunchSpecBuilder';

const childProcess = jest.requireActual<typeof ChildProcess>('child_process');

describe('buildCodexLaunchSpec', () => {
  it('runs lifecycle arguments against the selected WSL binary without app-server flags', () => {
    const spec = buildCodexLaunchSpec({
      settings: { providerAdditionalArguments: { codex: '--config\nignored=true' } },
      resolvedCliCommand: '/custom/codex', hostVaultPath: 'C:\\vault', env: {},
      executionTarget: { method: 'wsl', platformFamily: 'unix', platformOs: 'linux', distroName: 'Ubuntu' },
      cliArguments: ['update'],
    });
    expect(spec.command).toBe('wsl.exe');
    expect(spec.args).toEqual(['--distribution', 'Ubuntu', '--cd', '/mnt/c/vault', '/custom/codex', 'update']);
  });
  let execFileSyncSpy: jest.SpyInstance;

  beforeEach(() => {
    execFileSyncSpy = jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw Object.assign(new Error('spawnSync wsl.exe ENOENT'), { code: 'ENOENT' });
    });
  });

  afterEach(() => {
    execFileSyncSpy.mockRestore();
  });

  it('appends configured literal arguments after app-server protocol flags', () => {
    const spec = buildCodexLaunchSpec({
      settings: { providerAdditionalArguments: { codex: ['--config', 'model_reasoning_effort="high"'].join('\n') } },
      resolvedCliCommand: 'codex',
      hostVaultPath: '/repo',
      env: {},
      hostPlatform: 'linux',
    });

    expect(spec.args).toEqual([
      'app-server', '--listen', 'stdio://', '--config', 'model_reasoning_effort="high"',
    ]);
  });

  it('builds a native Windows launch spec with a direct codex executable', () => {
    const spec = buildCodexLaunchSpec({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'native-windows',
          },
        },
      },
      resolvedCliCommand: 'C:\\Users\\user\\AppData\\Roaming\\npm\\codex.exe',
      hostVaultPath: 'C:\\repo',
      env: { OPENAI_API_KEY: 'sk-test' },
      hostPlatform: 'win32',
    });

    expect(spec.command).toBe('C:\\Users\\user\\AppData\\Roaming\\npm\\codex.exe');
    expect(spec.args).toEqual(['app-server', '--listen', 'stdio://']);
    expect(spec.spawnCwd).toBe('C:\\repo');
    expect(spec.targetCwd).toBe('C:\\repo');
    expect(spec.target).toMatchObject({
      method: 'native-windows',
      platformFamily: 'windows',
      platformOs: 'windows',
    });
  });

  it('builds a WSL launch spec with translated cwd and distro targeting', () => {
    const spec = buildCodexLaunchSpec({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
            wslDistroOverride: 'Ubuntu',
          },
        },
      },
      resolvedCliCommand: 'codex',
      hostVaultPath: 'C:\\repo',
      env: { OPENAI_API_KEY: 'sk-test' },
      hostPlatform: 'win32',
    });

    expect(spec.command).toBe('wsl.exe');
    expect(spec.args).toEqual([
      '--distribution',
      'Ubuntu',
      '--cd',
      '/mnt/c/repo',
      'codex',
      'app-server',
      '--listen',
      'stdio://',
    ]);
    expect(spec.spawnCwd).toBe('C:\\repo');
    expect(spec.targetCwd).toBe('/mnt/c/repo');
    expect(spec.target).toMatchObject({
      method: 'wsl',
      distroName: 'Ubuntu',
      platformOs: 'linux',
    });
  });

  it('uses the default WSL distro when no override is configured', () => {
    const spec = buildCodexLaunchSpec({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
          },
        },
      },
      resolvedCliCommand: 'codex',
      hostVaultPath: 'C:\\repo',
      env: { OPENAI_API_KEY: 'sk-test' },
      hostPlatform: 'win32',
      resolveDefaultWslDistro: () => 'Ubuntu',
    });

    expect(spec.args).toEqual([
      '--distribution',
      'Ubuntu',
      '--cd',
      '/mnt/c/repo',
      'codex',
      'app-server',
      '--listen',
      'stdio://',
    ]);
    expect(spec.target.distroName).toBe('Ubuntu');
    expect(spec.pathMapper.toHostPath('/home/user/.codex/sessions')).toBe(
      '\\\\wsl$\\Ubuntu\\home\\user\\.codex\\sessions',
    );
  });

  it('uses the native WSL default when the injected resolver returns no distro', () => {
    execFileSyncSpy.mockReturnValue(Buffer.from(
      '  NAME              STATE           VERSION\r\n'
      + '* Ubuntu-24.04      Running         2\r\n'
      + '  Debian            Stopped         2\r\n',
      'utf16le',
    ));

    const spec = buildCodexLaunchSpec({
      settings: { providerConfigs: { codex: { installationMethod: 'wsl' } } },
      resolvedCliCommand: 'codex',
      hostVaultPath: 'C:\\repo',
      env: {},
      hostPlatform: 'win32',
      resolveDefaultWslDistro: () => undefined,
    });

    expect(spec.target.distroName).toBe('Ubuntu-24.04');
  });

  it('infers the distro from wsl.localhost and maps the workspace and attachments', () => {
    const spec = buildCodexLaunchSpec({
      settings: { providerConfigs: { codex: { installationMethod: 'wsl' } } },
      resolvedCliCommand: 'codex',
      hostVaultPath: '\\\\wsl.localhost\\Ubuntu\\home\\user\\my vault',
      env: {},
      hostPlatform: 'win32',
      resolveDefaultWslDistro: () => 'Debian',
    });
    expect(spec.target.distroName).toBe('Ubuntu');
    expect(spec.targetCwd).toBe('/home/user/my vault');
    expect(spec.pathMapper.toTargetPath('\\\\WSL.LOCALHOST\\Ubuntu\\home\\image.png')).toBe('/home/image.png');
    expect(spec.pathMapper.toTargetPath('\\\\wsl.localhost\\Debian\\home\\image.png')).toBeNull();
    expect(spec.pathMapper.toTargetPath('\\\\wslXlocalhost\\Ubuntu\\home\\image.png')).toBeNull();
  });

  it('fails fast when the workspace path cannot be represented inside WSL', () => {
    expect(() => buildCodexLaunchSpec({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
            wslDistroOverride: 'Ubuntu',
          },
        },
      },
      resolvedCliCommand: 'codex',
      hostVaultPath: '\\\\server\\share\\repo',
      env: {},
      hostPlatform: 'win32',
    })).toThrow('WSL mode only supports Windows drive paths and \\\\wsl$ or \\\\wsl.localhost workspace paths');
  });

  it('fails fast when the selected distro does not match a \\\\wsl$ workspace path', () => {
    expect(() => buildCodexLaunchSpec({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
            wslDistroOverride: 'Debian',
          },
        },
      },
      resolvedCliCommand: 'codex',
      hostVaultPath: '\\\\wsl$\\Ubuntu\\home\\user\\repo',
      env: {},
      hostPlatform: 'win32',
    })).toThrow('WSL distro override "Debian" does not match workspace distro "Ubuntu"');
  });

  it('fails fast when WSL mode cannot determine a distro for transcript mapping', () => {
    expect(() => buildCodexLaunchSpec({
      settings: {
        providerConfigs: {
          codex: {
            installationMethod: 'wsl',
          },
        },
      },
      resolvedCliCommand: 'codex',
      hostVaultPath: 'C:\\repo',
      env: {},
      hostPlatform: 'win32',
      resolveDefaultWslDistro: () => undefined,
    })).toThrow(
      'Unable to determine the WSL distro. Set WSL distro override or configure a default WSL distro.',
    );
  });
});
