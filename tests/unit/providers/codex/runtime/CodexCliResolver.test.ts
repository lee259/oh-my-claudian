import * as fs from 'fs';
import * as path from 'path';

import { runProcessProbe } from '@/core/process/ProcessProbe';
import { CodexCliResolver } from '@/providers/codex/runtime/CodexCliResolver';
import { projectCodexCliInputs } from '@/providers/codex/settings';
import { getHostnameKey } from '@/utils/env';

jest.mock('fs');
jest.mock('@/core/process/ProcessProbe');
jest.mock('@/utils/env', () => {
  const actual = jest.requireActual('@/utils/env');
  return {
    ...actual,
    getHostnameKey: jest.fn(() => 'current-host'),
  };
});

const mockedExists = fs.existsSync as jest.Mock;
const mockedStat = fs.statSync as jest.Mock;
const mockedDeviceKey = getHostnameKey as jest.Mock;

describe('CodexCliResolver', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedDeviceKey.mockReturnValue('current-host');
  });

  it('uses the current host path instead of another synced host path', () => {
    mockedExists.mockImplementation((filePath: string) => filePath === '/current/codex');
    mockedStat.mockReturnValue({ isFile: () => true });

    const resolver = new CodexCliResolver();
    const resolved = resolver.resolve(
      {
        'other-host': '/other/codex',
        'current-host': '/current/codex',
      },
      '/legacy/codex',
      '',
    );

    expect(resolved).toBe('/current/codex');
  });

  it('falls back to the legacy path when the current host has no custom path', () => {
    mockedExists.mockImplementation((filePath: string) => filePath === '/legacy/codex');
    mockedStat.mockReturnValue({ isFile: () => true });

    const resolver = new CodexCliResolver();
    const resolved = resolver.resolve(
      { 'other-host': '/other/codex' },
      '/legacy/codex',
      '',
    );

    expect(resolved).toBe('/legacy/codex');
  });

  it('auto-detects from the runtime PATH when no configured path is valid', () => {
    const binaryName = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const customDirectory = process.platform === 'win32' ? 'C:\\custom\\bin' : '/custom/bin';
    const customBinary = path.join(customDirectory, binaryName);
    mockedExists.mockImplementation((filePath: string) => filePath === customBinary);
    mockedStat.mockImplementation((filePath: string) => ({
      isFile: () => filePath === customBinary,
    }));

    const resolver = new CodexCliResolver();
    const resolved = resolver.resolve(
      { 'other-host': '/other/codex' },
      '',
      `PATH=${customDirectory}`,
    );

    expect(resolved).toBe(customBinary);
  });

  it('returns a Linux-side command in WSL mode without host filesystem validation', () => {
    mockedExists.mockReturnValue(false);

    const resolver = new CodexCliResolver();
    const resolved = resolver.resolve(
      {
        'current-host': 'codex',
      },
      '',
      '',
      { installationMethod: 'wsl', hostPlatform: 'win32' },
    );

    expect(resolved).toBe('codex');
  });

  it('falls back to the Linux command when a Windows-native CLI path is configured in WSL mode', () => {
    mockedExists.mockReturnValue(false);

    const resolver = new CodexCliResolver();
    const resolved = resolver.resolve(
      {
        'current-host': 'C:\\Users\\user\\AppData\\Roaming\\npm\\codex.exe',
      },
      '',
      '',
      { installationMethod: 'wsl', hostPlatform: 'win32' },
    );

    expect(resolved).toBe('codex');
  });

  it('uses the supplied execution target when resolving from settings', () => {
    mockedExists.mockReturnValue(false);

    const resolver = new CodexCliResolver();
    const resolved = resolver.resolveFromInputs(
      projectCodexCliInputs({
        providerConfigs: {
          codex: {
            installationMethodsByHost: {
              'current-host': 'native-windows',
            },
            cliPathsByHost: {
              'current-host': 'C:\\Users\\user\\AppData\\Roaming\\npm\\codex.exe',
            },
          },
        },
      }),
      {
        executionTarget: {
          method: 'wsl',
          platformFamily: 'unix',
          platformOs: 'linux',
          distroName: 'Ubuntu',
        },
      },
    );

    expect(resolved).toBe('codex');
  });
});

describe('native Windows desktop discovery', () => {
  const probe = jest.mocked(runProcessProbe);
  const registration = 'D:\\WindowsApps\\OpenAI.Codex_1';
  const desktop = path.join(registration, 'app', 'resources', 'codex.exe');
  const stale = path.join('C:\\Local', 'Programs', 'OpenAI', 'Codex', 'bin');
  const context = {
    executionTarget: { method: 'native-windows', platformFamily: 'windows', platformOs: 'windows' },
  } as const;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const files = new Set<string>();

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    jest.replaceProperty(process, 'env', { SystemRoot: 'C:\\Windows', LOCALAPPDATA: 'C:\\Local', PATH: '' });
    probe.mockReset();
    files.clear();
    for (const name of ['codex.exe', 'codex-code-mode-host.exe']) {
      files.add(path.join(stale, name));
      files.add(path.join(registration, 'app', 'resources', name));
    }
    mockedStat.mockImplementation((file: string) => ({ isFile: () => files.has(file) }));
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    jest.restoreAllMocks();
  });

  it('prefers the registered runnable app over a retained install and refreshes after an update', async () => {
    const resolver = new CodexCliResolver();
    probe.mockResolvedValueOnce(registration).mockResolvedValueOnce('codex-cli 0.120.0');
    expect(await resolver.resolveFromInputs(projectCodexCliInputs({}), context)).toBe(desktop);
    expect(probe.mock.calls[0][0].args?.join(' ')).toContain("Get-AppxPackage -Name 'OpenAI.Codex'");
    expect(probe.mock.calls[0][0].args?.join(' ')).toContain("PublisherId -eq '2p2nqsd0c76g0'");
    expect(probe.mock.calls[1][0]).toMatchObject({ command: desktop, args: ['--version'] });
    probe.mockResolvedValueOnce(null);
    expect(await resolver.resolveFromInputs(projectCodexCliInputs({}), context)).toBe(path.join(stale, 'codex.exe'));
  });

  it.each([null, 'unrelated 1.2.3'])('falls back when the package cannot identify itself (%s)', async version => {
    probe.mockResolvedValueOnce(registration).mockResolvedValueOnce(version);
    expect(await new CodexCliResolver().resolveFromInputs(projectCodexCliInputs({}), context)).toBe(path.join(stale, 'codex.exe'));
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('skips incomplete packages and does not inspect network locations', async () => {
    files.delete(path.join(registration, 'app', 'resources', 'codex-code-mode-host.exe'));
    probe.mockResolvedValueOnce(['\\\\server\\share', registration].join('\r\n'));
    mockedStat.mockClear();
    expect(await new CodexCliResolver().resolveFromInputs(projectCodexCliInputs({}), context)).toBe(path.join(stale, 'codex.exe'));
    expect(probe).toHaveBeenCalledTimes(1);
    expect(mockedStat).not.toHaveBeenCalledWith(expect.stringContaining('server'));
  });

  it('keeps configured paths, install overrides and inherited PATH ahead of automatic discovery', async () => {
    const resolver = new CodexCliResolver();
    const manual = 'C:\\Manual\\codex.exe';
    files.add(manual);
    const settings = { providerConfigs: { codex: { cliPathsByHost: { 'current-host': manual } } } };
    expect(await resolver.resolveFromInputs(projectCodexCliInputs(settings), context)).toBe(manual);
    process.env.CODEX_INSTALL_DIR = stale;
    expect(await resolver.resolveFromInputs(projectCodexCliInputs({}), context)).toBe(path.join(stale, 'codex.exe'));
    delete process.env.CODEX_INSTALL_DIR;
    process.env.PATH = 'C:\\Bin';
    const onPath = path.join(process.env.PATH, 'codex.exe');
    files.add(onPath);
    expect(await resolver.resolveFromInputs(projectCodexCliInputs({}), context)).toBe(onPath);
    expect(probe).not.toHaveBeenCalled();
  });
});
