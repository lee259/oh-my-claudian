import { t } from '@/i18n/i18n';

/**
 * Oh My Claudian - Built-in slash commands
 *
 * System commands that perform actions (not prompt expansions).
 * These are handled separately from user-defined slash commands.
 */
import { ProviderRegistry } from '../providers/ProviderRegistry';
import type { ProviderCapabilities, ProviderId } from '../providers/types';

export type BuiltInCommandAction = 'clear' | 'add-dir' | 'resume' | 'fork' | 'fast' | 'approve';
type BuiltInCommandCapability = 'supportsNativeHistory' | 'supportsFork';
type RoutingCapability = 'supportsFastCommand' | 'supportsApprovalCommand';
type BuiltInCommandCapabilityContext =
  Pick<ProviderCapabilities, BuiltInCommandCapability>
  & Partial<Pick<ProviderCapabilities, 'providerId' | RoutingCapability>>;
type BuiltInCommandSupportContext = ProviderId | BuiltInCommandCapabilityContext;

export interface BuiltInCommand {
  name: string;
  aliases?: string[];
  description: string;
  action: BuiltInCommandAction;
  /** Whether this command accepts arguments. */
  hasArgs?: boolean;
  /** Hint for arguments shown in dropdown (e.g., "path"). */
  argumentHint?: string;
  /** When set, provider capabilities must expose this feature. */
  requiredCapability?: BuiltInCommandCapability;
  /** Without this capability the slash command belongs to the provider, even at parse time. */
  routingCapability?: RoutingCapability;
}

export interface BuiltInCommandResult {
  command: BuiltInCommand;
  /** Arguments passed to the command (trimmed, after command name). */
  args: string;
}

export const BUILT_IN_COMMANDS: BuiltInCommand[] = [
  {
    name: 'clear',
    aliases: ['new'],
    get description() { return t('chat.commands.clear'); },
    action: 'clear',
  },
  {
    name: 'add-dir',
    get description() { return t('chat.commands.addDir'); },
    action: 'add-dir',
    hasArgs: true,
    argumentHint: '[path/to/directory]',
  },
  {
    name: 'resume',
    get description() { return t('chat.commands.resume'); },
    action: 'resume',
    requiredCapability: 'supportsNativeHistory',
  },
  {
    name: 'fork',
    get description() { return t('chat.commands.fork'); },
    action: 'fork',
    requiredCapability: 'supportsFork',
  },
  {
    name: 'fast',
    get description() { return t('chat.commands.fast'); },
    action: 'fast',
    routingCapability: 'supportsFastCommand',
  },
  {
    name: 'approve',
    get description() { return t('chat.approval.review.chooseRetry'); },
    action: 'approve',
    routingCapability: 'supportsApprovalCommand',
  },
];

/** Map of command names/aliases to their definitions. */
const commandMap = new Map<string, BuiltInCommand>();

for (const cmd of BUILT_IN_COMMANDS) {
  commandMap.set(cmd.name.toLowerCase(), cmd);
  if (cmd.aliases) {
    for (const alias of cmd.aliases) {
      commandMap.set(alias.toLowerCase(), cmd);
    }
  }
}

function resolveCapabilities(
  context: BuiltInCommandSupportContext,
): BuiltInCommandCapabilityContext | null {
  if (typeof context !== 'string') {
    return context;
  }

  try {
    return ProviderRegistry.getCapabilities(context);
  } catch {
    return null;
  }
}

function isBuiltInCommandProviderSupported(
  command: BuiltInCommand,
  context?: BuiltInCommandSupportContext,
): boolean {
  const key = command.routingCapability;
  if (!key || !context) return true;
  if (typeof context !== 'string' && context[key] !== undefined) return context[key];
  const id = typeof context === 'string' ? context : context.providerId;
  return id !== undefined && resolveCapabilities(id)?.[key] === true;
}

export function isBuiltInCommandSupported(
  command: BuiltInCommand,
  context?: BuiltInCommandSupportContext,
): boolean {
  if (!context) {
    return true;
  }

  if (!isBuiltInCommandProviderSupported(command, context)) {
    return false;
  }

  if (!command.requiredCapability) {
    return true;
  }

  const capabilities = resolveCapabilities(context);
  return capabilities ? capabilities[command.requiredCapability] : false;
}

/**
 * Checks if input is a built-in command.
 * Provider-scoped commands are left to other providers' command handling.
 * Returns the command and arguments if found, null otherwise.
 */
export function detectBuiltInCommand(
  input: string,
  context?: BuiltInCommandSupportContext,
): BuiltInCommandResult | null {
  const trimmed = input.trim();
  if (/[\r\n\u2028\u2029]/.test(trimmed)) return null;
  if (!trimmed.startsWith('/')) return null;

  // Extract command name (first word after /)
  const match = trimmed.match(/^\/([a-zA-Z0-9_-]+)(?:\s(.*))?$/);
  if (!match) return null;

  const cmdName = match[1].toLowerCase();
  const command = commandMap.get(cmdName);
  if (!command) return null;
  if (!isBuiltInCommandProviderSupported(command, context)) return null;

  const args = (match[2] || '').trim();

  return { command, args };
}

/**
 * Gets built-in commands for dropdown display.
 * When providerId is given, excludes commands restricted to other providers.
 */
export function getBuiltInCommandsForDropdown(context?: BuiltInCommandSupportContext): Array<{
  id: string;
  name: string;
  description: string;
  content: string;
  argumentHint?: string;
}> {
  return BUILT_IN_COMMANDS
    .filter((cmd) => isBuiltInCommandSupported(cmd, context))
    .map((cmd) => ({
      id: `builtin:${cmd.name}`,
      name: cmd.name,
      description: cmd.description,
      content: '', // Built-in commands don't have prompt content
      argumentHint: cmd.argumentHint,
    }));
}
