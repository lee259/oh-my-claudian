import * as fs from 'fs';
import * as path from 'path';

import { findClaudeCLIPath } from '@/providers/claude/cli/findClaudeCLIPath';

jest.mock('fs', () => ({ existsSync: jest.fn(), statSync: jest.fn(), accessSync: jest.fn(), constants: { X_OK: 1 } }));

describe('Claude npm prefix discovery', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    jest.replaceProperty(process, 'env', { PATH: '' });
    jest.mocked(fs.statSync).mockImplementation(file => ({ isFile: () => fs.existsSync(file) }) as fs.Stats);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    jest.restoreAllMocks();
  });

  it.each([
    ['NPM_CONFIG_PREFIX', 'bin/claude'],
    ['Npm_Config_Prefix', 'lib/node_modules/@anthropic-ai/claude-code/cli-wrapper.cjs'],
  ])('finds a custom installation through %s', (key, suffix) => {
    process.env[key] = '/custom npm';
    const expected = path.join('/custom npm', suffix);
    jest.mocked(fs.existsSync).mockImplementation(file => file === expected);
    expect(findClaudeCLIPath()).toBe(expected);
  });

  it('preserves the priority of the lowercase npm key and explicit PATH', () => {
    process.env.NPM_CONFIG_PREFIX = '/other';
    process.env.npm_config_prefix = '/preferred';
    const candidates = ['/other', '/preferred', '/explicit'].map(root => path.join(root, 'bin', 'claude'));
    jest.mocked(fs.existsSync).mockImplementation(file => candidates.includes(String(file)));
    expect(findClaudeCLIPath()).toBe(candidates[1]);
    expect(findClaudeCLIPath('/explicit/bin')).toBe(candidates[2]);
  });
});
