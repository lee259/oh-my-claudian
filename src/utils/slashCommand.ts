import { isDeepStrictEqual } from 'node:util';

import { isMap, parseDocument } from 'yaml';

import type { SlashCommand } from '../core/types';
import {
  extractBoolean,
  extractString,
  extractStringArray,
  isRecord,
  parseFrontmatter,
  quoteAdjacentArgumentHints,
  validateSlugName,
} from './frontmatter';

export interface ParsedSlashCommandContent {
  description?: string;
  argumentHint?: string;
  allowedTools?: string[];
  model?: string;
  promptContent: string;
  // Skill fields
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  context?: 'fork';
  agent?: string;
  hooks?: Record<string, unknown>;
}

export function extractFirstParagraph(content: string): string | undefined {
  const paragraph = content.split(/\n\s*\n/).find(p => p.trim());
  if (!paragraph) return undefined;
  return paragraph.trim().replace(/\n/g, ' ');
}

export function validateCommandName(name: string): string | null {
  return validateSlugName(name, 'Command');
}

export function isSkill(cmd: SlashCommand): boolean {
  if (cmd.kind) return cmd.kind === 'skill';
  return cmd.id.startsWith('skill-');
}

export function parsedToSlashCommand(
  markdown: string,
  identity: Pick<SlashCommand, 'id' | 'name'> & { source?: SlashCommand['source'] },
): SlashCommand {
  const parsed = parseSlashCommandContent(markdown);
  const header = markdown.slice(0, markdown.length - parsed.promptContent.length);
  return {
    ...identity,
    sourceFrontmatter: header ? { name: identity.name, header } : undefined,
    description: parsed.description,
    argumentHint: parsed.argumentHint,
    allowedTools: parsed.allowedTools,
    model: parsed.model,
    content: parsed.promptContent,
    disableModelInvocation: parsed.disableModelInvocation,
    userInvocable: parsed.userInvocable,
    context: parsed.context,
    agent: parsed.agent,
    hooks: parsed.hooks,
  };
}

export function parseSlashCommandContent(content: string): ParsedSlashCommandContent {
  const parsed = parseFrontmatter(content);

  if (!parsed) {
    return { promptContent: content };
  }

  const fm = parsed.frontmatter;

  return {
    // Existing fields — support both kebab-case (file format) and camelCase
    description: extractString(fm, 'description'),
    argumentHint: extractString(fm, 'argument-hint') ?? extractString(fm, 'argumentHint'),
    allowedTools: extractStringArray(fm, 'allowed-tools') ?? extractStringArray(fm, 'allowedTools'),
    model: extractString(fm, 'model'),
    promptContent: parsed.body,
    // Skill fields — kebab-case preferred (CC file format), camelCase for backwards compat
    disableModelInvocation:
      extractBoolean(fm, 'disable-model-invocation') ?? extractBoolean(fm, 'disableModelInvocation'),
    userInvocable:
      extractBoolean(fm, 'user-invocable') ?? extractBoolean(fm, 'userInvocable'),
    context: extractString(fm, 'context') === 'fork' ? 'fork' : undefined,
    agent: extractString(fm, 'agent'),
    hooks: isRecord(fm.hooks) ? fm.hooks : undefined,
  };
}

export function normalizeArgumentHint(hint: string): string {
  if (!hint) return hint;
  if (hint.includes('[') || hint.includes('<')) return hint;
  return `[${hint}]`;
}

export function yamlString(value: string): string {
  if (value.includes(':') || value.includes('#') || value.includes('\n') ||
      value.startsWith(' ') || value.endsWith(' ') ||
      value.startsWith('[') || value.startsWith('{')) {
    return JSON.stringify(value);
  }
  return value;
}

export function serializeCommand(cmd: SlashCommand): string {
  const parsed = parseSlashCommandContent(cmd.content);
  if (!cmd.sourceFrontmatter) return serializeSlashCommandMarkdown(cmd, parsed.promptContent);

  const { header, name } = cmd.sourceFrontmatter;
  const previous = parseSlashCommandContent(header);
  const fields = [
    'description', 'argumentHint', 'allowedTools', 'model', 'disableModelInvocation',
    'userInvocable', 'context', 'agent', 'hooks',
  ] as const;
  const changed = fields.filter(key => !isDeepStrictEqual(previous[key], cmd[key]));
  const prefix = header.slice(0, header.indexOf('\n') + 1);
  const newline = prefix.endsWith('\r\n') ? '\r\n' : '\n';
  const end = header.lastIndexOf('---');
  const yaml = header.slice(prefix.length, end);
  const repaired = quoteAdjacentArgumentHints(yaml);
  if (!changed.length && name === cmd.name) {
    const closing = header.slice(end);
    return prefix + repaired + closing + (closing.endsWith('\n') ? '' : newline) + parsed.promptContent;
  }

  // Keep unmodeled keys, comments and scalar styles. Never rebuild a broken mapping
  // from the flat fallback, which cannot represent nested values.
  let document = parseDocument(repaired);
  if (document.errors.length) {
    const quoted = repaired.replace(/^(description|model|agent|argument-hint|argumentHint):[ \t]+([^"'[{\s][^\r\n]*:[ \t]+[^\r\n]*)$/gm,
      (_, key: string, value: string) => key + ': ' + JSON.stringify(value));
    document = parseDocument(quoted);
  }
  if (document.errors.length || (document.contents && !isMap(document.contents))) {
    throw new Error('Cannot safely edit invalid command frontmatter');
  }
  if (name !== cmd.name) document.set('name', cmd.name);
  for (const key of changed) {
    const canonical = key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
    if (canonical !== key) document.delete(key);
    const value = cmd[key];
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length)) {
      document.delete(canonical);
    } else {
      document.set(canonical, value);
    }
  }
  return prefix + document.toString().replace(/\n/g, newline) + '---' + newline + parsed.promptContent;
}

export function serializeSlashCommandMarkdown(cmd: Partial<SlashCommand>, body: string): string {
  const lines: string[] = ['---'];

  if (cmd.name) {
    lines.push(`name: ${cmd.name}`);
  }
  if (cmd.description) {
    lines.push(`description: ${yamlString(cmd.description)}`);
  }
  if (cmd.argumentHint) {
    lines.push(`argument-hint: ${yamlString(cmd.argumentHint)}`);
  }
  if (cmd.allowedTools && cmd.allowedTools.length > 0) {
    lines.push('allowed-tools:');
    for (const tool of cmd.allowedTools) {
      lines.push(`  - ${yamlString(tool)}`);
    }
  }
  if (cmd.model) {
    lines.push(`model: ${cmd.model}`);
  }
  if (cmd.disableModelInvocation !== undefined) {
    lines.push(`disable-model-invocation: ${cmd.disableModelInvocation}`);
  }
  if (cmd.userInvocable !== undefined) {
    lines.push(`user-invocable: ${cmd.userInvocable}`);
  }
  if (cmd.context) {
    lines.push(`context: ${cmd.context}`);
  }
  if (cmd.agent) {
    lines.push(`agent: ${cmd.agent}`);
  }
  if (cmd.hooks !== undefined) {
    lines.push(`hooks: ${JSON.stringify(cmd.hooks)}`);
  }
  // Ensure at least one blank line between --- markers when no metadata exists
  // (the frontmatter regex requires \n before the closing ---)
  if (lines.length === 1) {
    lines.push('');
  }

  lines.push('---');
  lines.push(body);

  return lines.join('\n');
}
