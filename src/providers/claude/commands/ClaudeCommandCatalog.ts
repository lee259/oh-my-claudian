import type {
  ProviderCommandCatalog,
  ProviderCommandDropdownConfig,
  ProviderCommandListContext,
} from '../../../core/providers/commands/ProviderCommandCatalog';
import type { ProviderCommandEntry } from '../../../core/providers/commands/ProviderCommandEntry';
import type { ProviderVaultEntryRepository } from '../../../core/providers/commands/ProviderVaultEntryRepository';
import type { SlashCommand } from '../../../core/types';
import { toAbortError } from '../../../utils/abort';
import { isSkill } from '../../../utils/slashCommand';
import type { SkillStorage } from '../storage/SkillStorage';
import type { SlashCommandStorage } from '../storage/SlashCommandStorage';

function slashCommandToEntry(
  cmd: SlashCommand,
): ProviderCommandEntry {
  const skill = isSkill(cmd);
  const runtimeCommand = cmd.source === 'sdk' || cmd.source === 'builtin';
  return {
    id: cmd.id,
    providerId: 'claude',
    kind: skill ? 'skill' : 'command',
    showKind: !runtimeCommand || cmd.kind !== undefined,
    name: cmd.name,
    description: cmd.description,
    content: cmd.content,
    argumentHint: cmd.argumentHint,
    allowedTools: cmd.allowedTools,
    model: cmd.model,
    disableModelInvocation: cmd.disableModelInvocation,
    userInvocable: cmd.userInvocable,
    context: cmd.context,
    agent: cmd.agent,
    hooks: cmd.hooks,
    sourceFrontmatter: cmd.sourceFrontmatter,
    scope: runtimeCommand ? 'runtime' : 'vault',
    source: cmd.source ?? 'user',
    isEditable: !runtimeCommand,
    isDeletable: !runtimeCommand,
    displayPrefix: '/',
    insertPrefix: '/',
  };
}

function entryToSlashCommand(entry: ProviderCommandEntry): SlashCommand {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    content: entry.content,
    argumentHint: entry.argumentHint,
    allowedTools: entry.allowedTools,
    model: entry.model,
    disableModelInvocation: entry.disableModelInvocation,
    userInvocable: entry.userInvocable,
    context: entry.context,
    agent: entry.agent,
    hooks: entry.hooks,
    sourceFrontmatter: entry.sourceFrontmatter,
    source: entry.source,
    kind: entry.kind,
  };
}

// SDK built-in commands intentionally unsupported in the Claudian UI.
const BUILTIN_HIDDEN_COMMANDS = new Set([
  'cost', 'debug', 'extra-usage', 'heapdump', 'init',
  'insights', 'loop', 'schedule', 'security-review', 'simplify', 'update-config',
]);

// A cold CLI start plus capped MCP startup can exceed the shared picker deadline.
const CLAUDE_COMMAND_DISCOVERY_TIMEOUT_MS = 30_000;

export type CommandProbe = (signal?: AbortSignal) => Promise<SlashCommand[]>;

interface ActiveCommandProbe {
  readonly completion: Promise<void>;
  readonly controller: AbortController;
  resolveCompletion(): void;
}

interface SharedCommandProbe {
  readonly controller: AbortController;
  readonly result: Promise<SlashCommand[]>;
  consumers: number;
}

export class ClaudeCommandCatalog implements ProviderCommandCatalog, ProviderVaultEntryRepository {
  private readonly activeProbes = new Set<ActiveCommandProbe>();
  private cacheGeneration = 0;
  private commandSnapshot: SlashCommand[] = [];
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private quiescenceDepth = 0;
  private probedCommands: SlashCommand[] | null = null;
  private sharedProbe: SharedCommandProbe | null = null;
  private transitionActive = false;

  constructor(
    private commandStorage: SlashCommandStorage,
    private skillStorage: SkillStorage,
    private probe?: CommandProbe,
  ) {}

  setCommandSnapshot(commands: SlashCommand[]): void {
    if (this.probesBlocked) return;
    this.invalidateProbeCache();
    this.commandSnapshot = commands.map(command => ({ ...command }));
  }

  async listDropdownEntries(context: ProviderCommandListContext): Promise<ProviderCommandEntry[]> {
    context.signal?.throwIfAborted();
    // The SDK remains the authority for which commands and skills are available.
    let commands = context.commandSnapshot;
    if (commands === undefined) {
      const allowCachedCommandSnapshot = context.allowCachedCommandSnapshot !== false;
      if (allowCachedCommandSnapshot && this.commandSnapshot.length > 0) {
        commands = this.commandSnapshot;
      } else {
        const probedCommands = await this.ensureProbed(context.signal);
        commands = allowCachedCommandSnapshot && this.commandSnapshot.length > 0
          ? this.commandSnapshot
          : probedCommands;
      }
    }
    // Older SDKs omit provenance, so retain the legacy filter for their runtime entries.
    // A native built-in wins a same-name collision even when another row is unmarked.
    const reportsNativeProvenance = commands.some(cmd => cmd.source === 'builtin');
    const hiddenNativeNames = new Set(commands
      .filter(cmd => cmd.source === 'builtin' && BUILTIN_HIDDEN_COMMANDS.has(cmd.name.toLowerCase()))
      .map(cmd => cmd.name.toLowerCase()));
    const visibleCommands = commands
      .filter(cmd => !hiddenNativeNames.has(cmd.name.toLowerCase())
        && (reportsNativeProvenance || cmd.source !== 'sdk' || !BUILTIN_HIDDEN_COMMANDS.has(cmd.name.toLowerCase())));
    if (!visibleCommands.some(command => command.source === 'sdk' && !command.kind && command.description?.trim())) {
      return visibleCommands.map(slashCommandToEntry);
    }

    // Match only SDK-advertised rows. The SDK can append a project-source
    // suffix to the description of a vault skill.
    const vaultSkills = new Map((await this.skillStorage.loadAll())
      .map(skill => [skill.name.toLowerCase(), skill.description?.trim()]));
    context.signal?.throwIfAborted();
    return visibleCommands.map(command => {
      const description = command.description?.trim();
      const vaultDescription = vaultSkills.get(command.name.toLowerCase());
      const isVaultSkill = command.source === 'sdk' && !command.kind && description
        && vaultDescription && (description === vaultDescription || description === `${vaultDescription} (project)`);
      return slashCommandToEntry(isVaultSkill ? { ...command, kind: 'skill' } : command);
    });
  }

  private async ensureProbed(signal?: AbortSignal): Promise<SlashCommand[]> {
    signal?.throwIfAborted();
    if (this.probesBlocked) return [];
    if (this.probedCommands) return this.probedCommands;
    if (!this.probe) return [];
    return await this.joinProbe(this.sharedProbe ?? this.startProbe(), signal);
  }

  private startProbe(): SharedCommandProbe {
    const controller = new AbortController();
    const result = this.runProbe(controller).finally(() => {
      if (this.sharedProbe === flight) this.sharedProbe = null;
    });
    const flight = { controller, result, consumers: 0 };
    this.sharedProbe = flight;
    return flight;
  }

  private async joinProbe(flight: SharedCommandProbe, signal?: AbortSignal): Promise<SlashCommand[]> {
    flight.consumers += 1;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      flight.consumers -= 1;
      if (flight.consumers === 0 && this.sharedProbe === flight) {
        this.sharedProbe = null;
        flight.controller.abort();
      }
    };

    let onAbort: (() => void) | undefined;
    try {
      if (!signal) return await flight.result;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          release();
          reject(toAbortError(signal, 'Claude Code command discovery aborted'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      const commands = await Promise.race([flight.result, aborted]);
      signal.throwIfAborted();
      return commands;
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      release();
    }
  }

  private async runProbe(controller: AbortController): Promise<SlashCommand[]> {
    const generation = this.cacheGeneration;
    let resolveCompletion!: () => void;
    const entry: ActiveCommandProbe = {
      completion: new Promise(resolve => { resolveCompletion = resolve; }),
      controller,
      resolveCompletion: () => resolveCompletion(),
    };
    this.activeProbes.add(entry);
    try {
      controller.signal.throwIfAborted();
      const commands = await this.probe?.(controller.signal) ?? [];
      controller.signal.throwIfAborted();
      if (this.disposed || generation !== this.cacheGeneration) return [];
      this.probedCommands = commands.map(command => ({ ...command }));
      return this.probedCommands;
    } catch (error) {
      if (this.disposed || generation !== this.cacheGeneration) return [];
      // Leave failures uncached so an explicit retry performs a fresh probe.
      throw error;
    } finally {
      this.activeProbes.delete(entry);
      entry.resolveCompletion();
    }
  }

  async listVaultEntries(signal?: AbortSignal): Promise<ProviderCommandEntry[]> {
    signal?.throwIfAborted();
    const commands = await this.commandStorage.loadAll();
    signal?.throwIfAborted();
    const skills = await this.skillStorage.loadAll();
    signal?.throwIfAborted();
    return [...commands, ...skills].map(command => slashCommandToEntry(command));
  }

  async saveVaultEntry(entry: ProviderCommandEntry): Promise<void> {
    const cmd = entryToSlashCommand(entry);
    if (entry.kind === 'skill') {
      await this.skillStorage.save(cmd);
    } else {
      await this.commandStorage.save(cmd);
    }
  }

  async deleteVaultEntry(entry: ProviderCommandEntry): Promise<void> {
    if (entry.kind === 'skill') {
      await this.skillStorage.delete(entry.id);
    } else {
      await this.commandStorage.delete(entry.id);
    }
  }

  getDropdownConfig(): ProviderCommandDropdownConfig {
    return {
      providerId: 'claude',
      triggerChars: ['/'],
      builtInPrefix: '/',
      skillPrefix: '/',
      commandPrefix: '/',
      discoveryTimeoutMs: CLAUDE_COMMAND_DISCOVERY_TIMEOUT_MS,
    };
  }

  async refresh(): Promise<void> {
    await this.quiesceForEnvironmentChange();
  }

  async quiesceForEnvironmentChange(): Promise<void> {
    this.quiescenceDepth += 1;
    try {
      await this.drainProbes();
    } finally {
      this.quiescenceDepth -= 1;
    }
  }

  async beginEnvironmentTransition(): Promise<void> {
    this.transitionActive = true;
    await this.drainProbes();
  }

  endEnvironmentTransition(): void {
    this.transitionActive = false;
  }

  private async drainProbes(): Promise<void> {
    this.invalidateProbeCache();
    this.commandSnapshot = [];
    await Promise.all([...this.activeProbes].map(entry => entry.completion));
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposePromise = this.quiesceForEnvironmentChange();
    return this.disposePromise;
  }

  private invalidateProbeCache(): void {
    this.cacheGeneration += 1;
    this.probedCommands = null;
    this.sharedProbe = null;
    for (const entry of this.activeProbes) {
      entry.controller.abort();
    }
  }

  private get probesBlocked(): boolean {
    return this.disposed || this.transitionActive || this.quiescenceDepth > 0;
  }
}
