import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { parse } from 'yaml';

import { buildHostCliEnvironment } from '@/core/providers/cli/HostCliLifecycleAdapter';
import type { ProviderCommandCatalog, ProviderCommandListContext } from '@/core/providers/commands/ProviderCommandCatalog';
import type { ProviderCommandEntry } from '@/core/providers/commands/ProviderCommandEntry';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { SlashCommand } from '@/core/types';
import { t } from '@/i18n/i18n';

import { resolveHermesHome } from '../history/HermesHistoryStore';
import { isHermesContainer, matchesHermesPlatform } from './HermesEnvironment';
import { HERMES_SUPPORTED_COMMANDS } from './HermesNativeCommands';
import { isHermesNativePathSegment, isHermesNativeSkillName } from './HermesSkillTokens';

const EXCLUDED = new Set(['.git', '.github', '.hub', '.archive', '.venv', 'venv', 'node_modules', 'site-packages', '__pycache__', '.tox', '.nox', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
const SUPPORT = new Set(['references', 'templates', 'assets', 'scripts']);
const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const asStrings = (value: unknown): string[] => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).filter((v): v is string => typeof v === 'string');

export class HermesSkillCatalog implements ProviderCommandCatalog {
  private generation = 0;
  private suspended = false;
  private commands: SlashCommand[] = [];
  private readonly listeners = new Set<() => void>();
  private probeController: AbortController | null = null;
  private probePromise: Promise<SlashCommand[]> | null = null;
  private probedCommands: SlashCommand[] | null = null;
  constructor(
    private readonly plugin: ProviderHost,
    private readonly probe?: (signal: AbortSignal) => Promise<SlashCommand[]>,
    private readonly listWorkspaceSkills?: () => Promise<readonly { name: string; description: string }[]>,
  ) {}
  suspend(): void { this.suspended = true; this.generation++; this.probeController?.abort(); this.probedCommands = null; this.setCommandSnapshot([]); }
  async quiesce(): Promise<void> { await this.probePromise?.catch(() => undefined); }
  resume(): void { this.suspended = false; this.generation++; }
  setCommandSnapshot(commands: SlashCommand[]): void {
    if (this.suspended && commands.length) return;
    const next = commands.filter(command => HERMES_SUPPORTED_COMMANDS.has(command.name.toLowerCase())).map(command => ({ ...command }));
    if (JSON.stringify(next) === JSON.stringify(this.commands)) return;
    this.commands = next;
    for (const listener of this.listeners) { try { listener(); } catch { /* Isolate observers. */ } }
  }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  getDropdownConfig() { return { providerId: 'hermes', triggerChars: ['/', '$'], builtInPrefix: '/', skillPrefix: '$', commandPrefix: '/', liveUpdates: true }; }
  async refresh(): Promise<void> { this.generation++; this.probeController?.abort(); this.probedCommands = null; }
  async listDropdownEntries(context: ProviderCommandListContext): Promise<ProviderCommandEntry[]> {
    context.signal?.throwIfAborted();
    if (this.suspended) throw new Error('Hermes runtime is changing');
    const generation = this.generation;
    const env = buildHostCliEnvironment(this.plugin, 'hermes');
    const home = resolveHermesHome({ environment: env, hostPlatform: process.platform });
    let config: Record<string, unknown> = {};
    try { config = asRecord(parse(await fs.readFile(path.join(home, 'config.yaml'), 'utf8'))); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const settings = asRecord(config.skills);
    const platform = env.HERMES_PLATFORM || env.HERMES_SESSION_PLATFORM || '';
    const disabled = new Set([...asStrings(settings.disabled), ...asStrings(asRecord(settings.platform_disabled)[platform])].map(value => value.trim()).filter(Boolean));
    const expand = (value: string) => value.replace(/^~(?=\/|$)/u, env.HOME ?? env.USERPROFILE ?? os.homedir())
      .replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/gu, (match, braced: string | undefined, plain: string | undefined) => env[braced ?? plain ?? ''] ?? match);
    const roots = [path.join(home, 'skills'), ...asStrings(settings.external_dirs).map(value => path.resolve(home, expand(value)))];
    const commands = context.commandSnapshot ?? (context.allowCachedCommandSnapshot !== false && this.commands.length
      ? this.commands : this.probedCommands ?? []);
    if (!commands.length && !this.probedCommands && this.probe) void this.ensureProbed();
    const entries: ProviderCommandEntry[] = commands.filter(command => HERMES_SUPPORTED_COMMANDS.has(command.name.toLowerCase())).map(command => ({
      id: command.id, providerId: 'hermes', kind: 'command', name: command.name, description: command.description,
      argumentHint: command.argumentHint, content: command.content, scope: 'runtime', source: command.source ?? 'sdk',
      isEditable: false, isDeletable: false, displayPrefix: '/', insertPrefix: '/',
    }));
    const candidates: { real: string; name: string; relative: string; description?: string }[] = [];
    const lookup = new Map<string, Set<string>>();
    const paths = new Map<string, Set<string>>();
    const record = (map: Map<string, Set<string>>, key: string, real: string): void => {
      const values = map.get(key) ?? new Set<string>();
      values.add(real); map.set(key, values);
    };
    const visited = new Set<string>();
    let containerProbe: Promise<boolean> | undefined;
    const walk = async (directory: string, root: string): Promise<void> => {
      context.signal?.throwIfAborted();
      let real: string;
      try { real = await fs.realpath(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      if (visited.has(real)) return;
      visited.add(real);
      let files;
      try { files = await fs.readdir(real, { withFileTypes: true }); }
      catch (error) { if (['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error; }
      const hasSkill = files.some(file => file.name === 'SKILL.md' && (file.isFile() || file.isSymbolicLink()));
      if (hasSkill) {
        let source: string;
        try { source = (await fs.readFile(path.join(real, 'SKILL.md'), 'utf8')).slice(0, 4000).replace(/\r\n?/g, '\n'); }
        catch (error) { if (['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) return; throw error; }
        const front = /^---\s*\n([\s\S]*?)\n---\s*\n/u.exec(source);
        let metadata: Record<string, unknown> = {};
        try { if (front) metadata = asRecord(parse(front[1])); } catch { /* Ignore malformed metadata. */ }
        const name = typeof metadata.name === 'string' ? metadata.name : path.basename(real);
        const relative = path.relative(root, directory).split(path.sep).join('/');
        record(lookup, name, real);
        record(lookup, path.basename(directory), real);
        record(paths, relative, real);
        const platforms = asStrings(metadata.platforms);
        const environments = asStrings(metadata.environments).map(value => value.toLowerCase().trim()).filter(Boolean);
        const container = environments.includes('docker') ? await (containerProbe ??= isHermesContainer(env)) : false;
        const environmentMatches = !environments.length || environments.some(value => !['kanban', 'docker', 's6'].includes(value)
          || (value === 's6' && (existsSync('/run/s6') || existsSync('/package/admin/s6-overlay')))
          || (value === 'docker' && container)
          || (value === 'kanban' && (!!env.HERMES_KANBAN_TASK || !!env.HERMES_KANBAN_BOARD || asStrings(config.toolsets).includes('kanban'))));
        if (isHermesNativeSkillName(name) && !disabled.has(name)
          && matchesHermesPlatform(platforms, process.platform, env) && environmentMatches) {
          candidates.push({ real, name, relative, description: typeof metadata.description === 'string' ? metadata.description : undefined });
        }
      }
      for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
        if (EXCLUDED.has(file.name) || (hasSkill && SUPPORT.has(file.name))) continue;
        if (file.name.endsWith('.md') && file.name !== 'SKILL.md' && (file.isFile() || file.isSymbolicLink())) {
          const filePath = path.join(directory, file.name);
          try {
            const resolved = await fs.realpath(filePath);
            const relative = path.relative(root, filePath).split(path.sep).join('/').slice(0, -3);
            record(lookup, file.name.slice(0, -3), resolved);
            record(paths, relative, resolved);
          } catch (error) { if (!['ENOENT', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error; }
        }
        if (file.isDirectory() || file.isSymbolicLink()) {
          try { if ((await fs.stat(path.join(directory, file.name))).isDirectory()) await walk(path.join(directory, file.name), root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        }
      }
    };
    for (const root of roots) await walk(root, root);
    for (const candidate of candidates) {
      const ambiguous = (lookup.get(candidate.name)?.size ?? 0) > 1;
      const segments = candidate.relative.split('/');
      if (ambiguous && (segments.length < 2 || segments.some(segment => !isHermesNativePathSegment(segment))
        || (paths.get(candidate.relative)?.size ?? 0) !== 1
        || [...(lookup.get(candidate.relative) ?? [])].some(real => real !== candidate.real))) continue;
      const name = ambiguous ? segments[segments.length - 1] : candidate.name;
      const insertPrefix = ambiguous ? `$skill:native/${segments.slice(0, -1).join('/')}/` : '$skill:';
      entries.push({ id: `hermes-skill-${encodeURIComponent(candidate.real)}`, providerId: 'hermes', kind: 'skill', name,
        description: ambiguous ? `${candidate.relative}${candidate.description ? `: ${candidate.description}` : ''}` : candidate.description,
        content: '', scope: 'user', source: 'user', isEditable: false, isDeletable: false, displayPrefix: '$', insertPrefix });
    }
    if (this.listWorkspaceSkills) {
      const skills = await this.listWorkspaceSkills().catch(() => []);
      for (const skill of skills) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(skill.name)) continue;
        entries.push({ id: `hermes-workspace-skill-${skill.name}`, providerId: 'hermes', kind: 'skill', name: skill.name,
          description: `${t('settings.hermes.workspaceSkill')}: ${skill.description}`, content: '', scope: 'vault', source: 'user',
          isEditable: false, isDeletable: false, displayPrefix: '$', insertPrefix: '$skill:workspace/' });
      }
    }
    context.signal?.throwIfAborted();
    if (this.suspended || generation !== this.generation) throw new Error('Hermes runtime changed during skill discovery');
    return entries;
  }

  private async ensureProbed(signal?: AbortSignal): Promise<SlashCommand[]> {
    signal?.throwIfAborted();
    if (this.probedCommands) return this.probedCommands;
    if (!this.probePromise) {
      const generation = this.generation;
      const controller = new AbortController();
      this.probeController = controller;
      const probePromise = this.probe!(controller.signal).then(commands => {
        if (controller.signal.aborted || this.suspended || generation !== this.generation) return [];
        this.probedCommands = commands.map(command => ({ ...command }));
        if (!this.commands.length) this.setCommandSnapshot(commands);
        return this.probedCommands;
      }).catch(() => []).finally(() => {
        if (this.probePromise === probePromise) { this.probePromise = null; this.probeController = null; }
      });
      this.probePromise = probePromise;
    }
    const result = await this.probePromise;
    signal?.throwIfAborted();
    return result;
  }
}
