import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import * as fileReplace from '@/utils/fileReplace';

import {
  buildOpencodeManagedConfig,
  prepareOpencodeLaunchArtifacts,
} from '../../../../src/providers/opencode/runtime/OpencodeLaunchArtifacts';

describe('buildOpencodeManagedConfig', () => {
  it('adds prompts only to OpenCode native primary modes', () => {
    expect(buildOpencodeManagedConfig({}, '/vault/.claudian/opencode/system.md', 'Yishen')).toEqual({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        build: {
          prompt: '{file:/vault/.claudian/opencode/system.md}',
        },
        plan: {
          prompt: '{file:/vault/.claudian/opencode/system.md}',
        },
      },
      username: 'Yishen',
    });
  });

  it('can create a dedicated aux agent and default it for the process', () => {
    expect(buildOpencodeManagedConfig(
      {},
      '/vault/.claudian/opencode/auxiliary/system.md',
      undefined,
      [{
        definition: {
          mode: 'primary',
          permission: {
            '*': 'deny',
            read: 'allow',
          },
        },
        id: 'claudian-aux-readonly',
      }],
      'claudian-aux-readonly',
    )).toEqual({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        'claudian-aux-readonly': {
          mode: 'primary',
          permission: {
            '*': 'deny',
            read: 'allow',
          },
          prompt: '{file:/vault/.claudian/opencode/auxiliary/system.md}',
        },
      },
      default_agent: 'claudian-aux-readonly',
    });
  });

  it('leaves managed agents without a Claudian prompt when system instructions are disabled', () => {
    expect(buildOpencodeManagedConfig({}, undefined)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        build: {},
        plan: {},
      },
    });
  });

  it('adds the session-scoped Obsidian MCP server without persisting its credential', () => {
    const config = buildOpencodeManagedConfig({
      mcp: { existing: { type: 'local', command: ['existing-mcp'] } },
    }, undefined, undefined, undefined, undefined, 'http://127.0.0.1:43127/mcp');

    expect(config.mcp).toEqual({
      existing: { type: 'local', command: ['existing-mcp'] },
      claudian_obsidian: {
        type: 'remote',
        url: 'http://127.0.0.1:43127/mcp',
        enabled: true,
        headers: { Authorization: 'Bearer {env:CLAUDIAN_OBSIDIAN_TOOL_TOKEN}' },
      },
    });
    expect(JSON.stringify(config)).not.toContain('CLAUDIAN_OBSIDIAN_TOOL_TOKEN_VALUE');
  });

  it('merges the user config instead of replacing it', () => {
    expect(buildOpencodeManagedConfig({
      agent: {
        build: {
          model: 'openai/gpt-5',
          permission: {
            bash: 'ask',
            edit: 'ask',
          },
        },
      },
      default_agent: 'build',
      providers: {
        openai: {
          api_key: 'test-key',
        },
      },
      username: 'Existing',
    }, '/vault/.claudian/opencode/system.md')).toEqual({
      $schema: 'https://opencode.ai/config.json',
      agent: {
        build: {
          model: 'openai/gpt-5',
          permission: {
            bash: 'ask',
            edit: 'ask',
          },
          prompt: '{file:/vault/.claudian/opencode/system.md}',
        },
        plan: {
          prompt: '{file:/vault/.claudian/opencode/system.md}',
        },
      },
      default_agent: 'build',
      providers: {
        openai: {
          api_key: 'test-key',
        },
      },
      username: 'Existing',
    });
  });
});

describe('prepareOpencodeLaunchArtifacts', () => {
  it('leaves an open config reader on its complete snapshot during a second launch', async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-shared-'));
    const prepare = (userName: string) => prepareOpencodeLaunchArtifacts({
      workspaceRoot, runtimeEnv: { HOME: workspaceRoot }, systemPrompt: { kind: 'none' }, userName,
    });
    try {
      const first = await prepare('First');
      const reader = await fs.open(first.configPath, 'r');
      try {
        const next = await prepare('Second');
        expect(await reader.readFile('utf8')).toBe(first.configContent);
        expect(await fs.readFile(next.configPath, 'utf8')).toBe(next.configContent);
      } finally {
        await reader.close();
      }
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('publishes the next snapshot separately when replacement stays busy', async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-reader-'));
    const params = { workspaceRoot, runtimeEnv: { HOME: workspaceRoot }, systemPrompt: { kind: 'none' as const } };
    const replace = jest.spyOn(fileReplace, 'replaceFile');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const first = await prepareOpencodeLaunchArtifacts({ ...params, userName: 'First' });
      replace.mockRejectedValueOnce(Object.assign(new Error('sharing violation'), { code: 'EPERM' }));
      const second = await prepareOpencodeLaunchArtifacts({ ...params, userName: 'Second' });
      expect(second.configPath).not.toBe(first.configPath);
      expect(await fs.readFile(second.configPath, 'utf8')).toBe(second.configContent);
      expect(await fs.readFile(first.configPath, 'utf8')).toBe(first.configContent);
      const third = await prepareOpencodeLaunchArtifacts({ ...params, userName: 'Third' });
      expect(third.configPath).toBe(first.configPath);
      const link = path.join(workspaceRoot, 'linked-copy');
      await fs.link(second.configPath, link);
      replace.mockRejectedValueOnce(Object.assign(new Error('sharing violation'), { code: 'EPERM' }));
      await expect(prepareOpencodeLaunchArtifacts({ ...params, userName: 'Fourth' }))
        .rejects.toThrow('Unsafe linked OpenCode fallback artifact');
      expect(await fs.readFile(link, 'utf8')).toBe(second.configContent);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      replace.mockRestore();
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('preserves linked launch files when updating their contents', async () => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-linked-'));
    const params = { workspaceRoot, runtimeEnv: { HOME: workspaceRoot }, systemPrompt: { kind: 'none' as const } };
    try {
      const first = await prepareOpencodeLaunchArtifacts(params);
      const link = path.join(workspaceRoot, 'linked.json');
      await fs.link(first.configPath, link);
      const next = await prepareOpencodeLaunchArtifacts({ ...params, userName: 'Changed' });
      expect(await fs.readFile(link, 'utf8')).toBe(next.configContent);
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each([true, false])('accepts a concurrent replacement only for identical content (same: %s)', async same => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-race-'));
    const replace = jest.spyOn(fileReplace, 'replaceFile').mockImplementationOnce(async (source, target) => {
      await fs.writeFile(target, same ? await fs.readFile(source) : 'different');
      throw new Error('replacement failed');
    });
    try {
      const launch = prepareOpencodeLaunchArtifacts({
        workspaceRoot, runtimeEnv: { HOME: workspaceRoot }, systemPrompt: { kind: 'none' },
      });
      const outcome = await launch.then(() => 'published', (error: Error) => error.message);
      expect(outcome).toBe(same ? 'published' : 'replacement failed');
      expect(replace).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(path.join(workspaceRoot, '.claudian', 'opencode'))).toEqual(['config.json']);
    } finally {
      replace.mockRestore();
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ['{}', undefined, true],
    ['{ // unsupported configuration }', undefined, false],
    ['{}', '{"permission":{"webfetch":"deny"}}', false],
    ['{"agent":{"claudian-execution-readonly":{"permission":{"webfetch":"deny"}}}}', undefined, false],
  ] as const)('checks policy sources before managed config replaces them (%s, %s)', async (raw, content, expected) => {
    const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'web-policy-'));
    try {
      const configPath = path.join(workspaceRoot, 'config.json');
      await fs.writeFile(configPath, raw);
      const launch = await prepareOpencodeLaunchArtifacts({
        workspaceRoot, systemPrompt: { kind: 'none' },
        runtimeEnv: { HOME: workspaceRoot, OPENCODE_CONFIG: configPath, OPENCODE_CONFIG_CONTENT: content },
      });
      expect(launch.webPolicyPreserved).toBe(expected);
    } finally {
      await fs.rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('layers the managed prompt config on top of OPENCODE_CONFIG', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-opencode-artifacts-'));
    const baseConfigPath = path.join(tmpRoot, 'opencode.base.json');
    await fs.writeFile(baseConfigPath, JSON.stringify({
      agent: {
        build: {
          model: 'openai/gpt-5',
        },
      },
      default_agent: 'build',
      providers: {
        anthropic: {
          api_key: 'anthropic-key',
        },
      },
    }), 'utf8');

    const result = await prepareOpencodeLaunchArtifacts({
      runtimeEnv: {
        HOME: tmpRoot,
        OPENCODE_CONFIG: baseConfigPath,
      } as NodeJS.ProcessEnv,
      systemPrompt: {
        kind: 'default',
        settings: {
          customPrompt: '',
          mediaFolder: '',
          userName: 'Yishen',
          vaultPath: tmpRoot,
        },
      },
      userName: 'Yishen',
      workspaceRoot: tmpRoot,
    });

    expect(result.configPath).toBe(path.join(tmpRoot, '.claudian', 'opencode', 'config.json'));
    expect(result.systemPromptPath).toBe(path.join(tmpRoot, '.claudian', 'opencode', 'system.md'));
    expect(JSON.parse(result.configContent)).toMatchObject({
      agent: { build: { prompt: `{file:${result.systemPromptPath}}` } },
    });
    const generatedConfig = JSON.parse(await fs.readFile(result.configPath, 'utf8'));
    expect(generatedConfig).toMatchObject({
      default_agent: 'build',
      providers: {
        anthropic: {
          api_key: 'anthropic-key',
        },
      },
      username: 'Yishen',
    });
    expect(generatedConfig.agent).toMatchObject({
      build: {
        model: 'openai/gpt-5',
        prompt: `{file:${result.systemPromptPath}}`,
      },
      plan: {
        prompt: `{file:${result.systemPromptPath}}`,
      },
    });
  });

  it('keeps the launch key stable when the resolved default database is later passed as OPENCODE_DB', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-opencode-artifacts-'));
    const baseParams = {
      systemPrompt: {
        kind: 'default' as const,
        settings: {
          customPrompt: '',
          mediaFolder: '',
          userName: '',
          vaultPath: tmpRoot,
        },
      },
      workspaceRoot: tmpRoot,
    };
    const first = await prepareOpencodeLaunchArtifacts({
      ...baseParams,
      runtimeEnv: {
        HOME: tmpRoot,
      } as NodeJS.ProcessEnv,
    });

    const second = await prepareOpencodeLaunchArtifacts({
      ...baseParams,
      runtimeEnv: {
        HOME: tmpRoot,
        OPENCODE_DB: first.databasePath ?? undefined,
      } as NodeJS.ProcessEnv,
    });

    expect(first.databasePath).toBe(second.databasePath);
    expect(first.launchKey).toBe(second.launchKey);
  });

  it('creates the resolved OpenCode database directory before launch', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claudian-opencode-artifacts-'));
    const xdgDataHome = path.join(tmpRoot, 'xdg-data');
    const databaseDir = path.join(xdgDataHome, 'opencode');

    const result = await prepareOpencodeLaunchArtifacts({
      runtimeEnv: {
        HOME: path.join(tmpRoot, 'home'),
        XDG_DATA_HOME: xdgDataHome,
      } as NodeJS.ProcessEnv,
      systemPrompt: {
        kind: 'default',
        settings: {
          customPrompt: '',
          mediaFolder: '',
          userName: '',
          vaultPath: tmpRoot,
        },
      },
      workspaceRoot: tmpRoot,
    });

    expect(result.databasePath).toBe(path.join(databaseDir, 'opencode.db'));
    await expect(fs.access(databaseDir)).resolves.toBeUndefined();
  });
});
