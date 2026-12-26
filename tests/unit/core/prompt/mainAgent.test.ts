import { buildSystemPrompt } from '@/core/prompt/mainAgent';

describe('buildSystemPrompt', () => {
  it('instructs agents to decode XML attribute paths exactly once', () => {
    const prompt = buildSystemPrompt();

    expect(prompt).toContain('Decode XML entities in an attribute value exactly once');
    expect(prompt).toContain('Do not decode CDATA content');
    expect(prompt).toContain('A &amp; B.md');
  });
});

it('keeps native vault operations ahead of the CLI and prevents retries across permission boundaries', () => {
  const prompt = buildSystemPrompt({ vaultPath: '/vault' }, { capabilities: { obsidianVaultTool: true } });
  expect(prompt).toContain('before the Obsidian CLI');
  expect(prompt).toContain('Never retry a denied or uncertain operation');
  expect(prompt).toContain('vault info=path');
  expect(prompt).toContain('first argument');
});

it('does not promise a vault tool without the capability or recommend CLI writes by default', () => {
  const prompt = buildSystemPrompt({ vaultPath: '/vault' }, { toolGuidanceProfile: 'provider-native' });
  expect(prompt).not.toContain('Get-Date');
  expect(prompt).not.toContain('**Current Date**');
  expect(prompt).not.toContain('Use the exposed Obsidian vault tool');
  expect(prompt).toContain('only when command execution is allowed');
  expect(prompt).toContain('Never rely on the focused vault');
});
