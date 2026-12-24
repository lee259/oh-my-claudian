import type { ChatMessage } from '@/core/types';
import { findRewindContext } from '@/features/chat/rewind';

describe('findRewindContext', () => {
  it('finds the nearest previous assistant UUID and detects a following response UUID', () => {
    const messages: ChatMessage[] = [
      { id: 'a0', role: 'assistant', content: 'no uuid', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 2, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 3, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: 'no uuid', timestamp: 4 },
      { id: 'a3', role: 'assistant', content: 'resp', timestamp: 5, assistantMessageId: 'resp-a' },
    ];

    const ctx = findRewindContext(messages, 2);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(true);
  });

  it('does not treat assistants after the next user message as a response', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: 'no uuid', timestamp: 3 },
      { id: 'u2', role: 'user', content: 'next user', timestamp: 4, userMessageId: 'user-u2' },
      { id: 'a3', role: 'assistant', content: 'later resp', timestamp: 5, assistantMessageId: 'resp-a' },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(false);
  });

  it('returns prevAssistantUuid as undefined when no prior assistant UUID exists', () => {
    const messages: ChatMessage[] = [
      { id: 'u1', role: 'user', content: 'user', timestamp: 1, userMessageId: 'user-u' },
      { id: 'a1', role: 'assistant', content: 'resp', timestamp: 2, assistantMessageId: 'resp-a' },
    ];

    const ctx = findRewindContext(messages, 0);
    expect(ctx.prevAssistantUuid).toBeUndefined();
    expect(ctx.hasResponse).toBe(true);
  });

  it('returns hasResponse as false when no following assistant UUID exists', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'prev-a' },
      { id: 'u1', role: 'user', content: 'user', timestamp: 2, userMessageId: 'user-u' },
      { id: 'a2', role: 'assistant', content: 'no uuid', timestamp: 3 },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('prev-a');
    expect(ctx.hasResponse).toBe(false);
  });

  it('keeps a prompt without a response ineligible after an automatic reply is interrupted', () => {
    const messages: ChatMessage[] = [
      { id: 'prompt', role: 'user', content: 'user', timestamp: 1, userMessageId: 'native-prompt' },
      { id: 'wake', role: 'assistant', content: '', timestamp: 2, isInterrupt: true, isAutomaticResponse: true },
    ];

    expect(findRewindContext(messages, 0).hasResponse).toBe(false);
  });

  it('keeps a prompt with a failed reply rewindable even without a native assistant checkpoint', () => {
    const messages: ChatMessage[] = [
      { id: 'a1', role: 'assistant', content: 'prev', timestamp: 1, assistantMessageId: 'turn-1' },
      { id: 'u2', role: 'user', content: 'retry', timestamp: 2, userMessageId: 'user-2' },
      { id: 'a2', role: 'assistant', content: 'Error: failed', timestamp: 3, turnId: 'turn-2' },
    ];

    const ctx = findRewindContext(messages, 1);
    expect(ctx.prevAssistantUuid).toBe('turn-1');
    expect(ctx.hasResponse).toBe(true);
  });
});

