import type { ChatMessage } from '../../core/types';

export interface RewindContext {
  prevAssistantUuid: string | undefined;
  hasResponse: boolean;
}

/**
 * Finds the previous assistant UUID and identifies responses to the selected prompt,
 * including interrupted or failed turns that ended before a native reply ID arrived.
 */
export function findRewindContext(messages: ChatMessage[], userIndex: number): RewindContext {
  let prevAssistantUuid: string | undefined;
  for (let i = userIndex - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && messages[i].assistantMessageId) {
      prevAssistantUuid = messages[i].assistantMessageId;
      break;
    }
  }

  let hasResponse = false;
  for (let i = userIndex + 1; i < messages.length; i++) {
    const message = messages[i];
    if (message.role === 'user') {
      // Native history can replay the interruption as a user-role marker.
      hasResponse = message.isInterrupt === true;
      break;
    }
    if (message.role === 'assistant' && (
      message.assistantMessageId
      || (!message.isAutomaticResponse && (message.isInterrupt || Boolean(message.turnId)))
    )) {
      hasResponse = true;
      break;
    }
  }

  return { prevAssistantUuid, hasResponse };
}
