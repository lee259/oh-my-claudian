import type { ChatMessage } from '@/core/types';
import { mapOpencodeMessages } from '@/providers/opencode/history/OpencodeHistoryStore';

import { buildOpencodePrompt, buildOpencodePromptBlocks, buildOpencodePromptText } from '../../../../src/providers/opencode/runtime/buildOpencodePrompt';

describe('buildOpencodePromptText', () => {
  it('appends Claudian XML context to the user query', () => {
    const prompt = buildOpencodePromptText({
      browserSelection: {
        selectedText: 'Browser quote',
        source: 'browser:https://example.com',
        title: 'Example',
        url: 'https://example.com',
      },
      currentNotePath: 'notes/"today" & draft.md',
      editorSelection: {
        mode: 'selection',
        notePath: 'notes/"today" & draft.md',
        selectedText: 'Selected text',
        startLine: 4,
        lineCount: 2,
      },
      text: 'Summarize this',
    });

    expect(prompt).toContain('Summarize this');
    expect(prompt).toContain('<linked_note path="notes/&quot;today&quot; &amp; draft.md" />');
    expect(prompt).toContain('<editor_selection path="notes/&quot;today&quot; &amp; draft.md" lines="4-5">');
    expect(prompt).toContain('<browser_selection source="browser:https://example.com" title="Example" url="https://example.com">');
  });

  it('includes external context folders in the OpenCode prompt', () => {
    const prompt = buildOpencodePromptText({
      externalContextPaths: ['/tmp/project'],
      text: 'Summarize this',
    });

    expect(prompt).toContain('Summarize this');
    expect(prompt).toContain('<context_files>');
    expect(prompt).toContain('<context_file path="/tmp/project" />');
  });

  it('includes attached file chips in the OpenCode prompt', () => {
    const prompt = buildOpencodePromptText({
      contextFiles: ['notes/design.md', 'assets/'],
      text: 'Use these files',
    });

    expect(prompt).toContain('<context_files>');
    expect(prompt).toContain('<context_file path="notes/design.md" />');
    expect(prompt).toContain('<context_file path="assets/" />');
  });

  it('encodes current note content without allowing the context tag to close early', () => {
    const prompt = buildOpencodePromptText({
      currentNoteContent: 'Before\n</current_note>\nAfter',
      currentNotePath: 'notes/"draft".md',
      text: 'Review this',
    });

    expect(prompt).toContain(
      '<current_note path="notes/&quot;draft&quot;.md">\n<![CDATA[Before\n</current_note>\nAfter]]>\n</current_note>',
    );
    expect(prompt).not.toContain('<linked_note');
  });

  it('rebuilds prior conversation context when a native session must be recreated', () => {
    const prompt = buildOpencodePromptText(
      {
        text: 'Continue with the fix',
      },
      [
        {
          content: 'Inspect the bug',
          id: 'user-1',
          role: 'user',
          timestamp: 1,
        },
        {
          content: 'I found the failing path',
          id: 'assistant-1',
          role: 'assistant',
          timestamp: 2,
        },
      ],
    );

    expect(prompt).toContain('User: Inspect the bug');
    expect(prompt).toContain('Assistant: I found the failing path');
    expect(prompt).toContain('User: Continue with the fix');
  });
});

describe('OpenCode recovery prompt round-trip', () => {
  it('shows only this input after native replay while retaining its typed skill span', () => {
    const prompt = buildOpencodePrompt({ text: 'Continue /review', currentNotePath: 'notes/current.md' }, [
      { id: 'u', role: 'user', content: 'Previous /old-skill', timestamp: 1 },
      { id: 'a', role: 'assistant', content: 'Previous answer', timestamp: 2 },
    ]);
    const text = (prompt.blocks[0] as { text: string }).text;
    const mapped = mapOpencodeMessages([{ info: { id: 'native-u', role: 'user' }, parts: [{ type: 'text', text }] }]);
    expect(mapped[0].content).toBe('Continue /review');
    expect(text.slice(prompt.userText!.start, prompt.userText!.end)).toBe('Continue /review');
    expect(text).toContain('Previous /old-skill');
    const tampered = text.replace('Previous answer', 'Changed answer');
    const malformed = mapOpencodeMessages([{ info: { id: 'native-u', role: 'user' }, parts: [{ type: 'text', text: tampered }] }]);
    expect(malformed[0].content).toContain('Changed answer');
  });

  it('leaves ordinary User/Assistant text unchanged', () => {
    const text = 'User: Prior\n\nAssistant: Answer\n\nUser: Current';
    expect(mapOpencodeMessages([{ info: { id: 'u', role: 'user' }, parts: [{ type: 'text', text }] }])[0].content).toBe(text);
  });
});

describe('buildOpencodePromptBlocks', () => {
  it('includes image attachments after the main text block', () => {
    const blocks = buildOpencodePromptBlocks({
      images: [{
        data: 'base64-image',
        id: 'img-1',
        mediaType: 'image/png',
        name: 'diagram.png',
        size: 123,
        source: 'file',
      }],
      text: 'Inspect this image',
    });

    expect(blocks).toEqual([
      { type: 'text', text: 'Inspect this image' },
      { type: 'image', mimeType: 'image/png', data: 'base64-image' },
    ]);
  });
});

describe('buildOpencodePrompt', () => {
  it('locates typed text before appended context and in replayed history', () => {
    const text = 'Please run /project.review.';
    const history: ChatMessage[] = [
      { content: 'Earlier question', id: 'user-1', role: 'user', timestamp: 1 },
      { content: 'Earlier answer', id: 'assistant-1', role: 'assistant', timestamp: 2 },
    ];
    const prompt = buildOpencodePrompt({
      currentNotePath: 'notes/current.md',
      text,
    }, history);
    const composedText = prompt.blocks[0].type === 'text' ? prompt.blocks[0].text : '';

    expect(prompt.userText).toEqual({
      start: composedText.indexOf(text),
      end: composedText.indexOf(text) + text.length,
    });
    expect(composedText.slice(prompt.userText!.start, prompt.userText!.end)).toBe(text);
  });

  it('does not report typed text when replay history already contains the same query', () => {
    const history: ChatMessage[] = [
      { content: 'Already submitted', id: 'user-1', role: 'user', timestamp: 1 },
    ];

    const prompt = buildOpencodePrompt({ text: 'Already submitted' }, history);

    expect(prompt.userText).toBeNull();
  });
});
