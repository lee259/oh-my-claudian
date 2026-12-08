import { createMockVaultFileAdapter as createMockAdapter } from '@test/helpers/MockVaultFileAdapter';

import type { SlashCommand } from '@/core/types';
import { ClaudeCommandCatalog } from '@/providers/claude/commands/ClaudeCommandCatalog';
import { SkillStorage } from '@/providers/claude/storage/SkillStorage';
import { SlashCommandStorage } from '@/providers/claude/storage/SlashCommandStorage';

describe('ClaudeCommandCatalog', () => {
  describe('listDropdownEntries', () => {
    it('returns SDK runtime commands as ProviderCommandEntry', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      const sdkCommands: SlashCommand[] = [
        { id: 'sdk:commit', name: 'commit', description: 'Create git commit', content: '', source: 'sdk' },
        { id: 'sdk:review', name: 'review', description: 'Review code', content: '', source: 'sdk' },
      ];
      catalog.setCommandSnapshot(sdkCommands);

      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });

      expect(entries).toHaveLength(2);

      const commitEntry = entries.find(e => e.name === 'commit');
      expect(commitEntry).toBeDefined();
      expect(commitEntry!.providerId).toBe('claude');
      expect(commitEntry!.scope).toBe('runtime');
      expect(commitEntry!.source).toBe('sdk');
      expect(commitEntry!.isEditable).toBe(false);
      expect(commitEntry!.isDeletable).toBe(false);
      expect(commitEntry!.displayPrefix).toBe('/');
      expect(commitEntry!.insertPrefix).toBe('/');
    });

    it('keeps custom names and the supported context command while hiding native-only builtins', async () => {
      const adapter = createMockAdapter({});
      const catalog = new ClaudeCommandCatalog(new SlashCommandStorage(adapter), new SkillStorage(adapter));
      catalog.setCommandSnapshot([
        { id: 'sdk:context', name: 'context', content: '', source: 'builtin', kind: 'command' },
        { id: 'sdk:compact', name: 'compact', content: '', source: 'builtin', kind: 'command' },
        { id: 'sdk:init', name: 'init', content: '', source: 'sdk', kind: 'skill' },
        { id: 'sdk:debug', name: 'debug', content: '', source: 'builtin', kind: 'command' },
        { id: 'custom:debug', name: 'debug', content: '', source: 'sdk', kind: 'skill' },
      ]);
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });
      expect(entries.map(entry => entry.name)).toEqual(['context', 'compact', 'init']);
      expect(entries[0]).toMatchObject({ scope: 'runtime', isEditable: false, isDeletable: false });
    });

    it('preserves custom vault entries on old snapshots without native provenance', async () => {
      const adapter = createMockAdapter({});
      const catalog = new ClaudeCommandCatalog(new SlashCommandStorage(adapter), new SkillStorage(adapter));
      catalog.setCommandSnapshot([
        { id: 'custom:init', name: 'init', content: '', source: 'user', kind: 'skill' },
        { id: 'sdk:debug', name: 'debug', content: '', source: 'sdk' },
      ]);
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });
      expect(entries.map(entry => entry.id)).toEqual(['custom:init']);
    });

    it('returns empty when no runtime commands and no probe', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });

      expect(entries).toHaveLength(0);
    });

    it('keeps the SDK context command available while filtering unsupported commands', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      catalog.setCommandSnapshot([
        { id: 'sdk:commit', name: 'commit', description: 'Commit', content: '', source: 'sdk' },
        { id: 'sdk:init', name: 'init', description: 'Init', content: '', source: 'sdk' },
        { id: 'sdk:debug', name: 'debug', description: 'Debug', content: '', source: 'sdk' },
        { id: 'sdk:cost', name: 'cost', description: 'Cost', content: '', source: 'sdk' },
        { id: 'sdk:context', name: 'context', description: 'Show context usage', content: '', source: 'sdk' },
        { id: 'sdk:review', name: 'review', description: 'Review', content: '', source: 'sdk' },
      ]);

      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });

      const names = entries.map(e => e.name);
      expect(names).toEqual(['commit', 'context', 'review']);
      expect(names).toContain('context');
      expect(names).not.toContain('init');
      expect(names).not.toContain('debug');
      expect(names).not.toContain('cost');
    });

    it('distinguishes an explicit SDK skill from an unclassified entry', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      catalog.setCommandSnapshot([
        { id: 'sdk:remote-workflow', name: 'remote-workflow', description: 'Run workflow', content: '', source: 'sdk' },
        { id: 'sdk:agent-reach', name: 'agent-reach', description: 'Search the web', content: '', source: 'sdk', kind: 'skill' },
      ]);

      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });

      expect(entries.map(entry => [entry.kind, entry.showKind])).toEqual([
        ['command', false], ['skill', true],
      ]);
    });

    it('identifies a reported vault skill by its name and description without adding unreported skills', async () => {
      const adapter = createMockAdapter({
        '.claude/skills/deploy/SKILL.md': '---\ndescription: Deploy test build\n---\nDeploy',
        '.claude/skills/review/SKILL.md': '---\ndescription: Inspect a patch\n---\nReview',
        '.claude/skills/unreported/SKILL.md': '---\ndescription: Not reported\n---\nUnreported',
      });
      const catalog = new ClaudeCommandCatalog(new SlashCommandStorage(adapter), new SkillStorage(adapter));
      catalog.setCommandSnapshot([
        { id: 'sdk:deploy', name: 'deploy', description: 'Deploy test build (project)', content: '', source: 'sdk' },
        { id: 'sdk:review', name: 'review', description: 'Review current changes', content: '', source: 'sdk' },
      ]);

      await expect(catalog.listDropdownEntries({ includeBuiltIns: false })).resolves.toEqual([
        expect.objectContaining({ name: 'deploy', kind: 'skill', showKind: true, isEditable: false }),
        expect.objectContaining({ name: 'review', kind: 'command', showKind: false }),
      ]);
    });

    it('probes SDK on cold start when cache is empty', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn().mockResolvedValue([
        { id: 'sdk:commit', name: 'commit', description: 'Create git commit', content: '', source: 'sdk' },
      ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });

      expect(probe).toHaveBeenCalledTimes(1);
      expect(entries).toHaveLength(1);
      expect(entries[0].name).toBe('commit');
      expect(entries[0].scope).toBe('runtime');
    });

    it('surfaces probe failures and retries instead of caching an empty result', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn()
        .mockRejectedValueOnce(new Error('Claude initialization failed'))
        .mockResolvedValueOnce([
          {
            id: 'sdk:commit',
            name: 'commit',
            description: 'Create git commit',
            content: '',
            source: 'sdk',
          },
        ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      await expect(catalog.listDropdownEntries({ includeBuiltIns: false }))
        .rejects.toThrow('Claude initialization failed');
      await expect(catalog.listDropdownEntries({ includeBuiltIns: false }))
        .resolves.toEqual([expect.objectContaining({ name: 'commit' })]);
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it('does not synthesize vault entries when provider-native discovery is empty', async () => {
      const adapter = createMockAdapter({
        '.claude/commands/review.md': `---
description: Review code
---
Review this code`,
        '.claude/skills/deploy/SKILL.md': `---
description: Deploy app
---
Deploy the app`,
      });
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn().mockResolvedValue([]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      const entries = await catalog.listDropdownEntries({ includeBuiltIns: false });

      expect(probe).toHaveBeenCalledTimes(1);
      expect(entries).toEqual([]);
    });

    it('does not probe when runtime commands are cached', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn().mockResolvedValue([]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      catalog.setCommandSnapshot([
        { id: 'sdk:commit', name: 'commit', description: 'Commit', content: '', source: 'sdk' },
      ]);

      await catalog.listDropdownEntries({ includeBuiltIns: false });

      expect(probe).not.toHaveBeenCalled();
    });

    it('probes independently when cached runtime fallback is disabled', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn().mockResolvedValue([
        { id: 'sdk:cold', name: 'cold', description: 'Cold tab command', content: '', source: 'sdk' },
      ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);
      catalog.setCommandSnapshot([
        { id: 'sdk:active', name: 'active', description: 'Active tab command', content: '', source: 'sdk' },
      ]);

      const entries = await catalog.listDropdownEntries({
        includeBuiltIns: false,
        allowCachedCommandSnapshot: false,
      });

      expect(probe).toHaveBeenCalledTimes(1);
      expect(entries.map(entry => entry.name)).toEqual(['cold']);
    });

    it('deduplicates concurrent probe calls', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn().mockResolvedValue([
        { id: 'sdk:commit', name: 'commit', description: 'Commit', content: '', source: 'sdk' },
      ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      const [a, b] = await Promise.all([
        catalog.listDropdownEntries({ includeBuiltIns: false }),
        catalog.listDropdownEntries({ includeBuiltIns: false }),
      ]);

      expect(probe).toHaveBeenCalledTimes(1);
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(1);
    });

    it('shares a probe across cancellable callers and keeps it alive for remaining callers', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      let finish!: (commands: SlashCommand[]) => void;
      const probeResult = new Promise<SlashCommand[]>(resolve => { finish = resolve; });
      const probe = jest.fn((_signal?: AbortSignal) => probeResult);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);
      const first = new AbortController();
      const second = new AbortController();

      const abandoned = catalog.listDropdownEntries({ includeBuiltIns: false, signal: first.signal });
      const remaining = catalog.listDropdownEntries({ includeBuiltIns: false, signal: second.signal });
      const observed = abandoned.catch((reason: unknown) => reason);
      first.abort();

      const stillRunning = probe.mock.calls[0]?.[0]?.aborted;
      finish([{ id: 'sdk:commit', name: 'commit', content: '', source: 'sdk' }]);

      await expect(observed).resolves.toMatchObject({ name: 'AbortError' });
      await expect(remaining).resolves.toEqual([expect.objectContaining({ name: 'commit' })]);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(stillRunning).toBe(false);
    });

    it('aborts and awaits an owned probe while fencing its old-environment result', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      let releaseOldProbe!: (commands: SlashCommand[]) => void;
      let oldProbeSignal: AbortSignal | undefined;
      const probe = jest.fn()
        .mockImplementationOnce((signal?: AbortSignal) => {
          oldProbeSignal = signal;
          return new Promise<SlashCommand[]>((resolve) => {
            releaseOldProbe = resolve;
          });
        })
        .mockResolvedValueOnce([
          { id: 'sdk:fresh', name: 'fresh', description: 'Fresh', content: '', source: 'sdk' },
        ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      const oldRequest = catalog.listDropdownEntries({ includeBuiltIns: false });
      await Promise.resolve();

      let quiesced = false;
      const quiescence = catalog.quiesceForEnvironmentChange().then(() => {
        quiesced = true;
      });

      expect(oldProbeSignal?.aborted).toBe(true);
      await Promise.resolve();
      expect(quiesced).toBe(false);

      await expect(catalog.listDropdownEntries({
        includeBuiltIns: false,
        signal: new AbortController().signal,
      })).resolves.toEqual([]);
      expect(probe).toHaveBeenCalledTimes(1);

      releaseOldProbe([
        { id: 'sdk:old', name: 'old', description: 'Old', content: '', source: 'sdk' },
      ]);
      await expect(oldRequest).resolves.toEqual([]);
      await quiescence;

      await expect(
        catalog.listDropdownEntries({ includeBuiltIns: false }),
      ).resolves.toEqual([
        expect.objectContaining({ name: 'fresh' }),
      ]);
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it('clears cached probed commands when the provider environment changes', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn()
        .mockResolvedValueOnce([
          { id: 'sdk:old', name: 'old', description: 'Old', content: '', source: 'sdk' },
        ])
        .mockResolvedValueOnce([
          { id: 'sdk:fresh', name: 'fresh', description: 'Fresh', content: '', source: 'sdk' },
        ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      await expect(
        catalog.listDropdownEntries({ includeBuiltIns: false }),
      ).resolves.toEqual([
        expect.objectContaining({ name: 'old' }),
      ]);

      await catalog.quiesceForEnvironmentChange();

      await expect(
        catalog.listDropdownEntries({ includeBuiltIns: false }),
      ).resolves.toEqual([
        expect.objectContaining({ name: 'fresh' }),
      ]);
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it('clears a live command snapshot when the provider environment changes', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const probe = jest.fn().mockResolvedValue([
        { id: 'sdk:fresh', name: 'fresh', description: 'Fresh', content: '', source: 'sdk' },
      ]);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);
      catalog.setCommandSnapshot([
        { id: 'sdk:old', name: 'old', description: 'Old', content: '', source: 'sdk' },
      ]);

      await catalog.quiesceForEnvironmentChange();

      await expect(
        catalog.listDropdownEntries({ includeBuiltIns: false }),
      ).resolves.toEqual([
        expect.objectContaining({ name: 'fresh' }),
      ]);
      expect(probe).toHaveBeenCalledTimes(1);
    });

    it('cancels a request-scoped probe and starts fresh work on retry', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      let resolveFirst!: (commands: SlashCommand[]) => void;
      const firstProbe = new Promise<SlashCommand[]>((resolve) => {
        resolveFirst = resolve;
      });
      const freshCommands: SlashCommand[] = [{
        id: 'sdk:fresh',
        name: 'fresh',
        description: 'Fresh command',
        content: '',
        source: 'sdk',
      }];
      const probe = jest.fn()
        .mockReturnValueOnce(firstProbe)
        .mockResolvedValueOnce(freshCommands);
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);
      const firstController = new AbortController();
      const secondController = new AbortController();

      const abandoned = catalog.listDropdownEntries({
        includeBuiltIns: false,
        signal: firstController.signal,
      });
      firstController.abort();
      const retry = catalog.listDropdownEntries({
        includeBuiltIns: false,
        signal: secondController.signal,
      });
      resolveFirst([]);

      await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
      await expect(retry).resolves.toEqual([
        expect.objectContaining({ name: 'fresh' }),
      ]);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(probe.mock.calls[0][0]).not.toBe(firstController.signal);
      expect(probe.mock.calls[0][0]).toMatchObject({ aborted: true });
      expect(probe.mock.calls[1][0]).not.toBe(secondController.signal);
      expect(probe.mock.calls[1][0]).toMatchObject({ aborted: false });
    });

    it('does not overwrite runtime commands with stale probe results', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);

      let resolveProbe: (v: SlashCommand[]) => void;
      const probe = jest.fn().mockReturnValue(new Promise<SlashCommand[]>((r) => { resolveProbe = r; }));
      const catalog = new ClaudeCommandCatalog(commands, skills, probe);

      // Start probe (it will hang)
      const entriesPromise = catalog.listDropdownEntries({ includeBuiltIns: false });

      // Runtime provides fresh data while probe is in-flight
      catalog.setCommandSnapshot([
        { id: 'sdk:review', name: 'review', description: 'Review', content: '', source: 'sdk' },
      ]);

      // Probe returns stale data
      resolveProbe!([
        { id: 'sdk:commit', name: 'commit', description: 'Commit', content: '', source: 'sdk' },
      ]);

      const entries = await entriesPromise;

      // Runtime data wins — probe result is discarded
      expect(entries).toHaveLength(1);
      expect(entries[0].name).toBe('review');
    });
  });

  describe('listVaultEntries', () => {
    it('returns only vault-owned commands and skills', async () => {
      const adapter = createMockAdapter({
        '.claude/commands/review.md': `---
description: Review code
---
Review this code`,
        '.claude/skills/deploy/SKILL.md': `---
description: Deploy
---
Deploy the app`,
      });
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      // Set SDK commands to verify they're excluded from vault entries
      catalog.setCommandSnapshot([
        { id: 'sdk:commit', name: 'commit', description: 'Commit', content: '', source: 'sdk' },
      ]);

      const entries = await catalog.listVaultEntries();

      expect(entries).toHaveLength(2);
      expect(entries.every(e => e.scope === 'vault')).toBe(true);
      expect(entries.find(e => e.name === 'commit')).toBeUndefined();
    });
  });

  describe('saveVaultEntry', () => {
    it('saves a command entry via command storage', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      await catalog.saveVaultEntry({
        id: 'cmd-review',
        providerId: 'claude',
        kind: 'command',
        name: 'review',
        description: 'Review code',
        allowedTools: ['Read', 'Edit'],
        model: 'claude-sonnet-4-5',
        content: 'Review this code',
        scope: 'vault',
        source: 'user',
        isEditable: true,
        isDeletable: true,
        displayPrefix: '/',
        insertPrefix: '/',
      });

      expect(adapter.write).toHaveBeenCalledWith(
        '.claude/commands/review.md',
        expect.stringContaining('Review this code'),
      );
      expect(adapter.write).toHaveBeenCalledWith(
        '.claude/commands/review.md',
        expect.stringContaining('allowed-tools:'),
      );
      expect(adapter.write).toHaveBeenCalledWith(
        '.claude/commands/review.md',
        expect.stringContaining('model: claude-sonnet-4-5'),
      );
    });

    it('saves a skill entry via skill storage', async () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      await catalog.saveVaultEntry({
        id: 'skill-deploy',
        providerId: 'claude',
        kind: 'skill',
        name: 'deploy',
        description: 'Deploy app',
        content: 'Deploy the app',
        disableModelInvocation: true,
        userInvocable: false,
        context: 'fork',
        agent: 'deployer',
        hooks: { preToolUse: ['check'] },
        scope: 'vault',
        source: 'user',
        isEditable: true,
        isDeletable: true,
        displayPrefix: '/',
        insertPrefix: '/',
      });

      expect(adapter.ensureFolder).toHaveBeenCalledWith('.claude/skills/deploy');
      expect(adapter.write).toHaveBeenCalledWith(
        '.claude/skills/deploy/SKILL.md',
        expect.stringContaining('Deploy the app'),
      );
      expect(adapter.write).toHaveBeenCalledWith(
        '.claude/skills/deploy/SKILL.md',
        expect.stringContaining('disable-model-invocation: true'),
      );
      expect(adapter.write).toHaveBeenCalledWith(
        '.claude/skills/deploy/SKILL.md',
        expect.stringContaining('user-invocable: false'),
      );
    });
  });

  describe('deleteVaultEntry', () => {
    it('deletes a command entry', async () => {
      const adapter = createMockAdapter({
        '.claude/commands/review.md': `---
description: Review
---
Review`,
      });
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      await catalog.deleteVaultEntry({
        id: 'cmd-review',
        providerId: 'claude',
        kind: 'command',
        name: 'review',
        description: 'Review',
        content: 'Review',
        scope: 'vault',
        source: 'user',
        isEditable: true,
        isDeletable: true,
        displayPrefix: '/',
        insertPrefix: '/',
      });

      expect(adapter.delete).toHaveBeenCalled();
    });

    it('deletes a skill entry', async () => {
      const adapter = createMockAdapter({
        '.claude/skills/deploy/SKILL.md': `---
description: Deploy
---
Deploy`,
      });
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      await catalog.deleteVaultEntry({
        id: 'skill-deploy',
        providerId: 'claude',
        kind: 'skill',
        name: 'deploy',
        description: 'Deploy',
        content: 'Deploy',
        scope: 'vault',
        source: 'user',
        isEditable: true,
        isDeletable: true,
        displayPrefix: '/',
        insertPrefix: '/',
      });

      expect(adapter.delete).toHaveBeenCalledWith('.claude/skills/deploy/SKILL.md');
    });
  });

  describe('getDropdownConfig', () => {
    it('returns Claude-specific config', () => {
      const adapter = createMockAdapter({});
      const commands = new SlashCommandStorage(adapter);
      const skills = new SkillStorage(adapter);
      const catalog = new ClaudeCommandCatalog(commands, skills);

      const config = catalog.getDropdownConfig();

      expect(config.triggerChars).toEqual(['/']);
      expect(config.builtInPrefix).toBe('/');
      expect(config.skillPrefix).toBe('/');
      expect(config.commandPrefix).toBe('/');
      expect(config.discoveryTimeoutMs).toBe(30_000);
    });
  });
});
