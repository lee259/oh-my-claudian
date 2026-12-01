import { type ComposerDraft, isPickedComposerSkill, type PickedComposerSkill } from '@/core/bootstrap/ComposerDraft';

import type { QueuedMessage } from '../state/types';
import { createQueuedMessage } from './QueuedTurn';

/** Restores an unsent message ahead of the current draft without trimming user text. */
export function mergeComposerDraftContent(restored: string, current: string): string {
  if (!current.trim()) return restored;
  if (!restored.trim()) return current;
  const separator = restored.endsWith('\n\n') ? '' : restored.endsWith('\n') ? '\n' : '\n\n';
  return restored + separator + current;
}

/** Align skill positions when a draft is trimmed or a context prefix is added. */
export function alignPickedSkills(draft: ComposerDraft, text: string): readonly PickedComposerSkill[] {
  if (draft.pickedSkills.length === 0) return [];
  const trimmed = draft.text.trim();
  const start = text === draft.text ? 0 : text.lastIndexOf(trimmed) - (draft.text.length - draft.text.trimStart().length);
  if (text !== draft.text && !text.endsWith(trimmed)) return [];
  return draft.pickedSkills.map(skill => ({ ...skill, from: skill.from + start, to: skill.to + start }))
    .filter(skill => isPickedComposerSkill(skill, text));
}

export function captureComposerDraft(
  content: string,
  images: QueuedMessage['images'],
): QueuedMessage | null {
  if (!content.trim() && !images?.length) return null;
  return createQueuedMessage(content, { images, text: content });
}
