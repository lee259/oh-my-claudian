export const SIDE_CHAT_COMMANDS = ['btw', 'side'] as const;

/** A bare command opens a draft; an explicit question goes to the new conversation. */
export function parseSideChatCommand(draft: string): string | null {
  const match = draft.trim().match(/^\/(?:btw|side)(?:\s+([\s\S]*))?$/i);
  return match ? match[1] ?? '' : null;
}
