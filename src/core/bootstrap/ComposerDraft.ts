import type { ProviderId } from '../providers/types';

export interface PickedComposerSkill {
  providerId: ProviderId;
  id: string;
  token: string;
  from: number;
  to: number;
}

export interface ComposerDraftQuoteSource {
  conversationId: string | null;
  messageId: string;
}

export interface ComposerDraftNoteSource {
  path: string;
  line?: number;
}

export interface ComposerDraftQuote {
  id: string;
  text: string;
  comment?: string;
  source?: ComposerDraftQuoteSource;
  noteSource?: ComposerDraftNoteSource;
}

export interface ComposerDraftContext {
  quotedMessages?: readonly ComposerDraftQuote[];
  attachedFiles?: readonly string[];
}

export interface ComposerDraft {
  text: string;
  pickedSkills: readonly PickedComposerSkill[];
  quotedMessages?: readonly ComposerDraftQuote[];
  attachedFiles?: readonly string[];
}

export function isComposerDraftQuote(value: unknown): value is ComposerDraftQuote {
  if (!value || typeof value !== 'object') return false;
  const quote = value as Partial<ComposerDraftQuote>;
  if (typeof quote.id !== 'string' || !quote.id || typeof quote.text !== 'string' || !quote.text) {
    return false;
  }
  if (quote.comment !== undefined && typeof quote.comment !== 'string') {
    return false;
  }
  if (quote.source !== undefined) {
    if (!quote.source || typeof quote.source !== 'object') return false;
    const { conversationId, messageId } = quote.source;
    if ((conversationId !== null && typeof conversationId !== 'string')
      || typeof messageId !== 'string' || !messageId) {
      return false;
    }
  }
  if (quote.noteSource !== undefined) {
    if (!quote.noteSource || typeof quote.noteSource !== 'object') return false;
    const { path, line } = quote.noteSource;
    if (typeof path !== 'string' || !path || (line !== undefined && typeof line !== 'number')) {
      return false;
    }
  }
  return true;
}

export function isPickedComposerSkill(value: unknown, text: string): value is PickedComposerSkill {
  if (!value || typeof value !== 'object') return false;
  const skill = value as Partial<PickedComposerSkill>;
  return typeof skill.providerId === 'string' && typeof skill.id === 'string'
    && typeof skill.token === 'string' && /^[/$]\S+$/u.test(skill.token)
    && typeof skill.from === 'number' && Number.isInteger(skill.from) && skill.from >= 0
    && typeof skill.to === 'number' && skill.to === skill.from + skill.token.length && skill.to <= text.length
    && text.slice(skill.from, skill.to) === skill.token
    && (skill.from === 0 || /\s/u.test(text[skill.from - 1]))
    && (skill.to === text.length || /\s/u.test(text[skill.to]));
}
