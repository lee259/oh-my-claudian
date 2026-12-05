import * as z from 'zod/v4';

import { isPickedComposerSkill } from '@/core/bootstrap/ComposerDraft';

import { createQueuedMessage, toQueuedChatTurn } from '../controllers/QueuedTurn';
import type { FollowUpItem } from '../state/FollowUpQueue';

const stringList = z.array(z.string()).optional();
const storedFollowUp = z.object({
  id: z.string().min(1),
  status: z.enum(['queued', 'uncertain']),
  content: z.string(),
  pickedSkills: z.array(z.unknown()).optional(),
  request: z.object({
    text: z.string(),
    currentNotePath: z.string().optional(),
    contextFiles: stringList,
    externalContextPaths: stringList,
    enabledMcpServers: stringList,
    editorSelection: z.object({
      notePath: z.string(),
      mode: z.enum(['selection', 'cursor', 'none']),
      selectedText: z.string().optional(),
      lineCount: z.number().optional(),
      startLine: z.number().optional(),
      cursorContext: z.object({
        beforeCursor: z.string(), afterCursor: z.string(),
        isInbetween: z.boolean(), line: z.number(), column: z.number(),
      }).optional(),
    }).nullish(),
    browserSelection: z.object({
      source: z.string(), selectedText: z.string(), title: z.string().optional(), url: z.string().optional(),
    }).nullish(),
    canvasSelection: z.object({ canvasPath: z.string(), nodeIds: z.array(z.string()) }).nullish(),
    images: z.array(z.object({
      id: z.string(), name: z.string(), data: z.string(),
      mediaType: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
      size: z.number().nonnegative(), source: z.enum(['file', 'paste', 'drop']),
      width: z.number().optional(), height: z.number().optional(),
    })).optional(),
  }),
});

export function snapshotFollowUps(items: readonly FollowUpItem[]): unknown[] {
  return items.filter(item => item.status !== 'accepted').map(item => {
    const { request } = toQueuedChatTurn(item.message);
    return {
      id: item.id,
      content: item.message.content,
      // An interrupted send or answer to an expired provider question requires review.
      status: item.status === 'queued' && !item.message.answeringQuestionId ? 'queued' : 'uncertain',
      pickedSkills: item.message.pickedSkills,
      request: {
        ...request,
        enabledMcpServers: request.enabledMcpServers ? [...request.enabledMcpServers] : undefined,
      },
    };
  });
}

export function restoreFollowUps(value: readonly unknown[]): FollowUpItem[] {
  const seen = new Set<string>();
  return z.array(storedFollowUp).parse(value).map(item => {
    if (seen.has(item.id)) throw new Error('Duplicate follow-up queue item');
    seen.add(item.id);
    const { enabledMcpServers, ...request } = item.request;
    const message = createQueuedMessage(item.content, {
      ...request, enabledMcpServers: enabledMcpServers ? new Set(enabledMcpServers) : undefined,
    });
    message.pickedSkills = item.pickedSkills?.filter(skill => isPickedComposerSkill(skill, item.content));
    return { id: item.id, message, status: item.status };
  });
}
