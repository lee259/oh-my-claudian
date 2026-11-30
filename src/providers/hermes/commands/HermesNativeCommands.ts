/** Commands whose headless ACP behavior fits Claudian's session model. */
export const HERMES_SUPPORTED_COMMANDS: ReadonlySet<string> = new Set(['help', 'tools', 'context', 'version']);
const HERMES_OTHER_NATIVE_COMMANDS = new Set(['model', 'reset', 'steer', 'queue', 'compact']);

function commandName(text: string): string | undefined {
  return /^\/([A-Za-z][\w-]*)(?:\s|$)/u.exec(text)?.[1].toLowerCase();
}

export function isSupportedHermesCommand(text: string): boolean {
  const name = commandName(text);
  return !!name && (HERMES_SUPPORTED_COMMANDS.has(name) || name === 'compact');
}

export function isKnownHermesNativeCommand(text: string): boolean {
  const name = commandName(text);
  return !!name && (HERMES_SUPPORTED_COMMANDS.has(name) || HERMES_OTHER_NATIVE_COMMANDS.has(name));
}
