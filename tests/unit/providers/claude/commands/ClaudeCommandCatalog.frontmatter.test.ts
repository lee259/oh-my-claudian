import { createMockVaultFileAdapter } from '@test/helpers/MockVaultFileAdapter';
import * as obsidian from 'obsidian';
import { parse } from 'yaml';

import { ClaudeCommandCatalog } from '@/providers/claude/commands/ClaudeCommandCatalog';
import { SkillStorage } from '@/providers/claude/storage/SkillStorage';
import { SlashCommandStorage } from '@/providers/claude/storage/SlashCommandStorage';
import { parseSlashCommandContent } from '@/utils/slashCommand';

function fixture(path: string, markdown: string) {
  const adapter = createMockVaultFileAdapter({ [path]: markdown });
  const catalog = new ClaudeCommandCatalog(new SlashCommandStorage(adapter), new SkillStorage(adapter));
  return { catalog, saved: () => adapter.write.mock.calls[0][1] };
}

describe('Claude vault command edits', () => {
  // The lightweight Obsidian mock does not parse nested YAML or reject adjacent sequences.
  beforeEach(() => { jest.spyOn(obsidian, 'parseYaml').mockImplementation(text => parse(text)); });
  afterEach(() => { jest.restoreAllMocks(); });

  it.each(['argument-hint', 'argumentHint'])('recovers %s without flattening other fields', async key => {
    const hint = '[pr-number] [priority]';
    const header = `description: >-
  Review the request
  with care.
${key}: ${hint} # optional
hooks:
  PreToolUse:
    - matcher: QA_INERT
      hooks: []`;
    const { catalog, saved } = fixture('.claude/commands/review.md', `---\n${header}\n---\nBefore`);
    const [entry] = await catalog.listVaultEntries();
    expect(entry).toMatchObject({
      argumentHint: hint, description: 'Review the request with care.',
      hooks: { PreToolUse: [{ matcher: 'QA_INERT', hooks: [] }] },
    });
    await catalog.saveVaultEntry({ ...entry, content: 'After' });
    expect(parseSlashCommandContent(saved())).toMatchObject({
      description: entry.description, argumentHint: hint, hooks: entry.hooks, promptContent: 'After',
    });
  });

  it('retains the original header byte for byte on body-only edits', async () => {
    const original = '\uFEFF---\r\n# keep\r\nname: docs\r\npaths: ["docs/**/*.md"]\r\nmetadata: { enabled: false }\r\n---\r\nBefore';
    const { catalog, saved } = fixture('.claude/skills/docs/SKILL.md', original);
    const [entry] = await catalog.listVaultEntries();
    await catalog.saveVaultEntry({ ...entry, content: 'After' });
    expect(saved()).toBe(original.replace('Before', 'After'));
  });

  it('keeps malformed scalar fallback editable without flattening unknown metadata', async () => {
    const { catalog, saved } = fixture('.claude/commands/review.md',
      '---\ndescription: Review: details\nmetadata:\n  team: Docs\n---\nBefore');
    const [entry] = await catalog.listVaultEntries();
    expect(entry.description).toBe('Review: details');
    await catalog.saveVaultEntry({ ...entry, model: 'sonnet' });
    expect(parse(saved().split('---')[1])).toEqual({
      description: 'Review: details', metadata: { team: 'Docs' }, model: 'sonnet',
    });
  });

  it('does not change hints inside literal blocks, quoted hints, or nested metadata', async () => {
    const markdown = `---
argumentHint: "[a] [b]"
description: |-
  argument-hint: [not] [an option]
metadata:
  argument-hint: [one, two]
---
Before`;
    const { catalog, saved } = fixture('.claude/commands/demo.md', markdown);
    const [entry] = await catalog.listVaultEntries();
    await catalog.saveVaultEntry({ ...entry, content: 'After' });
    expect(saved()).toBe(markdown.replace('Before', 'After'));
  });

  it('updates modeled keys and removes stale aliases without dropping unknown values on rename', async () => {
    const { catalog, saved } = fixture('.claude/skills/docs/SKILL.md', `---
name: docs
description: Old
argumentHint: old
allowed-tools: [Read]
allowedTools: [Edit]
userInvocable: false
paths: ["docs/**/*.md"]
metadata:
  enabled: false
  version: "001"
---
Before`);
    const [entry] = await catalog.listVaultEntries();
    await catalog.saveVaultEntry({
      ...entry, name: 'new-docs', description: 'New: value', argumentHint: '[file]',
      allowedTools: undefined, userInvocable: undefined,
    });
    expect(parse(saved().split('---')[1])).toEqual({
      name: 'new-docs', description: 'New: value', 'argument-hint': '[file]',
      paths: ['docs/**/*.md'], metadata: { enabled: false, version: '001' },
    });
  });
});
