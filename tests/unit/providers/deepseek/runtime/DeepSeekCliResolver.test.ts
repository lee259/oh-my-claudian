import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { dirname, join } from 'node:path';

import { DeepSeekCliResolver } from '@/providers/deepseek/runtime/DeepSeekCliResolver';
import { projectDeepSeekCliInputs } from '@/providers/deepseek/settings';
import { findCliBinaryPath, resolveConfiguredCliPath } from '@/utils/cliBinaryLocator';

jest.mock('@/utils/env', () => ({ ...jest.requireActual('@/utils/env'), getHostnameKey: () => 'device:test' }));
jest.mock('node:os', () => ({ ...jest.requireActual('node:os'), homedir: jest.fn() }));
jest.mock('@/utils/cliBinaryLocator', () => ({
  ...jest.requireActual('@/utils/cliBinaryLocator'), findCliBinaryPath: jest.fn(), resolveConfiguredCliPath: jest.fn(),
}));

describe('DeepSeek installation selection', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const windows = process.platform === 'win32';
  const localAppData = process.env.LOCALAPPDATA;
  let root: string;
  let app: string;
  let cli: string;
  let resolver: DeepSeekCliResolver;
  const settings = (path = '') => ({ providerConfigs: { deepseek: { cliPathsByHost: { 'device:test': path } } } });

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(os.tmpdir(), 'deepseek discovery ')));
    // Real filesystem discovery must use the host's desktop layout and path semantics together.
    app = windows ? join(root, 'AppData', 'Local', 'Programs', 'DeepSeek Harness') : join(root, 'Applications', 'DeepSeek Harness.app');
    cli = windows ? join(app, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd') : join(app, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '#!/bin/sh\n');
    if (windows) {
      writeFileSync(join(app, 'DeepSeek Harness.exe'), '');
      process.env.LOCALAPPDATA = join(root, 'AppData', 'Local');
    }
    jest.mocked(resolveConfiguredCliPath).mockImplementation(path => path?.startsWith(root)
      ? jest.requireActual('@/utils/cliBinaryLocator').resolveConfiguredCliPath(path) : null);
    jest.mocked(os.homedir).mockReturnValue(root);
    Object.defineProperty(process, 'platform', { ...platform, value: windows ? 'win32' : 'darwin' });
    jest.mocked(findCliBinaryPath).mockReturnValue(null);
    resolver = new DeepSeekCliResolver();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    if (localAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = localAppData;
    rmSync(root, { recursive: true, force: true });
  });

  it('discovers Desktop without a registered dsh command and notices removal and reinstall', () => {
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBe(cli);
    rmSync(app, { recursive: true });
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBeNull();
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '#!/bin/sh\n');
    if (windows) writeFileSync(join(app, 'DeepSeek Harness.exe'), '');
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBe(cli);
  });

  it('keeps npm first in Auto but an explicit app wins, including a renamed Unicode app and symlinks', () => {
    const npm = join(root, 'dsh');
    writeFileSync(npm, '#!/usr/bin/env node\n');
    jest.mocked(findCliBinaryPath).mockReturnValue(npm);
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBe(npm);
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings(app)))).toBe(cli);
    const alias = join(root, windows ? '深度 求索' : '深度 求索.app');
    symlinkSync(app, alias, windows ? 'junction' : 'dir');
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings(alias)))).toBe(cli);
    const command = join(root, 'registered-dsh');
    symlinkSync(cli, command);
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings(command)))).toBe(cli);
  });

  it('discovers the per-user Windows Desktop under LOCALAPPDATA, else the profile\'s AppData\\Local, and maps an explicit install directory', () => {
    rmSync(app, { recursive: true });
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const localAppData = process.env.LOCALAPPDATA;
    const install = (local: string): string => {
      const directory = join(local, 'Programs', 'DeepSeek Harness');
      const command = join(directory, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
      mkdirSync(dirname(command), { recursive: true });
      writeFileSync(command, '@echo off\r\n');
      writeFileSync(join(directory, 'DeepSeek Harness.exe'), '');
      return command;
    };
    try {
      process.env.LOCALAPPDATA = join(root, 'Roaming Local');
      expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBeNull();
      const roaming = install(process.env.LOCALAPPDATA);
      expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBe(roaming);
      delete process.env.LOCALAPPDATA;
      const local = install(join(root, 'AppData', 'Local'));
      expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings()))).toBe(local);
      expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings(dirname(dirname(dirname(dirname(dirname(roaming))))))))).toBe(roaming);
    } finally {
      if (localAppData === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = localAppData;
    }
  });

  it('does not silently change installations when the explicit path disappears', () => {
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings(app)))).toBe(cli);
    rmSync(app, { recursive: true });
    jest.mocked(findCliBinaryPath).mockReturnValue('/another/dsh');
    expect(resolver.resolveFromInputs(projectDeepSeekCliInputs(settings(app)))).toBeNull();
  });
});
