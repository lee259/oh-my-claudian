import type { ChatMessage } from '@/core/types';
import { buildAgentHandoff } from '@/features/chat/controllers/SessionHandoff';

describe('manual agent handoff', () => {
  const user: ChatMessage = {
    id: 'u', role: 'user', timestamp: 1, content: 'private expanded command', displayContent: 'Review notes',
    executionInput: { schemaVersion: 1, canonicalText: 'private raw instruction', context: {
      currentNote: { path: 'Atlas.md' }, contextFiles: ['Atlas.md', '/private/token', '../outside.md'],
    } },
  };

  it('previews displayed text, current quotes and vault links without provider or tool data', () => {
    const messages: ChatMessage[] = [
      user,
      { id: 'a', role: 'assistant', timestamp: 2, content: 'private fallback', contentBlocks: [
        { type: 'thinking', content: 'private reasoning' },
        { type: 'tool_use', toolId: 'private id' },
        { type: 'text', content: 'Public conclusion' },
      ] },
      { ...user, displayContent: 'private continuation', isProviderContinuation: true },
      { id: 'b', role: 'assistant', timestamp: 3, content: 'private task', isAutomaticResponse: true },
      { id: 'c', role: 'assistant', timestamp: 4, content: 'private partial', isInterrupt: true },
    ];
    const text = buildAgentHandoff(messages, 'chat', [
      { id: 'q', text: 'Selected paragraph', source: { conversationId: 'chat', messageId: 'a' } },
      { id: 'x', text: 'private quote', source: { conversationId: 'elsewhere', messageId: 'a' } },
    ]);
    expect(text).toContain('Review notes');
    expect(text).toContain('Public conclusion');
    expect(text).toContain('Selected paragraph');
    expect(text?.match(/\[\[Atlas.md\]\]/g)).toHaveLength(1);
    expect(text).not.toMatch(/private|outside/);
  });

  it('keeps the original request and only five recent excerpts', () => {
    const replies = Array.from({ length: 8 }, (_, index) => ({
      role: 'assistant' as const, id: String(index), timestamp: index, content: 'Reply ' + index + 'x'.repeat(5000),
    }));
    const text = buildAgentHandoff([user, ...replies], 'chat', []);
    expect(text).toContain('Review notes');
    expect(text).not.toContain('Reply 2');
    expect(text).toContain('Reply 3');
    expect(text).toContain('Reply 7');
    expect(text!.length).toBeLessThan(4000);
    expect(buildAgentHandoff([], 'chat', [])).toBeNull();
  });
});
