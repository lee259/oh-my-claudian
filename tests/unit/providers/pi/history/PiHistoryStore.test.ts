import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import {
  createPiForkSessionFile,
  findPiReplyCheckpointId,
  getPiTurnStats,
  hasPiSessionEntry,
  parsePiSessionContent,
  parsePiSessionEntries,
  parsePiSessionModel,
  type PiSessionEntry,
  resolvePiActivePath,
  resolvePiEntryPath,
  rollbackCreatedPiForkSessionFile,
} from '@/providers/pi/history/PiHistoryStore';

describe('PiHistoryStore', () => {
  it('finds a recent checkpoint without parsing an earlier reference to the same id', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-recent-'));
    const file = path.join(dir, 'history.jsonl');
    try {
      const reference = JSON.stringify({ id: 'old', parentId: 'checkpoint' });
      const padding = JSON.stringify({ id: 'middle', text: '笔记'.repeat(20000) });
      await fs.writeFile(file, [reference, padding, '{"id":"checkpoint"}', '{"unfinished":'].join('\r\n'));
      const parse = jest.spyOn(JSON, 'parse');
      try {
        expect(await hasPiSessionEntry(file, 'checkpoint')).toBe(true);
        expect(parse).not.toHaveBeenCalledWith(reference);
      } finally {
        parse.mockRestore();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('retains earlier and boundary-spanning checkpoints and streams compressed history', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-checkpoints-'));
    const file = path.join(dir, 'history.jsonl');
    try {
      const history = [
        '{"id":"early"}',
        JSON.stringify({ id: 'oversized', content: 'a'.repeat(100000) }),
        '{"id":"tar\\u0067et-42"}',
        '{"type":"session","id":"header"}',
      ].join('\n');
      await fs.writeFile(file, history);
      await fs.writeFile(file + '.zst', zstdCompressSync(history));
      for (const source of [file, file + '.zst']) {
        expect(await hasPiSessionEntry(source, 'target-42')).toBe(true);
        expect(await hasPiSessionEntry(source, 'early')).toBe(true);
        expect(await hasPiSessionEntry(source, 'oversized')).toBe(true);
        expect(await hasPiSessionEntry(source, 'header')).toBe(false);
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not accept a JSON-shaped fragment at the start of the tail window', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fragment-'));
    const file = path.join(dir, 'history.jsonl');
    try {
      const fragment = '{"id":"false-match"}\n{"id":"valid"}'.padEnd(64 * 1024);
      await fs.writeFile(file, 'truncated:' + fragment);
      expect(await hasPiSessionEntry(file, 'false-match')).toBe(false);
      expect(await hasPiSessionEntry(file, 'valid')).toBe(true);
      await fs.writeFile(file, JSON.stringify({ id: 'single', text: 'a'.repeat(100000) }));
      expect(await hasPiSessionEntry(file, 'single')).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('skips parsing unrelated rows while verifying the actual checkpoint id', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-lookup-'));
    const file = path.join(dir, 'history.jsonl');
    const id = 'target-42';
    try {
      const lines = Array.from({ length: 5000 }, (_, i) => JSON.stringify({
        type: 'message', id: `row-${i}`, message: { role: 'assistant', content: 'Other reply' },
      }));
      lines.push(JSON.stringify({ type: 'session', id }), JSON.stringify({ id: 'other', parentId: id }));
      await fs.writeFile(file, lines.join('\n'));
      const parse = jest.spyOn(JSON, 'parse');
      try {
        expect(await hasPiSessionEntry(file, id)).toBe(false);
        expect(parse.mock.calls.filter(([line]) => line.includes('"id":"row-'))).toHaveLength(0);
      } finally {
        parse.mockRestore();
      }
      await fs.appendFile(file, '\n' + JSON.stringify({ type: 'message', id }));
      expect(await hasPiSessionEntry(file, id)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('matches Unicode escapes and ids requiring JSON escaping', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-escaped-id-'));
    const file = path.join(dir, 'history.jsonl');
    try {
      await fs.writeFile(file, ['{"id":"tar\\u0067et-42"}', JSON.stringify({ id: 'a"b' })].join('\n'));
      expect(await hasPiSessionEntry(file, 'target-42')).toBe(true);
      expect(await hasPiSessionEntry(file, 'a"b')).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('retains a hidden notification inside an active tool continuation', () => {
    const content = [
      { id: 'u', type: 'message', timestamp: 1_000, message: { role: 'user', content: 'Work' } },
      { id: 'a', parentId: 'u', type: 'message', timestamp: 2_000,
        message: { role: 'assistant', stopReason: 'toolUse', usage: { output: 10 }, content: 'Working' } },
      { id: 'trigger', parentId: 'a', type: 'custom_message', display: false, content: 'Notification', timestamp: 3_000 },
      { id: 'result', parentId: 'trigger', type: 'message', timestamp: 4_000,
        message: { role: 'toolResult', content: [] } },
      { id: 'final', parentId: 'result', type: 'message', timestamp: 6_000,
        message: { role: 'assistant', stopReason: 'stop', usage: { output: 5 }, content: 'Done' } },
    ].map(entry => JSON.stringify(entry)).join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages.map(message => message.content)).toEqual(['Work', 'WorkingDone']);
    expect(messages[1]).toMatchObject({
      id: 'a', assistantMessageId: 'final', durationSeconds: 5,
      turnStats: { outputTokens: 15, durationMs: 5_000 },
    });
    expect(getPiTurnStats(parsePiSessionEntries(content).entries, 'final')).toEqual({
      outputTokens: 15, durationMs: 5_000,
    });
  });

  it.each([true, false])('keeps successive automatic replies separate with display=%s', (display) => {
    const content = [
      { id: 'first-trigger', type: 'custom_message', display, content: 'First: ', timestamp: 1_000 },
      { id: 'a1', parentId: 'first-trigger', type: 'message', timestamp: 2_000,
        message: { role: 'assistant', stopReason: 'stop', usage: { output: 2 }, content: 'One' } },
      { id: 'second-trigger', parentId: 'a1', type: 'custom_message', display, content: 'Second: ', timestamp: 3_000 },
      { id: 'a2', parentId: 'second-trigger', type: 'message', timestamp: 5_000,
        message: { role: 'assistant', stopReason: 'stop', usage: { output: 4 }, content: 'Two' } },
    ].map(entry => JSON.stringify(entry)).join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages.map(message => message.content)).toEqual(display ? ['First: One', 'Second: Two'] : ['One', 'Two']);
    expect(messages.map(message => message.assistantMessageId)).toEqual(['a1', 'a2']);
    expect(messages.map(message => message.turnStats)).toEqual([
      { outputTokens: 2, durationMs: 1_000 }, { outputTokens: 4, durationMs: 2_000 },
    ]);
  });

  it.each(['aborted', 'stop'])(
    'keeps a completed reply separate from a %s reply after a hidden trigger', (stopReason) => {
      const content = [
        { id: 'u1', type: 'message', timestamp: 1_000, message: { role: 'user', content: 'Hello' } },
        { id: 'a1', parentId: 'u1', type: 'message', timestamp: 3_000,
          message: { role: 'assistant', stopReason: 'stop', usage: { output: 10 }, content: 'Completed reply' } },
        { id: 'trigger', parentId: 'a1', type: 'custom_message', timestamp: 5_000,
          display: false, content: 'Hidden trigger' },
        { id: 'a2', parentId: 'trigger', type: 'message', timestamp: 8_000,
          message: { role: 'assistant', stopReason, usage: { output: 3 }, content: 'Later reply' } },
      ].map(entry => JSON.stringify(entry)).join('\n');

      const messages = parsePiSessionContent(content);

      expect(messages.map(message => message.content)).toEqual(['Hello', 'Completed reply', 'Later reply']);
      expect(messages[1]).toMatchObject({
        id: 'a1', assistantMessageId: 'a1', durationSeconds: 2,
        turnStats: { outputTokens: 10, durationMs: 2_000 },
      });
      expect(messages[2].assistantMessageId).toBe('a2');
      expect(messages[2].turnStats).toEqual(stopReason === 'stop'
        ? { outputTokens: 3, durationMs: 3_000 }
        : undefined);
      expect(getPiTurnStats(parsePiSessionEntries(content).entries, 'a2')).toEqual(messages[2].turnStats);
    },
  );

  it('reuses parsed entries for message and model projections', () => {
    const content = [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ id: 'u1', type: 'entry', message: { role: 'user', content: 'Hello' } }),
      JSON.stringify({ id: 'a1', type: 'entry', message: { role: 'assistant', model: 'test/model', content: [{ type: 'text', text: 'Hi' }] } }),
    ].join('\n');
    const parsed = parsePiSessionEntries(content);

    expect(parsePiSessionContent(parsed).map(message => [message.role, message.content])).toEqual(
      parsePiSessionContent(content).map(message => [message.role, message.content]),
    );
    expect(parsePiSessionModel(parsed)).toBe(parsePiSessionModel(content));
  });

  it('ignores a response left on a virtual model by failed routing', () => {
    const content = [
      { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'Hi' } },
      { id: 'a1', parentId: 'u1', type: 'message', message: {
        api: 'pi-virtual', model: 'auto', provider: 'local', role: 'assistant',
      } },
    ].map(entry => JSON.stringify(entry)).join('\n');

    expect(parsePiSessionModel(content)).toBeNull();
  });

  it('keeps a virtual model selection over the physical models it routed', () => {
    const content = [
      { id: 'm1', parentId: null, modelId: 'auto', provider: 'local', type: 'model_change' },
      { id: 'a1', parentId: 'm1', type: 'message', message: {
        model: 'llama-70b', provider: 'local', role: 'assistant',
      } },
    ].map(entry => JSON.stringify(entry)).join('\n');
    const isVirtual = (encodedId: string) => encodedId === 'pi:local/auto';

    expect(parsePiSessionModel(content, undefined, isVirtual)).toBe('pi:local/auto');
    // Without discovery metadata the last physical response wins, as before.
    expect(parsePiSessionModel(content)).toBe('pi:local/llama-70b');
  });

  it('parses linear user and assistant messages', () => {
    const content = [
      JSON.stringify({ type: 'session', id: 's1' }),
      JSON.stringify({ id: 'u1', type: 'entry', message: { role: 'user', content: 'Hello' } }),
      JSON.stringify({
        id: 'a1',
        type: 'entry',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', text: 'Thinking' },
            { type: 'text', text: 'Hi' },
          ],
        },
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      content: 'Hello',
      role: 'user',
      userMessageId: 'u1',
    });
    expect(messages[1]).toMatchObject({
      assistantMessageId: 'a1',
      content: 'Hi',
      contentBlocks: [
        { type: 'thinking', content: 'Thinking' },
        { type: 'text', content: 'Hi' },
      ],
      role: 'assistant',
    });
  });

  it('annotates visible prompts with their sibling Pi branches', () => {
    const content = [
      JSON.stringify({ id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'First prompt' } }),
      JSON.stringify({ id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] } }),
      JSON.stringify({ id: 'u2', parentId: 'a1', type: 'message', message: { role: 'user', content: 'Alternative A' } }),
      JSON.stringify({ id: 'a2', parentId: 'u2', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer A' }] } }),
      JSON.stringify({ id: 'u3', parentId: 'a1', type: 'message', message: { role: 'user', content: 'Alternative B' } }),
      JSON.stringify({ id: 'a3', parentId: 'u3', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'Answer B' }] } }),
    ].join('\n');

    expect(parsePiSessionContent(content, { leafEntryId: 'a3' })).toMatchObject([
      { content: 'First prompt', userMessageId: 'u1' },
      { content: 'First answer' },
      { content: 'Alternative B', treeBranches: ['u2', 'u3'], userMessageId: 'u3' },
      { content: 'Answer B' },
    ]);
  });

  it('preserves hidden XML context wrappers in raw user content', () => {
    const content = [
      JSON.stringify({
        id: 'u1',
        type: 'entry',
        message: {
          role: 'user',
          content: 'Summarize this\n\n<current_note>\nnotes/today.md\n</current_note>',
        },
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages[0]).toMatchObject({
      content: 'Summarize this\n\n<current_note>\nnotes/today.md\n</current_note>',
      role: 'user',
    });
    expect(messages[0].displayContent).toBeUndefined();
  });

  it.each([
    {
      displayContent: '/skill:commit-push',
      suffix: '',
    },
    {
      displayContent: '/skill:commit-push include untracked files',
      suffix: [
        '',
        '',
        'include untracked files',
        '',
        '<linked_note path="notes/release.md" />',
      ].join('\n'),
    },
  ])('restores $displayContent from Pi-expanded skill prompts', ({
    displayContent,
    suffix,
  }) => {
    const expandedPrompt = [
      '<skill name="commit-push" location="/Users/test/.agents/skills/commit-push/SKILL.md">',
      'References are relative to /Users/test/.agents/skills/commit-push.',
      '',
      'Commit all uncommitted changes, then push to remote.',
      '</skill>',
    ].join('\n') + suffix;
    const content = JSON.stringify({
      id: 'u1',
      type: 'message',
      message: {
        role: 'user',
        content: [{ type: 'text', text: expandedPrompt }],
      },
    });

    const messages = parsePiSessionContent(content);

    expect(messages[0]).toMatchObject({
      content: expandedPrompt,
      displayContent,
      role: 'user',
    });
  });

  it('rehydrates user image content parts', () => {
    const content = [
      JSON.stringify({
        id: 'u1',
        type: 'entry',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this image?' },
            {
              type: 'image',
              mimeType: 'image/png',
              data: 'aGVsbG8=',
            },
          ],
        },
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages[0]).toMatchObject({
      content: 'What is in this image?',
      images: [{
        data: 'aGVsbG8=',
        id: 'pi-img-u1-0',
        mediaType: 'image/png',
        name: 'image-1.png',
        size: 5,
        source: 'paste',
      }],
      role: 'user',
    });
  });

  it('attaches tool results to the previous assistant tool call', () => {
    const content = [
      JSON.stringify({
        id: 'a1',
        type: 'entry',
        message: {
          role: 'assistant',
          content: [
            { id: 'tool-1', input: { path: 'a.md' }, name: 'read', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        result: { content: [{ text: 'file contents', type: 'text' }] },
        toolCallId: 'tool-1',
        type: 'toolResult',
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages[0].toolCalls).toEqual([{
      id: 'tool-1',
      input: { file_path: 'a.md', path: 'a.md' },
      name: 'Read',
      result: 'file contents',
      resultFormat: 'plain',
      status: 'completed',
    }]);
  });

  it('settles the first matching tool in the latest reply and keeps late results with their original reply', () => {
    const call = (id: string, target: string) => ({ id, name: 'read', type: 'toolCall', arguments: { path: target } });
    const records = [
      { id: 'u1', message: { role: 'user', content: 'First' } },
      { id: 'a1', message: { role: 'assistant', content: [call('shared', 'first.md'), call('late', 'late.md')] } },
      { id: 'u2', message: { role: 'user', content: 'Second' } },
      { id: 'a2', message: { role: 'assistant', content: [call('shared', 'second.md'), call('shared', 'duplicate.md')] } },
      { id: 'a3', message: { role: 'assistant', content: [call('shared', 'repeat.md'), call('new', 'new.md')] } },
      { id: 'r1', message: { role: 'toolResult', toolCallId: 'shared', content: 'Second result' } },
      { id: 'r2', message: { role: 'toolResult', toolCallId: 'late', content: 'Late result' } },
    ].map(record => JSON.stringify({ type: 'message', ...record })).join('\n');

    const replies = parsePiSessionContent(records).filter(message => message.role === 'assistant');
    expect(replies.map(reply => reply.assistantMessageId)).toEqual(['a1', 'r1']);
    expect(replies.map(reply => reply.toolCalls?.map(tool => [tool.input.path, tool.result]))).toEqual([
      [['first.md', undefined], ['late.md', 'Late result']],
      [['second.md', 'Second result'], ['duplicate.md', undefined], ['new.md', undefined]],
    ]);
  });

  it('attaches real Pi message-role tool results to shared renderer tool calls', () => {
    const content = [
      JSON.stringify({
        id: 'a1',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { arguments: { path: 'a.md' }, id: 'tool-1', name: 'read', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        id: 'tr1',
        parentId: 'a1',
        type: 'message',
        message: {
          content: [{ text: 'file contents', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'tool-1',
          toolName: 'read',
        },
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages[0].toolCalls).toEqual([{
      id: 'tool-1',
      input: { file_path: 'a.md', path: 'a.md' },
      name: 'Read',
      result: 'file contents',
      resultFormat: 'plain',
      status: 'completed',
    }]);
    expect(messages[0].contentBlocks).toEqual([{ toolId: 'tool-1', type: 'tool_use' }]);
  });

  it('rehydrates Pi web extension tools with shared renderer names', () => {
    const content = [
      JSON.stringify({
        id: 'assistant-web',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            {
              arguments: { count: 5, query: 'provider protocol' },
              id: 'web-search-1',
              name: 'web_search',
              type: 'toolCall',
            },
            {
              arguments: { url: 'https://example.com/reference' },
              id: 'web-fetch-1',
              name: 'web_fetch',
              type: 'toolCall',
            },
          ],
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          content: [{ text: 'Search result', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'web-search-1',
          toolName: 'web_search',
        },
      }),
      JSON.stringify({
        type: 'message',
        message: {
          content: [{ text: 'Fetched page', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'web-fetch-1',
          toolName: 'web_fetch',
        },
      }),
    ].join('\n');

    const toolCalls = parsePiSessionContent(content)[0].toolCalls ?? [];

    expect(toolCalls).toEqual([
      expect.objectContaining({
        input: { count: 5, query: 'provider protocol' },
        name: 'WebSearch',
        result: 'Search result',
      }),
      expect.objectContaining({
        input: { url: 'https://example.com/reference' },
        name: 'WebFetch',
        result: 'Fetched page',
      }),
    ]);
  });

  it('merges Pi assistant continuations split by tool results into one chat message', () => {
    const content = [
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'Hide scrollbars' } }),
      JSON.stringify({
        id: 'a1',
        parentId: 'u1',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Inspecting snippets' },
            { arguments: { path: '.obsidian' }, id: 'ls-1', name: 'ls', type: 'toolCall' },
            { arguments: { path: '.obsidian/snippets' }, id: 'ls-2', name: 'ls', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        id: 'tr1',
        parentId: 'a1',
        type: 'message',
        message: {
          content: [{ text: 'appearance.json\nsnippets/', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'ls-1',
          toolName: 'ls',
        },
      }),
      JSON.stringify({
        id: 'tr2',
        parentId: 'tr1',
        type: 'message',
        message: {
          content: [{ text: 'existing.css', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'ls-2',
          toolName: 'ls',
        },
      }),
      JSON.stringify({
        id: 'a2',
        parentId: 'tr2',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { arguments: { path: '.obsidian/appearance.json' }, id: 'read-1', name: 'read', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        id: 'tr3',
        parentId: 'a2',
        type: 'message',
        message: {
          content: [{ text: '{"enabledCssSnippets":[]}', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'read-1',
          toolName: 'read',
        },
      }),
      JSON.stringify({
        id: 'a3',
        parentId: 'tr3',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Creating snippet' },
            { arguments: { path: '.obsidian/snippets/hide-scrollbars.css', content: 'css' }, id: 'write-1', name: 'write', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        id: 'tr4',
        parentId: 'a3',
        type: 'message',
        message: {
          content: [{ text: 'Successfully wrote file', type: 'text' }],
          isError: false,
          role: 'toolResult',
          toolCallId: 'write-1',
          toolName: 'write',
        },
      }),
      JSON.stringify({
        id: 'a4',
        parentId: 'tr4',
        type: 'message',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Done.' }],
        },
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      assistantMessageId: 'a4',
      content: 'Done.',
      role: 'assistant',
    });
    expect(messages[1].contentBlocks).toEqual([
      { type: 'thinking', content: 'Inspecting snippets' },
      { type: 'tool_use', toolId: 'ls-1' },
      { type: 'tool_use', toolId: 'ls-2' },
      { type: 'tool_use', toolId: 'read-1' },
      { type: 'thinking', content: 'Creating snippet' },
      { type: 'tool_use', toolId: 'write-1' },
      { type: 'text', content: 'Done.' },
    ]);
    expect(messages[1].toolCalls?.map(toolCall => ({
      id: toolCall.id,
      result: toolCall.result,
      status: toolCall.status,
    }))).toEqual([
      { id: 'ls-1', result: 'appearance.json\nsnippets/', status: 'completed' },
      { id: 'ls-2', result: 'existing.css', status: 'completed' },
      { id: 'read-1', result: '{"enabledCssSnippets":[]}', status: 'completed' },
      { id: 'write-1', result: 'Successfully wrote file', status: 'completed' },
    ]);
  });

  it('hydrates Pi write/edit tool calls with diff data for stored rendering', () => {
    const content = [
      JSON.stringify({
        id: 'a1',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            {
              arguments: {
                edits: [{ oldText: 'old', newText: 'new' }],
                path: 'notes/a.md',
              },
              id: 'edit-1',
              name: 'edit',
              type: 'toolCall',
            },
          ],
        },
      }),
      JSON.stringify({
        id: 'tr1',
        parentId: 'a1',
        type: 'message',
        message: {
          content: [{ text: 'Edited notes/a.md', type: 'text' }],
          details: {
            diff: '--- a/notes/a.md\n+++ b/notes/a.md\n@@ -1 +1 @@\n-old\n+new',
          },
          isError: false,
          role: 'toolResult',
          toolCallId: 'edit-1',
          toolName: 'edit',
        },
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages[0].toolCalls?.[0]).toMatchObject({
      id: 'edit-1',
      input: {
        edits: [{ oldText: 'old', newText: 'new' }],
        file_path: 'notes/a.md',
        path: 'notes/a.md',
      },
      name: 'Edit',
      result: 'Edited notes/a.md',
      status: 'completed',
    });
    expect(messages[0].toolCalls?.[0].diffData).toMatchObject({
      filePath: 'notes/a.md',
      stats: { added: 1, removed: 1 },
    });
    expect(messages[0].toolCalls?.[0].diffData?.diffLines.map(line => line.text)).toEqual(['old', 'new']);
  });

  it('resolves only the active branch path', () => {
    const entries: PiSessionEntry[] = [
      { id: 'root', raw: {}, type: 'entry' },
      { id: 'left', parentId: 'root', raw: {}, type: 'entry' },
      { id: 'right', parentId: 'root', raw: {}, type: 'entry' },
    ];

    expect(resolvePiActivePath(entries, 'left').map(entry => entry.id)).toEqual(['root', 'left']);
    expect(resolvePiActivePath(entries).map(entry => entry.id)).toEqual(['root', 'right']);
  });

  it.each([
    ['a model change', { type: 'model_change', id: 'config', parentId: null }],
    // Pi 1.x persists prompt and tool changes as system messages before the next prompt.
    ['a system prompt patch', { type: 'message', id: 'config', parentId: null, message: {
      role: 'system', content: '', sections: { date: 'Today' }, toolsAdded: [{ name: 'read' }],
    } }],
    // Extension state stays out of the conversation, whatever its data holds.
    ['an extension custom entry', { type: 'custom', id: 'config', parentId: null, customType: 'extension-state', data: {
      role: 'user', content: 'Extension state',
    } }],
  ])('projects sibling prompts across %s without mixing their continuations', (_name, configuration) => {
    const content = [
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'A' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: 'Answer A' } },
      configuration,
      { type: 'message', id: 'u2', parentId: 'config', message: { role: 'user', content: 'B' } },
      { type: 'message', id: 'a2', parentId: 'u2', message: { role: 'assistant', content: 'Answer B' } },
    ].map(entry => JSON.stringify(entry)).join('\n');

    expect(parsePiSessionContent(content, { leafEntryId: 'a1' })).toMatchObject([
      { content: 'A', treeBranches: ['u1', 'u2'] }, { content: 'Answer A' },
    ]);
    expect(parsePiSessionContent(content, { leafEntryId: 'a2' })).toMatchObject([
      { content: 'B', treeBranches: ['u1', 'u2'] }, { content: 'Answer B' },
    ]);
  });

  it('leaves a tool result on an abandoned branch off the active call', () => {
    const content = [
      { type: 'session', version: 3, id: 'session' },
      { type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Read the note' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: {
        role: 'assistant', stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'note.md' } }],
      } },
      { type: 'message', id: 'r1', parentId: 'a1', message: {
        role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'old result' }],
      } },
      { type: 'message', id: 'u2', parentId: 'a1', message: { role: 'user', content: 'Try something else' } },
    ].map(entry => JSON.stringify(entry)).join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1].toolCalls).toHaveLength(1);
    expect(messages[1].toolCalls?.[0]).toMatchObject({ id: 'c1' });
    expect(messages[1].toolCalls?.[0].result).toBeUndefined();
    expect(JSON.stringify(messages)).not.toContain('old result');
  });

  it('keeps id-less tool results attached to the active branch', () => {
    const content = [
      JSON.stringify({
        id: 'root',
        type: 'entry',
        message: { role: 'user', content: 'Read the active file' },
      }),
      JSON.stringify({
        id: 'left',
        parentId: 'root',
        type: 'entry',
        message: {
          role: 'assistant',
          content: [
            { id: 'tool-left', input: { path: 'left.md' }, name: 'read', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        result: { content: [{ text: 'left contents', type: 'text' }] },
        toolCallId: 'tool-left',
        type: 'toolResult',
      }),
      JSON.stringify({
        id: 'right',
        parentId: 'root',
        type: 'entry',
        message: {
          role: 'assistant',
          content: [
            { id: 'tool-right', input: { path: 'right.md' }, name: 'read', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        result: { content: [{ text: 'right contents', type: 'text' }] },
        toolCallId: 'tool-right',
        type: 'toolResult',
      }),
    ].join('\n');

    const messages = parsePiSessionContent(content, { leafEntryId: 'left' });

    expect(messages[1].toolCalls).toEqual([{
      id: 'tool-left',
      input: { file_path: 'left.md', path: 'left.md' },
      name: 'Read',
      result: 'left contents',
      resultFormat: 'plain',
      status: 'completed',
    }]);
  });

  it('resolves a strict entry path for fork checkpoints without sibling branches', () => {
    const entries = parsePiSessionEntries([
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'First' } }),
      JSON.stringify({ id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
      JSON.stringify({ id: 'u2', parentId: 'a1', type: 'message', message: { role: 'user', content: 'Next branch' } }),
      JSON.stringify({ id: 'a2', parentId: 'u2', type: 'message', message: { role: 'assistant', content: 'Later' } }),
    ].join('\n')).entries;

    expect(resolvePiEntryPath(entries, 'a1').map(entry => entry.id)).toEqual(['u1', 'a1']);
  });

  it('truncates linear Pi sessions through the requested checkpoint', () => {
    const content = [
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'First' } }),
      JSON.stringify({ id: 'a1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
      JSON.stringify({ id: 'u2', type: 'message', message: { role: 'user', content: 'Later' } }),
      JSON.stringify({ id: 'a2', type: 'message', message: { role: 'assistant', content: 'Do not include' } }),
    ].join('\n');
    const entries = parsePiSessionEntries(content).entries;

    expect(resolvePiEntryPath(entries, 'a1').map(entry => entry.id)).toEqual(['u1', 'a1']);
    expect(parsePiSessionContent(content, { leafEntryId: 'a1' }).map(message => message.content)).toEqual([
      'First',
      'Done',
    ]);
  });

  it('keeps id-less trailing entries during normal linear hydration', () => {
    const content = [
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'First' } }),
      JSON.stringify({ id: 'a1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
      JSON.stringify({ type: 'custom_message', content: 'Trailing notice' }),
    ].join('\n');

    expect(parsePiSessionContent(content).map(message => message.content)).toEqual([
      'First',
      'Done',
      'Trailing notice',
    ]);
    expect(parsePiSessionContent(content, { leafEntryId: 'a1' }).map(message => message.content)).toEqual([
      'First',
      'Done',
    ]);
  });

  it('creates a self-contained Pi fork session file at the assistant checkpoint', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-'));
    const sourceFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sourceFile, [
      JSON.stringify({ type: 'session', version: 3, id: 'source-session', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/source-cwd' }),
      JSON.stringify({ id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'First' } }),
      JSON.stringify({ id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
      JSON.stringify({ id: 'u2', parentId: 'a1', type: 'message', message: { role: 'user', content: 'Do not copy' } }),
    ].join('\n'));

    const sourceBefore = await fs.readFile(sourceFile, 'utf8');
    const forked = await createPiForkSessionFile(sourceFile, 'a1', {
      now: new Date('2026-02-03T04:05:06.789Z'),
      sessionId: 'fork-session',
      targetCwd: '/target-cwd',
    });
    expect(await fs.readFile(sourceFile, 'utf8')).toBe(sourceBefore);
    const laterReply = { id: 'a2', parentId: 'u2', type: 'message', message: { role: 'assistant', content: 'Parent only' } };
    await fs.appendFile(sourceFile, '\n' + JSON.stringify(laterReply));
    const forkedContent = await fs.readFile(forked.sessionFile, 'utf-8');
    const forkedLines = forkedContent.trim().split('\n').map(line => JSON.parse(line));

    expect(forked).toEqual({
      leafEntryId: 'a1',
      parentSession: sourceFile,
      sessionFile: path.join(dir, '2026-02-03T04-05-06-789Z_fork-session.jsonl'),
      sessionId: 'fork-session',
    });
    expect(forkedLines).toEqual([
      {
        cwd: '/target-cwd',
        id: 'fork-session',
        parentSession: sourceFile,
        timestamp: '2026-02-03T04:05:06.789Z',
        type: 'session',
        version: 3,
      },
      { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'First' } },
      { id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', content: 'Done' } },
    ]);
  });

  it.each(['current', 'legacy assistant'] as const)('forks a reply that ended on tool results from its last result (%s checkpoint)', async checkpoint => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-tool-end-'));
    const sourceFile = path.join(dir, 'source.jsonl');
    const records = [
      { type: 'session', version: 3, id: 'source-session', cwd: '/source-cwd' },
      { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'Read both notes' } },
      { id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'one.md' } },
        { type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'two.md' } },
      ] } },
      // Extensions record state between a batch's results.
      { id: 'k1', parentId: 'a1', type: 'custom', customType: 'peeps/run', data: {} },
      // A terminating tool batch ends the run without another assistant message.
      { id: 'r1', parentId: 'k1', type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'one' }] } },
      // A tool can name the session or label an entry while it runs.
      { id: 'n1', parentId: 'r1', type: 'session_info', name: 'Reading notes' },
      { id: 'l1', parentId: 'n1', type: 'label', targetId: 'u1', label: 'notes' },
      { id: 'w1', parentId: 'l1', type: 'usage', kind: 'cache-warm', provider: 'anthropic', model: 'claude-sonnet-4', usage: {} },
      { id: 'r2', parentId: 'w1', type: 'message', message: { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: 'two' }] } },
    ];
    await fs.writeFile(sourceFile, records.map(record => JSON.stringify(record)).join('\n'));

    const reply = parsePiSessionContent(await fs.readFile(sourceFile, 'utf-8'))[1];
    expect(reply.assistantMessageId).toBe('r2');

    const forked = await createPiForkSessionFile(sourceFile, checkpoint === 'current' ? reply.assistantMessageId! : 'a1', { sessionId: 'fork-session' });
    const forkedContent = await fs.readFile(forked.sessionFile, 'utf-8');

    expect(forked.leafEntryId).toBe('r2');
    expect(forkedContent.trim().split('\n').map(line => JSON.parse(line).id))
      .toEqual(['fork-session', 'u1', 'a1', 'k1', 'r1', 'n1', 'l1', 'w1', 'r2']);
  });

  // After pi branched at the calling entry, which results belong to the saved checkpoint is ambiguous.
  it('keeps a saved assistant checkpoint whose tool results branch', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-branched-results-'));
    const sourceFile = path.join(dir, 'source.jsonl');
    const records = [
      { type: 'session', version: 3, id: 'source-session', cwd: '/source-cwd' },
      { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'Read the note' } },
      { id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'one.md' } },
      ] } },
      { id: 'r1', parentId: 'a1', type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'one' }] } },
      { id: 'r1b', parentId: 'a1', type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'other' }] } },
    ];
    await fs.writeFile(sourceFile, records.map(record => JSON.stringify(record)).join('\n'));

    const forked = await createPiForkSessionFile(sourceFile, 'a1', { sessionId: 'fork-session' });

    expect(forked.leafEntryId).toBe('a1');
    expect((await fs.readFile(forked.sessionFile, 'utf-8')).trim().split('\n').map(line => JSON.parse(line).id))
      .toEqual(['fork-session', 'u1', 'a1']);
  });

  it('checkpoints the last reply at its final tool result', () => {
    const entries = parsePiSessionEntries([
      { id: 'u1', parentId: null, type: 'message', message: { role: 'user', content: 'Read it' } },
      { id: 'a1', parentId: 'u1', type: 'message', message: { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'one.md' } },
      ] } },
      { id: 'k1', parentId: 'a1', type: 'custom', customType: 'state', data: {} },
      { id: 'r1', parentId: 'k1', type: 'message', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [] } },
    ].map(entry => JSON.stringify(entry)).join('\n')).entries;

    expect(findPiReplyCheckpointId(entries)).toBe('r1');
    // A result of another call does not move the checkpoint.
    expect(findPiReplyCheckpointId([
      ...entries,
      { id: 'x1', parentId: 'r1', type: 'message', message: { role: 'toolResult', toolCallId: 'other', toolName: 'read', content: [] }, raw: {} },
    ])).toBe('r1');
  });

  it('rolls back only the exact newly created fork target and joins duplicate cleanup', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-rollback-'));
    const sourceFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sourceFile, [
      JSON.stringify({ id: 'source', type: 'session', version: 3 }),
      JSON.stringify({ id: 'a1', type: 'message', message: { role: 'assistant', content: 'Done' } }),
    ].join('\n'));
    const forked = await createPiForkSessionFile(sourceFile, 'a1', {
      sessionId: 'fork-session',
    });
    const createdTarget = forked.sessionFile;

    forked.sessionFile = sourceFile;
    forked.parentSession = createdTarget;
    await Promise.all([
      rollbackCreatedPiForkSessionFile(forked),
      rollbackCreatedPiForkSessionFile(forked),
    ]);

    await expect(fs.access(sourceFile)).resolves.toBeUndefined();
    await expect(fs.access(createdTarget)).rejects.toThrow();
    await expect(rollbackCreatedPiForkSessionFile(forked)).rejects.toThrow(
      'not owned by this process',
    );
    await fs.rm(dir, { force: true, recursive: true });
  });

  it('includes active id-less tool results when creating linear Pi fork files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-fork-linear-'));
    const sourceFile = path.join(dir, 'source.jsonl');
    await fs.writeFile(sourceFile, [
      JSON.stringify({ type: 'session', version: 3, id: 'source-session', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/source-cwd' }),
      JSON.stringify({ id: 'u1', type: 'message', message: { role: 'user', content: 'Read a file' } }),
      JSON.stringify({
        id: 'a1',
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { id: 'tool-1', input: { path: 'a.md' }, name: 'read', type: 'toolCall' },
          ],
        },
      }),
      JSON.stringify({
        result: { content: [{ text: 'file contents', type: 'text' }] },
        toolCallId: 'tool-1',
        type: 'toolResult',
      }),
      JSON.stringify({ id: 'u2', type: 'message', message: { role: 'user', content: 'Do not copy' } }),
    ].join('\n'));

    const forked = await createPiForkSessionFile(sourceFile, 'a1', {
      now: new Date('2026-02-03T04:05:06.789Z'),
      sessionId: 'fork-session',
    });
    const forkedContent = await fs.readFile(forked.sessionFile, 'utf-8');
    const forkedLines = forkedContent.trim().split('\n').map(line => JSON.parse(line));

    expect(forkedLines.map(line => line.id)).toEqual(['fork-session', 'u1', 'a1', undefined]);
    expect(forkedLines[3]).toMatchObject({
      toolCallId: 'tool-1',
      type: 'toolResult',
    });
    expect(parsePiSessionContent(forkedContent)[1].toolCalls).toEqual([{
      id: 'tool-1',
      input: { file_path: 'a.md', path: 'a.md' },
      name: 'Read',
      result: 'file contents',
      resultFormat: 'plain',
      status: 'completed',
    }]);
  });

  it('ignores malformed lines and maps compaction boundaries', () => {
    const content = [
      'not-json',
      JSON.stringify({ id: 'c1', type: 'compaction' }),
    ].join('\n');

    expect(parsePiSessionContent(content)[0].contentBlocks).toEqual([{ type: 'context_compacted' }]);
  });
});

it('aggregates native output usage across tool continuation messages', () => {
  const content = [
    { type: 'session', id: 'session' },
    { type: 'message', id: 'u', parentId: null, timestamp: '2026-09-20T11:00:00.010Z',
      message: { role: 'user', content: 'Work', timestamp: Date.parse('2026-09-20T11:00:00Z') } },
    { type: 'message', id: 'a', parentId: 'u', timestamp: '2026-09-20T11:00:01Z',
      message: { role: 'assistant', stopReason: 'toolUse', usage: { output: 100 }, content: [] } },
    { type: 'message', id: 'r', parentId: 'a', timestamp: '2026-09-20T11:00:02Z',
      message: { role: 'toolResult', content: [] } },
    { type: 'message', id: 'final', parentId: 'r', timestamp: '2026-09-20T11:00:02.500Z',
      message: { role: 'assistant', stopReason: 'stop', usage: { output: 25 },
        timestamp: Date.parse('2026-09-20T11:00:02Z'), content: [{ type: 'text', text: 'Done' }] } },
  ].map(entry => JSON.stringify(entry)).join('\n');

  expect(parsePiSessionContent(content).at(-1)?.turnStats).toEqual({
    outputTokens: 125,
    durationMs: 2_500,
  });
});

describe('Pi terminal errors', () => {
  it('restores a terminal error on the assistant message that failed', () => {
    const content = [
      { id: 'u', type: 'message', timestamp: 1_000, message: { role: 'user', content: 'Work' } },
      { id: 'a', parentId: 'u', type: 'message', timestamp: 2_000,
        message: { role: 'assistant', stopReason: 'error', errorMessage: 'context window exceeded', content: 'Partial' } },
      { id: 'next', parentId: 'a', type: 'message', timestamp: 3_000, message: { role: 'user', content: 'Retry' } },
    ].map(entry => JSON.stringify(entry)).join('\n');

    const messages = parsePiSessionContent(content);

    expect(messages.map(message => message.content)).toEqual([
      'Work',
      'Partial\n\n**Error:** context window exceeded',
      'Retry',
    ]);
  });
});
