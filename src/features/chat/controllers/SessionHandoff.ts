import { type ChatMessage, isCanonicalUserMessage } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { extractUserDisplayContent } from '../../../utils/context';
import type { ChatTurnRequest } from '../state/types';

function userText(message: ChatMessage): string {
  return (message.executionInput?.canonicalText ?? message.displayContent
    ?? extractUserDisplayContent(message.content) ?? message.content).trim();
}

function excerpt(text: string, limit: number): string {
  const clipped = text.length > limit ? text.slice(0, limit).trimEnd() + '…' : text;
  return clipped.replace(/(^|\n)/g, '$1> ');
}

/** Uses visible history and vault links without copying tool payloads or attachments. */
export function buildSessionHandoff(
  messages: readonly ChatMessage[],
  request: ChatTurnRequest,
  displayContent: string,
  accepted: boolean,
): string | null {
  const original = messages.find(message => isCanonicalUserMessage(message) && userText(message));
  if (!original) return null;

  const recent: { message: ChatMessage; text: string }[] = [];
  for (let index = messages.length - 1; index >= 0 && recent.length < 5; index--) {
    const message = messages[index];
    if (message === original || message.isInterrupt || message.isRebuiltContext) continue;
    const content = isCanonicalUserMessage(message) ? userText(message)
      : message.role === 'assistant' ? message.content.trim() : '';
    if (content) recent.unshift({ message, text: content });
  }

  const notes = new Set<string>();
  const addNote = (path: string | undefined) => {
    if (path && notes.size < 10 && path.length <= 220
      && !/^([/~]|[a-z][a-z\d+.-]*:)/i.test(path)
      && !/[\\\r\n[\]|]/.test(path) && !path.split('/').includes('..')) {
      notes.add(path);
    }
  };
  addNote(request.currentNotePath);
  addNote(request.editorSelection?.notePath);
  for (const path of request.contextFiles ?? []) addNote(path);
  for (const message of [original, ...recent.map(entry => entry.message)]) {
    const context = message.executionInput?.context;
    addNote(context?.currentNote?.path ?? message.currentNote);
    addNote(context?.editorSelection?.notePath);
    for (const path of context?.contextFiles ?? []) addNote(path);
  }

  const sections = [t('chat.handoff.instruction'), `## ${t('chat.handoff.original')}\n${excerpt(userText(original), 1600)}`];
  if (recent.length) {
    const conversation = recent.map(({ message, text }) => (
      `### ${message.role === 'user' ? t('chat.handoff.user') : t('chat.handoff.assistant')}\n${excerpt(text, 700)}`
    )).join('\n\n');
    sections.push(`## ${t('chat.handoff.recent')}\n${conversation}`);
  }
  const latest = displayContent.trim();
  if (latest) {
    const status = accepted ? t('chat.handoff.lastUncertain') : t('chat.handoff.lastUnsent');
    sections.push(`## ${status}\n${excerpt(latest, 1600)}`);
  }
  if (notes.size) sections.push(`## ${t('chat.handoff.notes')}\n${[...notes].map(path => `- [[${path}]]`).join('\n')}`);
  return sections.join('\n\n');
}
