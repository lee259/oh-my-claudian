import * as path from 'node:path';

import { buildOmpEnvironment, buildOmpLaunchSpec } from '@/providers/omp/runtime/OmpLaunchSpec';
import { DEFAULT_OMP_PROVIDER_SETTINGS } from '@/providers/omp/settings';

describe('buildOmpLaunchSpec', () => {
  it('does not inherit Pi configuration directories or profiles', () => {
    expect(buildOmpEnvironment(
      {
        PATH: '/usr/bin',
        PI_CODING_AGENT_DIR: '/Users/lee/.pi/agent',
        PI_PROFILE: 'pi-work',
      },
      {
        OMP_PROFILE: 'omp-work',
        PI_CONFIG_DIR: '/Users/lee/.pi',
      },
    )).toEqual({ PATH: '/usr/bin', OMP_PROFILE: 'omp-work' });
  });

  it('starts ACP with safe approval and leaves title generation to Claudian', () => {
    const spec = buildOmpLaunchSpec({
      command: '/usr/local/bin/omp',
      cwd: '/vault/project',
      env: { OMP_PROFILE: 'test', PATH: '/usr/local/bin' },
      settings: DEFAULT_OMP_PROVIDER_SETTINGS,
    });

    expect(spec).toEqual({
      args: ['acp', '--approval-mode', 'always-ask', '--no-title'],
      command: '/usr/local/bin/omp',
      cwd: '/vault/project',
      env: { OMP_PROFILE: 'test', PATH: '/usr/local/bin' },
    });
  });

  it('appends configured literal arguments to the ACP launch', () => {
    expect(buildOmpLaunchSpec({
      additionalArguments: ['--extension', '/path with spaces/ext.ts'],
      command: 'omp',
      cwd: '/vault/project',
      settings: DEFAULT_OMP_PROVIDER_SETTINGS,
    }).args).toEqual(['acp', '--approval-mode', 'always-ask', '--extension', '/path with spaces/ext.ts', '--no-title']);
  });

  it('stores isolated metadata sessions outside the user session directory', () => {
    expect(buildOmpLaunchSpec({
      command: 'omp',
      cwd: '/vault/project',
      sessionDirectory: '/tmp/claudian-omp-metadata',
      settings: DEFAULT_OMP_PROVIDER_SETTINGS,
    }).args).toEqual([
      'acp', '--approval-mode', 'always-ask', '--session-dir', '/tmp/claudian-omp-metadata', '--no-title',
    ]);
  });

  it('disables native titles for auxiliary sessions with a role selector', () => {
    const { args } = buildOmpLaunchSpec({
      command: 'omp',
      cwd: '/vault',
      modelSelector: '@fast',
      sessionDirectory: '/tmp/claudian-omp-session',
      settings: DEFAULT_OMP_PROVIDER_SETTINGS,
    });
    expect(args).toContain('--no-title');
  });

  it('gives the isolated session directory precedence over additional arguments', () => {
    const args = buildOmpLaunchSpec({ command: 'omp', cwd: '/vault', settings: DEFAULT_OMP_PROVIDER_SETTINGS,
      additionalArguments: ['--session-dir', '/other'], sessionDirectory: '/isolated' }).args;
    expect(args.lastIndexOf('--session-dir')).toBeGreaterThan(args.indexOf('/other'));
    expect(args[args.lastIndexOf('--session-dir') + 1]).toBe('/isolated');
  });

  it('places managed arguments before an argument terminator', () => {
    const args = buildOmpLaunchSpec({ command: 'omp', cwd: '/vault', settings: DEFAULT_OMP_PROVIDER_SETTINGS,
      additionalArguments: ['--', 'file.txt'], sessionDirectory: '/isolated' }).args;
    expect(args).toEqual([
      'acp', '--approval-mode', 'always-ask', '--session-dir', '/isolated', '--no-title', '--', 'file.txt',
    ]);
  });

  it.each(['always-ask', 'write', 'yolo'] as const)(
    'passes the native %s approval mode to the ACP process',
    approvalMode => {
      expect(buildOmpLaunchSpec({
        approvalMode,
        command: 'omp',
        cwd: '/vault/project',
        settings: DEFAULT_OMP_PROVIDER_SETTINGS,
      }).args).toEqual(['acp', '--approval-mode', approvalMode, '--no-title']);
    },
  );

  it('makes Bun available for an absolute OMP executable path', () => {
    const runtimePath = ['/usr/bin', '/bin'].join(path.delimiter);
    const spec = buildOmpLaunchSpec({
      command: '/Users/lee/.bun/bin/omp',
      cwd: '/vault/project',
      env: { PATH: runtimePath },
      settings: DEFAULT_OMP_PROVIDER_SETTINGS,
    });

    expect(spec.env.PATH).toBe(['/Users/lee/.bun/bin', runtimePath].join(path.delimiter));
  });
});
