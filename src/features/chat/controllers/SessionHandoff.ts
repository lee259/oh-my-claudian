import { type ChatMessage, isCanonicalUserMessage } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { extractUserDisplayContent } from '../../../utils/context';
import type { ChatTurnRequest, QuotedMessage } from '../state/types';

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
  return composeHandoff(messages, { kind: 'recovery', request, displayContent, accepted });
}

/** Manual transfers include only visible excerpts, never expanded commands or native continuation payloads. */
export function buildAgentHandoff(
  messages: readonly ChatMessage[],
  conversationId: string | null,
  quotes: readonly QuotedMessage[],
): string | null {
  const selected = quotes.filter(quote => quote.source?.conversationId === conversationId && quote.text.trim())
    .slice(-5).map(quote => excerpt(quote.text, 1200));
  return composeHandoff(messages, { kind: 'manual', selected });
}

function composeHandoff(
  messages: readonly ChatMessage[],
  options: { kind: 'manual'; selected: string[] }
    | { kind: 'recovery'; request: ChatTurnRequest; displayContent: string; accepted: boolean },
): string | null {
  const manual = options.kind === 'manual';
  const prompt = (message: ChatMessage) => manual
    ? (message.displayContent ?? extractUserDisplayContent(message.content) ?? message.content).trim()
    : userText(message);
  const original = messages.find(message => isCanonicalUserMessage(message) && prompt(message));
  if (!original) return null;

  const recent: { message: ChatMessage; text: string }[] = [];
  for (let index = messages.length - 1; index >= 0 && recent.length < 5; index--) {
    const message = messages[index];
    if (message === original || message.isInterrupt || message.isRebuiltContext) continue;
    if (manual && (message.isAutomaticResponse || message.isProviderContinuation)) continue;
    let content = '';
    if (isCanonicalUserMessage(message)) content = prompt(message);
    else if (message.role === 'assistant') {
      content = manual && message.contentBlocks?.length
        ? message.contentBlocks.flatMap(block => block.type === 'text' ? [block.content] : []).join('\n').trim()
        : message.content.trim();
    }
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
  if (options.kind === 'recovery') {
    addNote(options.request.currentNotePath);
    addNote(options.request.editorSelection?.notePath);
    for (const path of options.request.contextFiles ?? []) addNote(path);
  }
  for (const message of [original, ...recent.map(entry => entry.message)]) {
    const context = message.executionInput?.context;
    addNote(context?.currentNote?.path ?? message.currentNote);
    addNote(context?.editorSelection?.notePath);
    for (const path of context?.contextFiles ?? []) addNote(path);
  }

  const sections = [t('chat.handoff.instruction'), `## ${t('chat.handoff.original')}\n${excerpt(prompt(original), 1600)}`];
  if (manual && options.selected.length) {
    sections.push(`## ${t('chat.handoff.selected')}\n${options.selected.join('\n\n')}`);
  }
  if (recent.length) {
    const conversation = recent.map(({ message, text }) => (
      `### ${message.role === 'user' ? t('chat.handoff.user') : t('chat.handoff.assistant')}\n${excerpt(text, 700)}`
    )).join('\n\n');
    sections.push(`## ${t('chat.handoff.recent')}\n${conversation}`);
  }
  if (options.kind === 'recovery' && options.displayContent.trim()) {
    const latest = options.displayContent.trim();
    const status = options.accepted ? t('chat.handoff.lastUncertain') : t('chat.handoff.lastUnsent');
    sections.push(`## ${status}\n${excerpt(latest, 1600)}`);
  }
  if (notes.size) sections.push(`## ${t('chat.handoff.notes')}\n${[...notes].map(path => `- [[${path}]]`).join('\n')}`);
  return sections.join('\n\n');
}
