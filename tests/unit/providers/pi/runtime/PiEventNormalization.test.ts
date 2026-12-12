import {
  createPiEventNormalizationState,
  normalizePiRpcEvent,
  settlePiUnrunStreamedTools,
} from '@/providers/pi/normalizations/piEventNormalization';

describe('Pi event normalization', () => {
  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'preserves the custom tool name %s in tool events', (name) => {
      expect(normalizePiRpcEvent({
        args: { custom: true }, toolCallId: 'custom-1', toolName: name, type: 'tool_execution_start',
      }, createPiEventNormalizationState())).toEqual([{
        id: 'custom-1', input: { custom: true }, name, type: 'tool_use',
      }]);
    },
  );

  it('normalizes text and thinking deltas', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRpcEvent({
      assistantMessageEvent: { text_delta: 'hello' },
      type: 'message_update',
    }, state)).toEqual([{ type: 'text', content: 'hello' }]);
    expect(normalizePiRpcEvent({
      assistantMessageEvent: { thinking_delta: 'hmm' },
      type: 'message_update',
    }, state)).toEqual([{ type: 'thinking', content: 'hmm' }]);
  });

  it('dedupes tool use and maps output/result chunks', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRpcEvent({
      id: 'tool-1',
      input: { path: 'a.md' },
      name: 'read',
      type: 'toolcall_end',
    }, state)).toEqual([{
      id: 'tool-1',
      input: { file_path: 'a.md', path: 'a.md' },
      name: 'Read',
      type: 'tool_use',
    }]);
    expect(normalizePiRpcEvent({
      id: 'tool-1',
      input: { path: 'a.md' },
      name: 'read',
      type: 'tool_execution_start',
    }, state)).toEqual([]);
    expect(normalizePiRpcEvent({
      id: 'tool-1',
      partialResult: { content: [{ text: 'partial', type: 'text' }] },
      type: 'tool_execution_update',
    }, state)).toEqual([{ id: 'tool-1', content: 'partial', type: 'tool_output' }]);
    expect(normalizePiRpcEvent({
      id: 'tool-1',
      result: { content: [{ text: 'done', type: 'text' }] },
      type: 'tool_execution_end',
    }, state)).toEqual([{
      id: 'tool-1',
      content: 'done',
      isError: false,
      toolUseResult: { content: [{ text: 'done', type: 'text' }] },
      type: 'tool_result',
    }]);
  });

  // Pi streams a call inside message_update before it executes; large write/edit arguments take a while.
  it('announces a streamed tool call at its start and completes its input when the call ends', () => {
    const state = createPiEventNormalizationState();
    const update = (assistantMessageEvent: Record<string, unknown>) => normalizePiRpcEvent({ type: 'message_update', assistantMessageEvent }, state);

    expect(update({ type: 'toolcall_start', contentIndex: 1, id: 'tool-1', toolName: 'read' }))
      .toEqual([{ id: 'tool-1', input: {}, name: 'Read', type: 'tool_use' }]);
    expect(update({ type: 'toolcall_delta', contentIndex: 1, delta: '{"path":"a' })).toEqual([]);
    expect(update({ type: 'toolcall_end', contentIndex: 1, toolCall: { type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'a.md' } } }))
      .toEqual([{ id: 'tool-1', input: { file_path: 'a.md', path: 'a.md' }, name: 'Read', type: 'tool_use' }]);
    // Execution with the same arguments adds nothing; arguments Pi changed before running replace them.
    expect(normalizePiRpcEvent({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'a.md' } }, state)).toEqual([]);
    expect(normalizePiRpcEvent({ type: 'tool_execution_start', toolCallId: 'tool-1', toolName: 'read', args: { path: 'b.md' } }, state))
      .toEqual([{ id: 'tool-1', input: { file_path: 'b.md', path: 'b.md' }, name: 'Read', type: 'tool_use' }]);
  });

  // OpenAI-compatible streams can name a call only after its id, and a call such as `ls` may take no arguments.
  it('names a streamed call whose name arrives after its start', () => {
    const state = createPiEventNormalizationState();
    const update = (assistantMessageEvent: Record<string, unknown>) => normalizePiRpcEvent({ type: 'message_update', assistantMessageEvent }, state);

    update({ type: 'toolcall_start', contentIndex: 0, id: 'tool-1', toolName: '' });
    expect(update({ type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'tool-1', name: 'ls', arguments: {} } }))
      .toEqual([expect.objectContaining({ id: 'tool-1', name: 'LS', type: 'tool_use' })]);
  });

  it('fails the streamed calls of a reply Pi will not run', () => {
    const state = createPiEventNormalizationState();
    const update = (assistantMessageEvent: Record<string, unknown>) => normalizePiRpcEvent({ type: 'message_update', assistantMessageEvent }, state);

    update({ type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'read' });
    expect(settlePiUnrunStreamedTools({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } }, state))
      .toEqual([{ type: 'tool_result', id: 'call-1', content: '529 overloaded', isError: true }]);
    // A settled call stays settled: the retry's new id is a call of its own.
    expect(settlePiUnrunStreamedTools({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: 'again' } }, state))
      .toEqual([]);
  });

  it('fails a streamed call without abort text when the reply was stopped', () => {
    const state = createPiEventNormalizationState();
    normalizePiRpcEvent({
      assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'call-1', toolName: 'read' },
      type: 'message_update',
    }, state);

    expect(settlePiUnrunStreamedTools({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } }, state))
      .toEqual([{ type: 'tool_result', id: 'call-1', content: '', isError: true }]);
    // A call Pi may still run is left alone.
    expect(settlePiUnrunStreamedTools({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } }, state)).toEqual([]);
  });

  it('retains generated tool-result images in normalized stream details', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRpcEvent({
      result: {
        content: [
          { data: 'aW1hZ2U=', mimeType: 'image/png', type: 'image' },
        ],
      },
      toolCallId: 'image-1',
      toolName: 'draw',
      type: 'tool_execution_end',
    }, state)).toEqual([{
      content: '',
      id: 'image-1',
      isError: false,
      toolUseResult: {
        content: [{ data: 'aW1hZ2U=', mimeType: 'image/png', type: 'image' }],
        resultImages: [{ data: 'aW1hZ2U=', kind: 'data', mediaType: 'image/png' }],
      },
      type: 'tool_result',
    }]);
  });

  it('emits only the new suffix when Pi reports cumulative tool-output snapshots', () => {
    const state = createPiEventNormalizationState();
    const update = (partialResult: string) => normalizePiRpcEvent({
      partialResult: { content: [{ text: partialResult, type: 'text' }] },
      toolCallId: 'bash-1',
      toolName: 'bash',
      type: 'tool_execution_update',
    }, state);

    expect(update('one')).toEqual([{ content: 'one', id: 'bash-1', type: 'tool_output' }]);
    expect(update('one\ntwo')).toEqual([{ content: '\ntwo', id: 'bash-1', type: 'tool_output' }]);
    expect(update('one\ntwo')).toEqual([]);
  });

  it.each([
    [{ result: { content: [] } }, ''],
    [{ result: { content: [{ type: 'text', text: '' }] } }, ''],
    [{ output: '' }, ''],
    [{ content: [] }, ''],
    [{}, 'preview'],
  ] as const)('honors final Pi output %j after progress', (final, expected) => {
    const state = createPiEventNormalizationState();
    const toolCallId = 'call';
    normalizePiRpcEvent({
      type: 'tool_execution_update', toolCallId, partialResult: { content: 'preview' },
    }, state);
    const end = { type: 'tool_execution_end', toolCallId };
    expect(normalizePiRpcEvent({ ...end, ...final }, state)).toEqual([
      expect.objectContaining({ type: 'tool_result', content: expected }),
    ]);
    expect(normalizePiRpcEvent(end, state)).toEqual([expect.objectContaining({ content: '' })]);
  });

  it('stops appending after a rolling snapshot changes and accepts the authoritative result', () => {
    const state = createPiEventNormalizationState();
    const update = (partialResult: string) => normalizePiRpcEvent({
      partialResult: { content: [{ text: partialResult, type: 'text' }] },
      toolCallId: 'bash-rolling',
      toolName: 'bash',
      type: 'tool_execution_update',
    }, state);

    expect(update('line 1\nline 2\n')).toEqual([{
      content: 'line 1\nline 2\n', id: 'bash-rolling', type: 'tool_output',
    }]);
    expect(update('line 2\nline 3\n')).toEqual([]);
    expect(update('line 2\nline 3\nline 4\n')).toEqual([]);
    expect(normalizePiRpcEvent({
      result: { content: [{ text: 'line 3\nline 4\nline 5\n', type: 'text' }] },
      toolCallId: 'bash-rolling',
      type: 'tool_execution_end',
    }, state)).toEqual([expect.objectContaining({
      content: 'line 3\nline 4\nline 5\n', id: 'bash-rolling', type: 'tool_result',
    })]);
  });

  it('normalizes Pi RPC toolName and args to shared renderer tool shapes', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRpcEvent({
      args: { command: 'pwd' },
      toolCallId: 'bash-1',
      toolName: 'bash',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'bash-1',
      input: { command: 'pwd' },
      name: 'Bash',
      type: 'tool_use',
    }]);

    expect(normalizePiRpcEvent({
      args: { pattern: 'src/**/*.ts' },
      toolCallId: 'find-1',
      toolName: 'find',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'find-1',
      input: { pattern: 'src/**/*.ts' },
      name: 'Glob',
      type: 'tool_use',
    }]);
  });

  it('maps Pi web extension tools to shared renderer names', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRpcEvent({
      args: { count: 5, query: 'provider protocol' },
      toolCallId: 'web-search-1',
      toolName: 'web_search',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'web-search-1',
      input: { count: 5, query: 'provider protocol' },
      name: 'WebSearch',
      type: 'tool_use',
    }]);

    expect(normalizePiRpcEvent({
      args: { url: 'https://example.com/reference' },
      toolCallId: 'web-fetch-1',
      toolName: 'web_fetch',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'web-fetch-1',
      input: { url: 'https://example.com/reference' },
      name: 'WebFetch',
      type: 'tool_use',
    }]);
  });

  it('preserves Pi write/edit result payloads for diff extraction', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRpcEvent({
      args: { content: 'new text', path: 'notes/a.md' },
      toolCallId: 'write-1',
      toolName: 'write',
      type: 'tool_execution_start',
    }, state)).toEqual([{
      id: 'write-1',
      input: { content: 'new text', file_path: 'notes/a.md', path: 'notes/a.md' },
      name: 'Write',
      type: 'tool_use',
    }]);

    expect(normalizePiRpcEvent({
      isError: false,
      result: {
        content: [{ text: 'Edited notes/a.md', type: 'text' }],
        details: { diff: '--- a/notes/a.md\n+++ b/notes/a.md\n@@ -1 +1 @@\n-old\n+new' },
      },
      toolCallId: 'write-1',
      toolName: 'write',
      type: 'tool_execution_end',
    }, state)).toEqual([{
      id: 'write-1',
      content: 'Edited notes/a.md',
      isError: false,
      toolUseResult: {
        content: [{ text: 'Edited notes/a.md', type: 'text' }],
        details: { diff: '--- a/notes/a.md\n+++ b/notes/a.md\n@@ -1 +1 @@\n-old\n+new' },
      },
      type: 'tool_result',
    }]);
  });

  it('does not report a successful boundary for failed or cancelled automatic compaction', () => {
    const state = createPiEventNormalizationState();
    const failed = { type: 'compaction_end', errorMessage: 'Summary unavailable' };
    expect(normalizePiRpcEvent(failed, state)).toEqual([
      { type: 'notice', level: 'warning', content: failed.errorMessage },
    ]);
    expect(normalizePiRpcEvent({ ...failed, aborted: true }, state)).toEqual([]);
    expect(normalizePiRpcEvent({ type: 'compaction_end', aborted: true }, state)).toEqual([]);
    expect(normalizePiRpcEvent({ type: 'compaction_end', aborted: false }, state))
      .toEqual([{ type: 'context_compacted' }]);
  });

  it('maps compaction and extension errors', () => {
    const state = createPiEventNormalizationState();
    expect(normalizePiRpcEvent({ type: 'compaction_end' }, state)).toEqual([{ type: 'context_compacted' }]);
    expect(normalizePiRpcEvent({ error: 'extension failed', type: 'extension_error' }, state)).toEqual([{
      content: 'extension failed',
      level: 'warning',
      type: 'notice',
    }]);
  });

  it('names the retry attempt and reason, and stays quiet when the final retry failed', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRpcEvent({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: '529 overloaded' }, state)).toEqual([{
      content: 'Pi is retrying the turn (attempt 1 of 3). 529 overloaded',
      level: 'warning',
      type: 'notice',
    }]);
    expect(normalizePiRpcEvent({ type: 'auto_retry_start' }, state)).toEqual([{
      content: 'Pi is retrying the turn.',
      level: 'warning',
      type: 'notice',
    }]);
    expect(normalizePiRpcEvent({ success: false, type: 'auto_retry_end' }, state)).toEqual([]);
    expect(normalizePiRpcEvent({ success: true, type: 'auto_retry_end' }, state)).toEqual([{
      content: 'Pi retry finished.',
      level: 'info',
      type: 'notice',
    }]);
  });

  it('announces automatic compaction but not a manual one', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRpcEvent({ reason: 'threshold', type: 'compaction_start' }, state)).toEqual([{
      content: 'Pi is compacting the conversation context.',
      level: 'info',
      type: 'notice',
    }]);
    expect(normalizePiRpcEvent({ reason: 'overflow', type: 'compaction_start' }, state)).toHaveLength(1);
    expect(normalizePiRpcEvent({ reason: 'manual', type: 'compaction_start' }, state)).toEqual([]);
    expect(normalizePiRpcEvent({ type: 'compaction_start' }, state)).toEqual([]);
  });

  it('surfaces terminal Pi stop-reason errors', () => {
    const state = createPiEventNormalizationState();

    expect(normalizePiRpcEvent({
      errorMessage: 'Invalid image',
      stopReason: 'error',
      type: 'message_end',
    }, state)).toEqual([{ type: 'error', content: 'Invalid image' }]);

    expect(normalizePiRpcEvent({
      assistant_message_event: {
        error_message: 'Authentication failed',
        stop_reason: 'error',
      },
      type: 'turn_end',
    }, state)).toEqual([{ type: 'error', content: 'Authentication failed' }]);
  });
});
