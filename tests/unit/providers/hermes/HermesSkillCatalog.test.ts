import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildHostCliEnvironment } from '@/core/providers/cli/HostCliLifecycleAdapter';
import { HermesSkillCatalog } from '@/providers/hermes/commands/HermesSkillCatalog';

jest.mock('@/core/providers/cli/HostCliLifecycleAdapter', () => ({ buildHostCliEnvironment: jest.fn() }));

describe('Hermes skill catalog', () => {
  it('uses distinct native paths for skills with colliding names', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-colliding-skills-'));
    try {
      for (const category of ['alpha', 'beta']) {
        const directory = path.join(home, 'skills', category, 'review');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: review\ndescription: Inspect\n---\nInstructions');
      }
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const catalog = new HermesSkillCatalog({} as never);
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
      expect(entries.map(entry => entry.insertPrefix)).toEqual(['$skill:native/alpha/', '$skill:native/beta/']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('discovers native skill names and categories containing dots', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-dotted-skills-'));
    try {
      for (const category of ['alpha.v1', 'beta.v1']) {
        const directory = path.join(home, 'skills', category, 'review.v2');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: review.v2\n---\nInstructions');
      }
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const entries = await new HermesSkillCatalog({} as never).listDropdownEntries({ includeBuiltIns: true });
      expect(entries.map(entry => entry.insertPrefix)).toEqual(['$skill:native/alpha.v1/', '$skill:native/beta.v1/']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('discovers native skills with non-ASCII names', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-unicode-skills-'));
    try {
      const directory = path.join(home, 'skills', '审查');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: 审查\ndescription: 检查文档\n---\n说明');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      expect((await new HermesSkillCatalog({} as never).listDropdownEntries({ includeBuiltIns: true })).map(entry => entry.name)).toEqual(['审查']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('does not offer a native path that remains ambiguous across configured roots', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-same-path-'));
    try {
      for (const root of ['skills', 'external']) {
        const directory = path.join(home, root, 'alpha', 'review');
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: review\n---\nInstructions');
      }
      await fs.writeFile(path.join(home, 'config.yaml'), 'skills:\n  external_dirs: [external]\n');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      expect(await new HermesSkillCatalog({} as never).listDropdownEntries({ includeBuiltIns: true })).toEqual([]);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('qualifies a skill when a legacy flat Markdown skill shares its name', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-legacy-collision-'));
    try {
      const root = path.join(home, 'skills');
      const directory = path.join(root, 'alpha', 'review');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: review\n---\nInstructions');
      await fs.writeFile(path.join(root, 'review.md'), 'Legacy skill');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      expect((await new HermesSkillCatalog({} as never).listDropdownEntries({ includeBuiltIns: true })).map(entry => entry.insertPrefix))
        .toEqual(['$skill:native/alpha/']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('honors session platform disabled skills and trims configured names', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-platform-skills-'));
    try {
      for (const name of ['global-off', 'platform-off', 'visible']) {
        const directory = path.join(home, 'skills', name);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\n---\nInstructions`);
      }
      await fs.writeFile(path.join(home, 'config.yaml'), 'skills:\n  disabled: [" global-off "]\n  platform_disabled:\n    acp: [" platform-off "]\n');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home, HERMES_SESSION_PLATFORM: 'acp' });
      const catalog = new HermesSkillCatalog({} as never);
      expect((await catalog.listDropdownEntries({ includeBuiltIns: true })).map(entry => entry.name)).toEqual(['visible']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('lists workspace-managed skills separately from native skills with the same name', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-vault-skills-'));
    try {
      const directory = path.join(home, 'skills', 'review');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: review\ndescription: Native\n---\nInstructions');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const catalog = new HermesSkillCatalog({} as never, undefined, async () => [{ name: 'review', description: 'Workspace' }]);
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
      expect(entries.filter(entry => entry.name === 'review')).toEqual(expect.arrayContaining([
        expect.objectContaining({ insertPrefix: '$skill:', scope: 'user' }),
        expect.objectContaining({ insertPrefix: '$skill:workspace/', displayPrefix: '$', scope: 'vault', description: expect.stringContaining('Workspace') }),
      ]));
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('keeps native skills available if the workspace skill root cannot be read', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-vault-error-'));
    try {
      const directory = path.join(home, 'skills', 'native');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: native\n---\nInstructions');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const catalog = new HermesSkillCatalog({} as never, undefined, async () => { throw new Error('Workspace unavailable'); });
      expect((await catalog.listDropdownEntries({ includeBuiltIns: true })).map(entry => entry.name)).toEqual(['native']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('discovers commands for a new session without waiting for a message', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-command-probe-'));
    try {
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const probe = jest.fn().mockResolvedValue([{ id: 'help', name: 'help', content: '', source: 'sdk' }]);
      const catalog = new HermesSkillCatalog({} as never, probe);
      await catalog.listDropdownEntries({ includeBuiltIns: true, allowCachedCommandSnapshot: false });
      await catalog.quiesce();
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
      expect(entries.map(entry => entry.name)).toEqual(['help']);
      expect(probe).toHaveBeenCalledTimes(1);
      catalog.setCommandSnapshot([]);
      expect((await catalog.listDropdownEntries({ includeBuiltIns: true, allowCachedCommandSnapshot: false })).map(entry => entry.name)).toEqual(['help']);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('discards command probes from before a provider transition', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-command-transition-'));
    try {
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      let finish!: (commands: any[]) => void;
      let probeSignal: AbortSignal | undefined;
      const catalog = new HermesSkillCatalog({} as never, signal => { probeSignal = signal; return new Promise(resolve => { finish = resolve; }); });
      await catalog.listDropdownEntries({ includeBuiltIns: true });
      await new Promise(resolve => setTimeout(resolve, 0));
      catalog.suspend();
      expect(probeSignal?.aborted).toBe(true);
      finish([{ id: 'help', name: 'help', content: '', source: 'sdk' }]);
      await catalog.quiesce();
      catalog.resume();
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('does not delay skill listing while command discovery is still starting', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-command-slow-'));
    try {
      const directory = path.join(home, 'skills', 'example');
      await fs.mkdir(directory, { recursive: true });
      await fs.writeFile(path.join(directory, 'SKILL.md'), '---\nname: example\n---\nInstructions');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      let finish!: (commands: any[]) => void;
      const catalog = new HermesSkillCatalog({} as never, () => new Promise(resolve => { finish = resolve; }));
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
      expect(entries.map(entry => entry.name)).toEqual(['example']);
      finish([]);
      await catalog.quiesce();
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('exposes only supported runtime commands and publishes changes to the menu', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-commands-'));
    try {
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const catalog = new HermesSkillCatalog({} as never);
      const listener = jest.fn();
      catalog.subscribe(listener);
      catalog.setCommandSnapshot(['help', 'context', 'reset', 'model', 'queue', 'compact'].map(name => ({ id: name, name, content: '', source: 'sdk' as const })));
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
      expect(entries.map(entry => entry.name)).toEqual(['help', 'context']);
      expect(entries[0]).toMatchObject({ kind: 'command', insertPrefix: '/', isEditable: false });
      expect(listener).toHaveBeenCalledTimes(1);
      catalog.suspend();
      catalog.resume();
      expect(await catalog.listDropdownEntries({ includeBuiltIns: true })).toEqual([]);
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
  it('lists enabled skills from the Hermes home and configured external directories', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'hermes-skills-'));
    const external = path.join(home, 'external');
    const writeSkill = async (root: string, name: string, description: string) => {
      const dir = path.join(root, name); await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\nInstructions`);
    };
    try {
      await writeSkill(path.join(home, 'skills'), 'local', 'Local description');
      await writeSkill(path.join(home, 'skills'), 'disabled', 'Disabled description');
      await writeSkill(external, 'external', 'External description');
      await writeSkill(path.join(home, 'skills', 'local', 'references'), 'nested', 'Reference only');
      await fs.writeFile(path.join(home, 'config.yaml'), 'skills:\n  disabled: [disabled]\n  external_dirs: [external]\n');
      jest.mocked(buildHostCliEnvironment).mockReturnValue({ HERMES_HOME: home });
      const catalog = new HermesSkillCatalog({} as never);
      const entries = await catalog.listDropdownEntries({ includeBuiltIns: true });
      expect(entries.map(entry => entry.name)).toEqual(['local', 'external']);
      expect(entries[0]).toMatchObject({ description: 'Local description', insertPrefix: '$skill:', kind: 'skill' });
    } finally { await fs.rm(home, { recursive: true, force: true }); }
  });
});
