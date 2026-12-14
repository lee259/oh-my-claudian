import { parseAgentSkillMarkdown } from '@/core/skills/AgentSkillCodec';
import { ClaudeSkillMigration } from '@/providers/claude/skills/ClaudeSkillMigration';

it('previews the source and rejects changed files before copying', async () => {
  const raw = '---\nname: review\ndescription: Review changes\n---\nReview carefully.';
  const files = {
    getManagedMode: jest.fn(async () => undefined),
    exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/skills' || p === '.claude/skills/review'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/skills'
      ? { folders: ['.claude/skills/review'], files: [] }
      : { folders: [], files: ['.claude/skills/review/SKILL.md'] }),
    readManagedFile: jest.fn(async () => raw),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate).toMatchObject({ name: 'review', blocked: false, extraFiles: [] });
  files.readManagedFile.mockResolvedValueOnce(raw + ' changed');
  await expect(migration.prepare(candidate)).rejects.toThrow();
});

it('blocks existing destinations and packages with extra files', async () => {
  const files = {
    getManagedMode: jest.fn(async () => undefined),
    exists: jest.fn(async () => true),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/skills'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/skills'
      ? { folders: ['.claude/skills/review'], files: [] }
      : { folders: ['.claude/skills/review/scripts'], files: ['.claude/skills/review/SKILL.md'] }),
    readManagedFile: jest.fn(async () => '---\nname: review\ndescription: Review\n---\nReview.'),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate.blocked).toBe(true);
  expect(candidate.warnings).toEqual(expect.arrayContaining(['conflict', 'extraFiles']));
  expect(candidate.extraFiles).toContain('.claude/skills/review/scripts');
  await expect(migration.prepare(candidate)).rejects.toThrow();
});

it('copies an unchanged reviewed skill and retains the source content', async () => {
  const raw = '---\nname: review\ndescription: Review changes\nmodel: sonnet\n---\nReview carefully.';
  const files = {
    getManagedMode: jest.fn(async () => undefined),
    exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/skills'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/skills'
      ? { folders: ['.claude/skills/review'], files: [] }
      : { folders: [], files: ['.claude/skills/review/SKILL.md'] }),
    readManagedFile: jest.fn(async () => raw),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate.warnings).toContain('frontmatter');
  await expect(migration.prepare(candidate)).resolves.toEqual({ name: 'review', markdown: raw, files: [], directories: [], rootMode: undefined });
});

it('converts a command while retaining provider-specific frontmatter and warning about syntax', async () => {
  const raw = '---\ndescription: Review changes\nmodel: sonnet\n---\nReview $ARGUMENTS.';
  const files = {
    getManagedMode: jest.fn(async () => undefined),
    exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/commands'),
    listManagedFolder: jest.fn(async () => ({ folders: [], files: ['.claude/commands/review.md'] })),
    readManagedFile: jest.fn(async () => raw),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate.blocked).toBe(false);
  expect(candidate.warnings).toEqual(expect.arrayContaining(['frontmatter', 'syntax']));
  const prepared = await migration.prepare(candidate);
  expect(prepared.markdown).toContain('model:');
  expect(prepared.markdown).toContain('Review $ARGUMENTS.');
});

it('adds the directory name when a Claude skill omits the optional name field', async () => {
  const raw = '---\ndescription: Review changes\nmodel: sonnet\n---\nReview carefully.';
  const files = {
    getManagedMode: jest.fn(async () => undefined),
    exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/skills'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/skills'
      ? { folders: ['.claude/skills/review'], files: [] }
      : { folders: [], files: ['.claude/skills/review/SKILL.md'] }),
    readManagedFile: jest.fn(async () => raw),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate.blocked).toBe(false);
  const prepared = await migration.prepare(candidate);
  expect(parseAgentSkillMarkdown(prepared.markdown, 'review').name).toBe('review');
  expect(prepared.markdown).toContain('model:');
});

it('previews and copies supporting files while detecting changed content', async () => {
  const raw = '---\nname: review\ndescription: Review changes\n---\nReview carefully.';
  const files = {
    exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/skills'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/skills'
      ? { folders: ['.claude/skills/review'], files: [] }
      : p.endsWith('/review') ? { folders: ['.claude/skills/review/scripts'], files: ['.claude/skills/review/SKILL.md'] }
        : { folders: [], files: ['.claude/skills/review/scripts/check.sh'] }),
    readManagedFile: jest.fn(async () => raw),
    readManagedBinaryFile: jest.fn(async () => new Uint8Array([1, 2]).buffer),
    getManagedFileMode: jest.fn(async () => 0o755),
    getManagedMode: jest.fn(async () => 0o700),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate.blocked).toBe(false);
  expect(candidate.extraFiles).toContain('.claude/skills/review/scripts/check.sh');
  const result = await migration.prepare(candidate);
  expect(result.files[0].path).toBe('scripts/check.sh');
  expect(result.files[0].mode).toBe(0o755);
  expect(result.directories).toEqual([{ path: 'scripts', mode: 0o700 }]);
  files.readManagedBinaryFile.mockResolvedValue(new Uint8Array([3]).buffer);
  await expect(migration.prepare(candidate)).rejects.toThrow();
});

it('blocks supporting filenames that cannot be copied on Windows', async () => {
  const files = {
    getManagedMode: jest.fn(async () => undefined),
    exists: jest.fn(async () => false), verifyManagedPath: jest.fn(async (p: string) => p === '.claude/skills'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/skills'
      ? { folders: ['.claude/skills/review'], files: [] }
      : { folders: [], files: ['.claude/skills/review/SKILL.md', '.claude/skills/review/CON.txt'] }),
    readManagedFile: jest.fn(async () => '---\nname: review\ndescription: Review\n---\nReview.'),
    readManagedBinaryFile: jest.fn(async () => new Uint8Array([1]).buffer),
    getManagedFileMode: jest.fn(async () => undefined),
  };
  const [candidate] = await new ClaudeSkillMigration(files as never).preview();
  expect(candidate.blocked).toBe(true);
  expect(candidate.nonPortablePaths).toContain('CON.txt');
});

it('previews an inferred description when a native command has none', async () => {
  const files = {
    getManagedMode: jest.fn(async () => undefined), exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/commands'),
    listManagedFolder: jest.fn(async () => ({ folders: [], files: ['.claude/commands/review.md'] })),
    readManagedFile: jest.fn(async () => 'Review the current change.\n\nUse a checklist.'),
  };
  const migration = new ClaudeSkillMigration(files as never);
  const [candidate] = await migration.preview();
  expect(candidate.blocked).toBe(false);
  expect(candidate.description).toBe('Review the current change.');
  expect(candidate.warnings).toContain('generatedDescription');
});

it('blocks a command with unterminated frontmatter', async () => {
  const files = {
    exists: jest.fn(async () => false), verifyManagedPath: jest.fn(async (p: string) => p === '.claude/commands'),
    listManagedFolder: jest.fn(async () => ({ folders: [], files: ['.claude/commands/broken.md'] })),
    readManagedFile: jest.fn(async () => '---\ndescription: incomplete\nbody'),
  };
  const [candidate] = await new ClaudeSkillMigration(files as never).preview();
  expect(candidate.blocked).toBe(true);
  expect(candidate.warnings).toContain('invalid');
});

it('preserves a nested command path in a portable skill name and exposes duplicate targets', async () => {
  const files = {
    exists: jest.fn(async () => false),
    verifyManagedPath: jest.fn(async (p: string) => p === '.claude/commands'),
    listManagedFolder: jest.fn(async (p: string) => p === '.claude/commands'
      ? { folders: ['.claude/commands/Review'], files: ['.claude/commands/review-deep.md'] }
      : { folders: [], files: ['.claude/commands/Review/Deep.md'] }),
    readManagedFile: jest.fn(async () => 'Review this change.'),
  };
  const candidates = await new ClaudeSkillMigration(files as never).preview();
  expect(candidates.map(candidate => candidate.name)).toEqual(['review-deep', 'review-deep']);
  expect(candidates.every(candidate => candidate.blocked)).toBe(true);
  expect(candidates.every(candidate => candidate.warnings.includes('duplicateName'))).toBe(true);
  expect(candidates[0].renamedFrom ?? candidates[1].renamedFrom).toBe('Review/Deep');
});

it('skips links already backed by the shared library and reports external or broken links', async () => {
  const files = {
    verifyManagedPath: jest.fn(async (path: string) => path === '.claude/skills'),
    listManagedFolderContents: jest.fn(async () => ({
      files: [],
      folders: [],
      symlinks: [
        {
          path: '.claude/skills/youtube',
          target: '.agents/skills/youtube',
          targetInsideVault: true,
          broken: false,
        },
        {
          path: '.claude/skills/external',
          target: 'copilot/skills/external',
          targetInsideVault: true,
          broken: false,
        },
        {
          path: '.claude/skills/missing',
          target: '.agents/skills/missing',
          targetInsideVault: true,
          broken: true,
        },
      ],
    })),
  };

  const candidates = await new ClaudeSkillMigration(files as never).preview();

  expect(candidates.map(candidate => candidate.name)).toEqual(['external', 'missing']);
  expect(candidates[0]).toMatchObject({ blocked: true, warnings: ['symlink'], linkTarget: 'copilot/skills/external' });
  expect(candidates[1]).toMatchObject({ blocked: true, warnings: ['brokenSymlink'] });
});

describe('confirming an individual import', () => {
  function fixture() {
    const packages = Array.from({ length: 12 }, (_, index) => '.claude/skills/package-' + index);
    const commands = ['.claude/commands/review.md'];
    const files = {
      getManagedMode: async () => undefined,
      getManagedFileMode: async () => undefined,
      exists: jest.fn(async () => false),
      verifyManagedPath: async () => true,
      listManagedFolder: async (folder: string) => {
        if (folder === '.claude/commands') return { folders: [], files: commands };
        if (folder === '.claude/skills') return { folders: packages, files: [] };
        return { folders: [], files: [folder + '/SKILL.md', folder + '/attachment.bin'] };
      },
      readManagedFile: jest.fn(async (file: string) => file.startsWith('.claude/commands/')
        ? 'Review this document.'
        : `---\nname: ${file.split('/')[2]}\ndescription: Test skill\n---\nCheck the file.`),
      readManagedBinaryFile: jest.fn(async (_file: string) => new ArrayBuffer(65536)),
    };
    return { migration: new ClaudeSkillMigration(files as never), files, commands };
  }

  it('does not reread unrelated package attachments to confirm one command', async () => {
    const { migration, files } = fixture();
    const items = await migration.preview();
    expect(files.readManagedBinaryFile).toHaveBeenCalledTimes(12);
    files.readManagedBinaryFile.mockClear();
    files.readManagedFile.mockClear();
    const prepared = await migration.prepare(items.find(item => item.name === 'review')!);
    expect(prepared.name).toBe('review');
    expect(files.readManagedBinaryFile).not.toHaveBeenCalled();
    expect(files.readManagedFile.mock.calls.every(([file]) => file === '.claude/commands/review.md')).toBe(true);
  });

  it('detects a conflicting name added after preview and rechecks the selected attachment', async () => {
    const { migration, files, commands } = fixture();
    const items = await migration.preview();
    const selected = items.find(item => item.name === 'package-1')!;
    files.readManagedBinaryFile.mockClear();
    files.readManagedBinaryFile.mockResolvedValueOnce(new ArrayBuffer(12));
    await expect(migration.prepare(selected)).rejects.toThrow();
    expect(files.readManagedBinaryFile.mock.calls.every(([file]) => file === '.claude/skills/package-1/attachment.bin')).toBe(true);
    commands.push('.claude/commands/package-1.md');
    await expect(migration.prepare(selected)).rejects.toThrow();
  });
});
