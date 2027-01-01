import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

import { CachedProviderCliResolver } from '@/core/providers/cli/CachedProviderCliResolver';
import { joinEnvironmentTexts } from '@/core/providers/providerEnvironment';
import { CursorCliResolver } from '@/providers/cursor/runtime/CursorCliResolver';
import { GrokCliResolver } from '@/providers/grok/runtime/GrokCliResolver';

// Restrict discovery to the fixture and avoid installed CLIs on the host.
jest.mock('@/utils/env', () => ({
  ...jest.requireActual('@/utils/env'),
  getEnhancedPath: (configured?: string) => configured ?? '',
}));

describe('configured CLI discovery', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  // A drive letter would be split by the simulated Unix PATH parser on Windows.
  const dir = mkdtempSync('cli-test-');
  const resolver = new CachedProviderCliResolver({
    binaryName: 'fixture-cli', hostnameKey: 'host', providerId: 'claude',
  });
  beforeAll(() => {
    for (const file of ['fixture-cli.exe', 'agent.cmd', 'agent-host.exe', 'legacy', 'host']) {
      writeFileSync(join(dir, file), '');
    }
  });
  beforeEach(() => Object.defineProperty(process, 'platform', { value: 'win32' }));
  afterEach(() => Object.defineProperty(process, 'platform', platform));
  afterAll(() => rmSync(dir, { recursive: true }));

  it('honors ordered shared and provider overrides even on cache hits', () => {
    const valid = 'Path=' + dir;
    const missing = 'PATH=' + join(dir, 'missing');
    const resolve = (...lines: string[]) => resolver.resolve({ environmentText: joinEnvironmentTexts(...lines) });
    expect(resolve(valid, missing)).toBeNull();
    expect(resolve(missing, valid)).toBe(join(dir, 'fixture-cli.exe'));
    expect(resolve(valid, missing, valid)).toBe(join(dir, 'fixture-cli.exe'));
    expect(resolve(valid, missing, valid, missing)).toBeNull();
  });

  it('uses host then legacy before discovery', () => {
    const inputs = { environmentText: 'path=' + dir, legacyCliPath: join(dir, 'legacy') };
    expect(resolver.resolve({ ...inputs, cliPathsByHost: { host: join(dir, 'host') } })).toBe(join(dir, 'host'));
    expect(resolver.resolve(inputs)).toBe(inputs.legacyCliPath);
  });

  it.each([
    [new CursorCliResolver(), 'agent.cmd'],
    [new GrokCliResolver(), 'agent-host.exe'],
  ] as const)('finds fallback binaries for mixed case paths (%s)', (provider, file) => {
    expect(provider.resolveFromInputs({ environmentText: 'pAtH=' + dir })).toBe(join(dir, file));
  });

  it('keeps Unix keys distinct', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    writeFileSync(join(dir, 'fixture-cli'), '', { mode: 0o755 });
    expect(resolver.resolve({ environmentText: 'Path=' + dir })).toBeNull();
    expect(resolver.resolve({ environmentText: 'PATH=' + dir })).toBe(join(dir, 'fixture-cli'));
  });
});
