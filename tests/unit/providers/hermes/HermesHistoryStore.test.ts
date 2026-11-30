import { projectHermesHistory } from '@/providers/hermes/history/HermesHistoryStore';

const patchPath = '/vault/note.md';
const patchHeader = `--- a/${patchPath}\n+++ b/${patchPath}\n`;
const patchDiff = `${patchHeader}@@ -1 +1 @@\n-before\n+after\n`;

describe('Hermes history projection', () => {
  it('omits Hermes internal compaction summaries from restored chat', () => {
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', content: '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---' },
      { id: 2, role: 'assistant', content: 'Normal answer' },
    ], 'session-1');
    expect(messages.map(message => message.content)).toEqual(['Normal answer']);
  });
  it('restores archived turns across repeated compactions without duplicate retained tails', () => {
    const summary = '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---';
    const rows = [
      { id: 1, role: 'user', content: 'one', active: 0, compacted: 1 },
      { id: 2, role: 'assistant', content: 'reply one', active: 0, compacted: 1 },
      { id: 3, role: 'user', content: 'two', timestamp: 3, active: 0, compacted: 1 },
      { id: 4, role: 'assistant', content: 'reply two', timestamp: 4, active: 0, compacted: 1 },
      { id: 5, role: 'user', content: summary, active: 0, compacted: 1 },
      { id: 6, role: 'user', content: 'two', timestamp: 3, active: 0, compacted: 1 },
      { id: 7, role: 'assistant', content: 'reply two', timestamp: 4, active: 0, compacted: 1 },
      { id: 8, role: 'user', content: 'three', timestamp: 8, active: 0, compacted: 1 },
      { id: 9, role: 'assistant', content: 'reply three', timestamp: 9, active: 0, compacted: 1 },
      { id: 10, role: 'user', content: summary, active: 1, compacted: 0 },
      { id: 11, role: 'user', content: 'three', timestamp: 8, active: 1, compacted: 0 },
      { id: 12, role: 'assistant', content: 'reply three', timestamp: 9, active: 1, compacted: 0 },
      { id: 13, role: 'user', content: 'four', active: 1, compacted: 0 },
    ];
    expect(projectHermesHistory(rows, 'session').map(message => message.content))
      .toEqual(['one', 'reply one', 'two', 'reply two', 'three', 'reply three', 'four']);
  });
  it('retains repeated messages when a compaction copy cannot be identified by timestamp', () => {
    const summary = '[CONTEXT COMPACTION — REFERENCE ONLY] summary\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---';
    const rows = [
      { id: 1, role: 'user', content: 'same', timestamp: 1, active: 0, compacted: 1 },
      { id: 2, role: 'user', content: summary, timestamp: 2, active: 1, compacted: 0 },
      { id: 3, role: 'user', content: 'same', timestamp: 3, active: 1, compacted: 0 },
    ];
    expect(projectHermesHistory(rows, 'session').map(message => message.content)).toEqual(['same', 'same']);
  });
  it('does not restore archived messages when rewind history makes the boundary ambiguous', () => {
    const rows = [
      { id: 1, role: 'user', content: 'archived and possibly rewound', active: 0, compacted: 1, hasRewind: 1 },
      { id: 2, role: 'user', content: 'live', active: 1, compacted: 0, hasRewind: 1 },
    ];
    expect(projectHermesHistory(rows, 'session').map(message => message.content)).toEqual(['live']);
  });
  it('restores text, reasoning and tool calls in native row order', () => {
    const messages = projectHermesHistory([
      { id: 1, role: 'user', content: 'Hello', timestamp: 1 },
      { id: 2, role: 'assistant', content: '', reasoning_content: 'Thinking', timestamp: 2,
        tool_calls: JSON.stringify([{ id: 'call-1', function: { name: 'terminal', arguments: '{"command":"pwd"}' } }]) },
      { id: 3, role: 'tool', tool_call_id: 'call-1', content: '/vault', timestamp: 3 },
      { id: 4, role: 'assistant', content: 'Done', timestamp: 4 },
    ], 'session-1');
    expect(messages.map(message => message.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(messages[0].content).toBe('Hello');
    expect(messages[1].contentBlocks).toEqual([{ type: 'thinking', content: 'Thinking' }, { type: 'tool_use', toolId: 'call-1' }]);
    expect(messages[1].toolCalls).toEqual([expect.objectContaining({ id: 'call-1', name: 'terminal', input: { command: 'pwd' }, status: 'unknown', result: '/vault' })]);
    expect(messages[2].content).toBe('Done');
  });
  it('does not mark incomplete historical tools as running or claim an unknown result succeeded', () => {
    const call = { id: 'call-1', function: { name: 'write_file', arguments: '{}' } };
    const rows = [{ id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify([call]), timestamp: 1 }];
    expect(projectHermesHistory(rows, 'session-1')[0].toolCalls?.[0].status).toBe('unknown');
    expect(projectHermesHistory([...rows, { id: 2, role: 'tool', tool_call_id: 'call-1', content: 'error', timestamp: 2 }], 'session-1')[0].toolCalls?.[0].status).toBe('unknown');
  });
  it('restores authoritative Hermes tool successes, failures and denied edits', () => {
    const calls = [
      { id: 'read', function: { name: 'read_file', arguments: '{}' } },
      { id: 'write', function: { name: 'write_file', arguments: '{}' } },
      { id: 'denied', function: { name: 'write_file', arguments: '{}' } },
      { id: 'shell', function: { name: 'terminal', arguments: '{}' } },
      { id: 'missing', function: { name: 'skill_view', arguments: '{}' } },
    ];
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify(calls), timestamp: 1 },
      { id: 2, role: 'tool', tool_call_id: 'read', content: '{"content":"hello","total_lines":1}' },
      { id: 3, role: 'tool', tool_call_id: 'write', content: '{"bytes_written":5}' },
      { id: 4, role: 'tool', tool_call_id: 'denied', content: '{"error":"Edit approval denied by ACP client; file was not modified."}' },
      { id: 5, role: 'tool', tool_call_id: 'shell', content: '{"exit_code":1}' },
    ], 'session-1');
    expect(messages[0].toolCalls?.map(tool => tool.status)).toEqual(['completed', 'completed', 'blocked', 'error', 'unknown']);
  });
  it('restores a deduplicated read as completed', () => {
    const call = { id: 'read', function: { name: 'read_file', arguments: '{}' } };
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify([call]) },
      { id: 2, role: 'tool', tool_call_id: 'read', content: '{"status":"unchanged","dedup":true,"content_returned":false}' },
    ], 'session-1');
    expect(messages[0].toolCalls?.[0].status).toBe('completed');
  });
  it('restores file writes in the shared edit renderer without inventing a diff', () => {
    const call = { id: 'write', function: { name: 'write_file', arguments: '{"path":"note.md","content":"new text"}' } };
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify([call]) },
      { id: 2, role: 'tool', tool_call_id: 'write', content: '{"bytes_written":8}' },
    ], 'session-1');
    expect(messages[0].toolCalls?.[0]).toMatchObject({ name: 'Write', input: { file_path: 'note.md' }, status: 'completed',
      providerPayload: { rawName: 'write_file', rawInput: { path: 'note.md', content: 'new text' } } });
    expect(messages[0].toolCalls?.[0].diffData).toBeUndefined();
  });
  it.each([
    [{ success: true, files_modified: ['note.md'] }, 'completed'],
    [{ success: false, error: 'old_string not found', diff: patchDiff }, 'error'],
    [{ error: 'Edit approval denied by ACP client; file was not modified.', diff: patchDiff }, 'blocked'],
    [{ diff: patchDiff }, 'unknown'],
    [undefined, 'unknown'],
  ])('restores a single-file replacement with its native %s result', (result, status) => {
    const input = { path: 'note.md', old_string: 'before', new_string: 'after' };
    const call = { id: 'edit', function: { name: 'patch', arguments: JSON.stringify(input) } };
    const rows: Record<string, unknown>[] = [{ id: 1, role: 'assistant', tool_calls: JSON.stringify([call]) }];
    if (result) rows.push({ id: 2, role: 'tool', tool_call_id: 'edit', content: JSON.stringify(result) });

    const tool = projectHermesHistory(rows, 'session-1')[0].toolCalls?.[0];
    expect(tool).toMatchObject({ name: 'Edit', input: { file_path: 'note.md' }, status,
      providerPayload: { rawName: 'patch', rawInput: input } });
    expect(tool?.diffData).toBeUndefined();
  });
  it('restores successful line-by-line patches for the resolved file', () => {
    const input = { mode: 'replace', path: 'note.md', old_string: '-- before', new_string: '++ after' };
    const call = { id: 'edit', function: { name: 'patch', arguments: JSON.stringify(input) } };
    const diff = `${patchHeader}@@ -5,2 +5,2 @@\n surrounding text\n--- before\n+++ after\n@@ -12 +12 @@\n-before\n+after`;
    const result = JSON.stringify({ success: true, files_modified: [patchPath], resolved_path: patchPath, diff });
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', tool_calls: JSON.stringify([call]) },
      { id: 2, role: 'tool', tool_call_id: 'edit', content: result },
    ], 'session-1');

    expect(messages[0].toolCalls?.[0]).toMatchObject({
      name: 'Edit', status: 'completed', result,
      diffData: {
        filePath: patchPath,
        diffLines: [
          { type: 'equal', text: 'surrounding text', oldLineNum: 5, newLineNum: 5 },
          { type: 'delete', text: '-- before', oldLineNum: 6 },
          { type: 'insert', text: '++ after', newLineNum: 6 },
          { type: 'delete', text: 'before', oldLineNum: 12 },
          { type: 'insert', text: 'after', newLineNum: 12 },
        ],
        stats: { added: 2, removed: 2 },
      },
    });
  });
  it.each([
    ['different file headers', patchDiff.replaceAll(patchPath, '/vault/wrong.md'), patchPath],
    ['conflicting resolved file', patchDiff, '/vault/wrong.md'],
    ['concatenated lines from missing final newlines', `${patchHeader}@@ -1 +1 @@\n-before+after`, patchPath],
    ['extra file patch', `${patchDiff}${patchDiff}`, patchPath],
  ])('keeps the completed card without a diff for %s', (_scenario, diff, resolvedPath) => {
    const call = { id: 'edit', function: { name: 'patch', arguments: JSON.stringify({ path: patchPath }) } };
    const result = JSON.stringify({ success: true, files_modified: [patchPath], resolved_path: resolvedPath, diff });
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', tool_calls: JSON.stringify([call]) },
      { id: 2, role: 'tool', tool_call_id: 'edit', content: result },
    ], 'session-1');

    expect(messages[0].toolCalls?.[0]).toMatchObject({ name: 'Edit', status: 'completed', result });
    expect(messages[0].toolCalls?.[0].diffData).toBeUndefined();
  });
  it('keeps ambiguous and multi-file patch operations in their native presentation', () => {
    const inputs = [{ mode: 'patch', path: 'note.md', patch: '*** Begin Patch' }, { mode: 'replace', path: 'note.md' }];
    const calls = inputs.map((input, index) => ({ id: `patch-${index}`, function: { name: 'patch', arguments: JSON.stringify(input) } }));
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', tool_calls: JSON.stringify(calls) },
      { id: 2, role: 'tool', tool_call_id: 'patch-1', content: '{"success":true,"files_modified":["note.md","another.md"]}' },
    ], 'session-1');

    expect(messages[0].toolCalls?.map(tool => [tool.name, tool.input])).toEqual(inputs.map(input => ['patch', input]));
  });
  it('associates reused tool IDs with their own results in row order', () => {
    const call = { id: 'reused', function: { name: 'write_file', arguments: '{}' } };
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify([call]) },
      { id: 2, role: 'tool', tool_call_id: 'reused', content: '{"error":"Edit approval denied by ACP client; file was not modified."}' },
      { id: 3, role: 'assistant', content: '', tool_calls: JSON.stringify([call]) },
      { id: 4, role: 'tool', tool_call_id: 'reused', content: '{"bytes_written":5}' },
    ], 'session-1');
    expect(messages.map(message => message.toolCalls?.[0].status)).toEqual(['blocked', 'completed']);
  });
  it('does not attach a later reused ID result to an unfinished earlier call', () => {
    const call = { id: 'reused', function: { name: 'write_file', arguments: '{}' } };
    const messages = projectHermesHistory([
      { id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify([call]) },
      { id: 2, role: 'assistant', content: '', tool_calls: JSON.stringify([call]) },
      { id: 3, role: 'tool', tool_call_id: 'reused', content: '{"bytes_written":5}' },
    ], 'session-1');
    expect(messages.map(message => message.toolCalls?.[0].status)).toEqual(['unknown', 'completed']);
  });
  it('keeps file tool descriptions readable after restoring a conversation', () => {
    const messages = projectHermesHistory([{ id: 1, role: 'assistant', content: '', tool_calls: JSON.stringify([
      { id: 'call-1', function: { name: 'read_file', arguments: '{"path":"notes/example.md"}' } },
      { id: 'call-2', function: { name: 'write_file', arguments: '{"path":"notes/output.md","content":"x"}' } },
    ]), timestamp: 1 }], 'session-1');
    expect(messages[0].toolCalls?.map(tool => tool.presentation)).toEqual([
      { name: 'read', summary: 'notes/example.md' }, { name: 'write', summary: 'notes/output.md' },
    ]);
  });
  it('restores text and inline image attachments from Hermes structured content', () => {
    const content = '\0json:' + JSON.stringify([{ type: 'text', text: 'Look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }]);
    const messages = projectHermesHistory([{ id: 4, role: 'user', content, timestamp: 1 }], 'session-1');
    expect(messages[0].content).toBe('Look');
    expect(messages[0].images).toEqual([expect.objectContaining({ mediaType: 'image/png', data: 'aGVsbG8=', size: 5 })]);
  });

});
