import type { ChatMessage, ContentBlock, ToolCallInfo } from '@/core/types';

import type { Thread } from '../runtime/codexAppServerTypes';
import { CodexNotificationRouter } from '../runtime/CodexNotificationRouter';

/** Projects the app-server's read-only thread snapshot using the live item normalizer. */
export function mapCodexThreadTranscript(thread: Thread): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const turn of thread.turns) {
    const timestamp = thread.createdAt * 1_000;
    const tools = new Map<string, ToolCallInfo>();
    let assistant: ChatMessage | undefined;
    const append = (block: ContentBlock): ChatMessage => {
      if (!assistant) {
        assistant = {
          id: `${turn.id}:assistant:${messages.length}`,
          role: 'assistant', content: '', timestamp, contentBlocks: [], toolCalls: [],
        };
        messages.push(assistant);
      }
      assistant.contentBlocks!.push(block);
      return assistant;
    };
    const router = new CodexNotificationRouter(chunk => {
      switch (chunk.type) {
        case 'user_message_start':
          assistant = undefined;
          messages.push({
            id: chunk.itemId ?? `${turn.id}:user:${messages.length}`,
            role: 'user', timestamp, content: chunk.content,
          });
          break;
        case 'text':
          append({ type: 'text', content: chunk.content }).content += chunk.content;
          break;
        case 'thinking':
          append({ type: 'thinking', content: chunk.content });
          break;
        case 'tool_use': {
          const existing = tools.get(chunk.id);
          if (existing) {
            existing.name = chunk.name;
            existing.input = chunk.input;
            if (chunk.presentation) existing.presentation = chunk.presentation;
            if (chunk.providerPayload !== undefined) existing.providerPayload = chunk.providerPayload;
            break;
          }
          const tool: ToolCallInfo = {
            id: chunk.id,
            name: chunk.name,
            input: chunk.input,
            status: 'running',
            ...(chunk.presentation ? { presentation: chunk.presentation } : {}),
            providerPayload: chunk.providerPayload,
          };
          tools.set(chunk.id, tool);
          append({ type: 'tool_use', toolId: chunk.id }).toolCalls!.push(tool);
          break;
        }
        case 'tool_output': {
          const tool = tools.get(chunk.id);
          if (tool) {
            tool.result = chunk.replace ? chunk.content : (tool.result ?? '') + chunk.content;
            if (chunk.continuesInBackground) tool.continuesInBackground = true;
          }
          break;
        }
        case 'tool_result': {
          const tool = tools.get(chunk.id);
          if (!tool) break;
          tool.result = chunk.content;
          tool.status = chunk.isBlocked ? 'blocked' : chunk.isError ? 'error' : 'completed';
          if (chunk.exitCode !== undefined) tool.exitCode = chunk.exitCode;
          break;
        }
      }
    }, undefined, thread.cwd, true);

    for (const item of turn.items) {
      const method = 'status' in item && item.status === 'inProgress' ? 'item/started' : 'item/completed';
      router.handleNotification(method, { threadId: thread.id, turnId: turn.id, item });
    }
    if (turn.status !== 'inProgress') {
      router.handleNotification('turn/completed', { threadId: thread.id, turn });
    }
  }
  return messages;
}
