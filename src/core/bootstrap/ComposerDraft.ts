import type { ProviderId } from '../providers/types';

export interface PickedComposerSkill {
  providerId: ProviderId;
  id: string;
  token: string;
  from: number;
  to: number;
}

export interface ComposerDraft {
  text: string;
  pickedSkills: readonly PickedComposerSkill[];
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
