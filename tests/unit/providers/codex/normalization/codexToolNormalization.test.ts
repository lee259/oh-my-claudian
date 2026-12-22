import {
  codexScriptToolNamesMatch,
  decodeCodexExecEnvelope,
  decodeCodexExecEnvelopeCalls,
  isCodexToolOutputError,
  normalizeCodexMcpToolCompletion,
  normalizeCodexMcpToolInput,
  normalizeCodexMcpToolName,
  normalizeCodexMcpToolState,
  normalizeCodexToolCall,
  normalizeCodexToolInput,
  normalizeCodexToolName,
  normalizeCodexToolResult,
  parseCodexArguments,
  stringifyCodexToolOutput,
} from '@/providers/codex/normalization/codexToolNormalization';

describe('normalizeCodexToolName', () => {
  it.each([
    ['command_execution', 'Bash'],
    ['shell_command', 'Bash'],
    ['exec_command', 'Bash'],
    ['update_plan', 'TodoWrite'],
    ['request_user_input', 'AskUserQuestion'],
    ['request_user_input_async', 'AskUserQuestion'],
    ['view_image', 'Read'],
    ['web_search', 'WebSearch'],
    ['web_search_call', 'WebSearch'],
    ['file_change', 'apply_patch'],
  ])('maps %s to %s', (raw, expected) => {
    expect(normalizeCodexToolName(raw)).toBe(expected);
  });

  it.each([
    'apply_patch',
    'write_stdin',
    'spawn_agent',
    'send_input',
    'wait',
    'wait_agent',
    'resume_agent',
    'close_agent',
  ])('preserves native tool %s', (name) => {
    expect(normalizeCodexToolName(name)).toBe(name);
  });

  it('passes through unknown tool names', () => {
    expect(normalizeCodexToolName('custom_tool')).toBe('custom_tool');
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])(
    'preserves the custom tool name %s', (name) => {
      expect(normalizeCodexToolName(name)).toBe(name);
    },
  );

  it('returns "tool" for undefined', () => {
    expect(normalizeCodexToolName(undefined)).toBe('tool');
  });
});

describe('normalizeCodexToolInput', () => {
  it('normalizes exec_command to { command }', () => {
    const result = normalizeCodexToolInput('exec_command', { command: 'ls -la' });
    expect(result).toEqual({ command: 'ls -la' });
  });

  it('normalizes shell_command with cmd to { command }', () => {
    const result = normalizeCodexToolInput('shell_command', { cmd: 'pwd' });
    expect(result).toEqual({ command: 'pwd' });
  });

  it('normalizes update_plan to TodoWrite-compatible todos', () => {
    const result = normalizeCodexToolInput('update_plan', {
      plan: [
        { id: '1', title: 'Fix bug', status: 'completed' },
        { id: '2', title: 'Run tests', status: 'in_progress' },
      ],
    });

    expect(result.todos).toEqual([
      { id: '1', content: 'Fix bug', activeForm: 'Fix bug', status: 'completed' },
      { id: '2', content: 'Run tests', activeForm: 'Run tests', status: 'in_progress' },
    ]);
  });

  it('normalizes update_plan with step field (real Codex format)', () => {
    const result = normalizeCodexToolInput('update_plan', {
      plan: [
        { step: 'Gather requirements', status: 'in_progress' },
        { step: 'Write code', status: 'pending' },
        { step: 'Deploy', status: 'pending' },
      ],
    });

    expect(result.todos).toEqual([
      { id: '', content: 'Gather requirements', activeForm: 'Gather requirements', status: 'in_progress' },
      { id: '', content: 'Write code', activeForm: 'Write code', status: 'pending' },
      { id: '', content: 'Deploy', activeForm: 'Deploy', status: 'pending' },
    ]);
  });

  it('normalizes request_user_input questions', () => {
    const result = normalizeCodexToolInput('request_user_input', {
      questions: [{
        question: 'Update tests?',
        id: 'q1',
        options: [
          { label: 'Yes', description: 'Update tests too' },
          { label: 'No', description: 'Leave tests alone' },
        ],
        multi_select: true,
      }],
    });

    expect(result.questions).toEqual([
      {
        question: 'Update tests?',
        id: 'q1',
        header: 'Q1',
        options: [
          { label: 'Yes', description: 'Update tests too' },
          { label: 'No', description: 'Leave tests alone' },
        ],
        multiSelect: true,
      },
    ]);
  });

  it('preserves secret question flags', () => {
    const result = normalizeCodexToolInput('request_user_input', {
      questions: [{ id: 'token', question: 'Enter API token', isSecret: true }],
    });

    expect(result.questions).toEqual([
      { question: 'Enter API token', id: 'token', header: 'Q1', options: [], multiSelect: false, isSecret: true },
    ]);
  });

  it('normalizes async request_user_input as a user-message question', () => {
    expect(normalizeCodexToolInput('request_user_input_async', {
      questions: [{ title: 'Which check?', options: ['History', 'Rendering'] }],
    })).toEqual({
      questions: [{
        question: 'Which check?',
        header: 'Q1',
        options: [
          { label: 'History', description: '' },
          { label: 'Rendering', description: '' },
        ],
        multiSelect: false,
        id: '0',
        isOther: true,
      }],
      replyMode: 'user-message',
    });
  });

  it('normalizes shell command arrays into a single command string', () => {
    const result = normalizeCodexToolInput('shell', {
      command: ['bash', '-lc', 'git log -1 --stat'],
    });
    expect(result).toEqual({ command: 'bash -lc git log -1 --stat' });
  });

  it('normalizes view_image path to file_path', () => {
    const result = normalizeCodexToolInput('view_image', { path: '/tmp/img.png' });
    expect(result.file_path).toBe('/tmp/img.png');
  });

  it('normalizes web_search_call with action.query', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: { query: 'obsidian api' },
    });
    expect(result).toEqual({ actionType: 'search', query: 'obsidian api' });
  });

  it('normalizes web_search with query', () => {
    const result = normalizeCodexToolInput('web_search', { query: 'test' });
    expect(result).toEqual({ actionType: 'search', query: 'test' });
  });

  it('normalizes web_search_call open_page actions', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: { type: 'open_page', url: 'https://example.com/docs' },
    });
    expect(result).toEqual({ actionType: 'open_page', url: 'https://example.com/docs' });
  });

  it('normalizes web_search_call find_in_page actions', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: {
        type: 'find_in_page',
        url: 'https://example.com/docs',
        pattern: 'tools',
      },
    });
    expect(result).toEqual({
      actionType: 'find_in_page',
      url: 'https://example.com/docs',
      pattern: 'tools',
    });
  });

  it('deduplicates web_search queries and preserves the primary query', () => {
    const result = normalizeCodexToolInput('web_search_call', {
      action: {
        type: 'search',
        query: 'obsidian plugin API',
        queries: ['obsidian plugin API', 'obsidian plugin API', 'obsidian docs'],
      },
    });
    expect(result).toEqual({
      actionType: 'search',
      query: 'obsidian plugin API',
      queries: ['obsidian plugin API', 'obsidian docs'],
    });
  });

  it('preserves apply_patch input', () => {
    const input = { patch: '*** Update File: foo.ts\n...', changes: [{ path: 'foo.ts', kind: 'update' }] };
    const result = normalizeCodexToolInput('apply_patch', input);
    expect(result).toEqual(input);
  });

  it('normalizes raw apply_patch input into patch text', () => {
    const result = normalizeCodexToolInput('apply_patch', {
      raw: '*** Begin Patch\n*** Update File: foo.ts\n*** End Patch',
    });
    expect(result).toEqual({
      patch: '*** Begin Patch\n*** Update File: foo.ts\n*** End Patch',
    });
  });

  it('preserves spawn_agent input', () => {
    const input = { message: 'Do something', agent_type: 'code-writer' };
    const result = normalizeCodexToolInput('spawn_agent', input);
    expect(result).toEqual(input);
  });
});

describe('normalizeCodexToolCall', () => {
  it('unwraps exec envelopes containing exec_command as Bash', () => {
    const command = 'rg -n "TODO" src';
    const source = `const r = await tools.exec_command({cmd:${JSON.stringify(command)},workdir:"/vault"}); text(r.output);`;

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'Bash',
      input: { command },
    });
  });

  it('preserves literal shell substitutions inside a static template', () => {
    const source = 'text(await tools.exec_command({cmd:`printf "%s" "\\${HOME}"`}));';

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'Bash',
      input: { command: 'printf "%s" "${HOME}"' },
    });
  });

  it('leaves a template with JavaScript interpolation opaque', () => {
    const source = 'text(await tools.exec_command({cmd:`echo ${tools.other()}`}));';

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it.each([
    'tools.apply_patch("header" + item.name + "end")',
    'tools.apply_patch("header", value)',
    'let patch = "header"; tools.apply_patch(patch + value)',
    'let patch = "header" + value; tools.apply_patch(patch)',
    'let patch = "header"; patch += value; tools.apply_patch(patch)',
    'let patch = "header"; patch += "body" + value; tools.apply_patch(patch)',
    'let patch = "header"; patch = value; tools.apply_patch(patch)',
    'let patch = "header"; for (; patch += "body";) break; tools.apply_patch(patch)',
    'let patch = "header"; if (enabled) patch += "body"; tools.apply_patch(patch)',
    'let patch = "header"; { let patch = "other"; } tools.apply_patch(patch)',
  ])('keeps an uncertain patch as its original script: %s', raw => {
    expect(normalizeCodexToolCall('exec', { raw })).toEqual({ name: 'exec', input: { raw } });
  });

  it('keeps parentheses inside literal patch text', () => {
    expect(normalizeCodexToolCall('exec', { raw: 'tools.apply_patch(")")' }))
      .toEqual({ name: 'apply_patch', input: { patch: ')' } });
  });

  it('unwraps exec envelopes containing apply_patch as a native patch', () => {
    const patch = '*** Begin Patch\n*** Update File: note.md\n@@\n-old\n+new\n*** End Patch';
    const source = `const patch = ${JSON.stringify(patch)};\ntext(await tools.apply_patch(patch));`;

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'apply_patch',
      input: { patch },
    });
  });

  it('preserves exec when an envelope contains multiple nested tool calls', () => {
    const source = [
      'const first = await tools.exec_command({cmd:"pwd"});',
      'const second = await tools.exec_command({cmd:"ls"});',
      'text(first.output + second.output);',
    ].join('\n');

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('decodes every supported tool from a multi-call exec envelope', () => {
    const source = [
      'const first = await tools.exec_command({cmd:"pwd"});',
      'const second = await tools.exec_command({cmd:"ls"});',
      'text(first.output);',
      'text(second.output);',
    ].join('\n');

    expect(decodeCodexExecEnvelope({ raw: source })).toEqual([
      { name: 'Bash', input: { command: 'pwd' } },
      { name: 'Bash', input: { command: 'ls' } },
    ]);
  });

  it('decodes static view_image calls from an exec envelope', () => {
    const source = [
      'const first = await tools.view_image({path:"/tmp/first.png",detail:"original"});',
      'image(first.image_url);',
      'const second = await tools.view_image({path:"/tmp/second.png",detail:"high"});',
      'image(second.image_url);',
    ].join('\n');

    expect(decodeCodexExecEnvelope({ raw: source })).toEqual([
      {
        name: 'Read',
        input: { path: '/tmp/first.png', detail: 'original', file_path: '/tmp/first.png' },
        presentation: { name: 'ViewImage' },
      },
      {
        name: 'Read',
        input: { path: '/tmp/second.png', detail: 'high', file_path: '/tmp/second.png' },
        presentation: { name: 'ViewImage' },
      },
    ]);
  });

  it('decodes static update_plan calls from an exec envelope', () => {
    const source = [
      'const result = await tools.update_plan({',
      '  explanation:"Starting work",',
      '  plan:[{step:"Inspect files",status:"in_progress"}]',
      '});',
      'text(result);',
    ].join('\n');

    expect(decodeCodexExecEnvelope({ raw: source })).toEqual([{
      name: 'TodoWrite',
      input: {
        todos: [{
          id: '',
          content: 'Inspect files',
          activeForm: 'Inspect files',
          status: 'in_progress',
        }],
      },
    }]);
  });

  it('preserves exec when another nested tool accompanies exec_command', () => {
    const source = [
      'await tools.update_plan({plan:[]});',
      'const result = await tools.exec_command({cmd:"pwd"});',
      'text(result.output);',
    ].join('\n');

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('preserves exec when unsupported tools access accompanies exec_command', () => {
    const source = [
      'await tools["update_plan"]({plan:[]});',
      'const result = await tools.exec_command({cmd:"pwd"});',
      'text(result.output);',
    ].join('\n');

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('ignores tool-like text inside command string literals', () => {
    const command = 'rg -n "tools.exec_command(" src';
    const source = `const result = await tools.exec_command({cmd:${JSON.stringify(command)}}); text(result.output);`;

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'Bash',
      input: { command },
    });
  });

  it('does not unwrap tool-like text that is never invoked', () => {
    const source = 'const example = \'tools.exec_command({cmd:"pwd"})\'; text(example);';

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });

  it('does not read cmd from a later argument', () => {
    const source = 'const options = {}; const result = await tools.exec_command(options, {cmd:"pwd"}); text(result.output);';

    expect(normalizeCodexToolCall('exec', { raw: source })).toEqual({
      name: 'exec',
      input: { raw: source },
    });
  });
});

describe('Codex MCP normalization helpers', () => {
  it('normalizes MCP tool names', () => {
    expect(normalizeCodexMcpToolName('filesystem', 'read_file')).toBe('mcp__filesystem__read_file');
  });

  it('normalizes MCP arguments from string and object inputs', () => {
    expect(normalizeCodexMcpToolInput('{"path":"README.md"}')).toEqual({ path: 'README.md' });
    expect(normalizeCodexMcpToolInput({ path: 'README.md' })).toEqual({ path: 'README.md' });
  });

  it('normalizes MCP completed state with structured text results', () => {
    expect(normalizeCodexMcpToolState(
      'completed',
      { content: [{ text: 'line 1' }, { text: 'line 2' }] },
      undefined,
    )).toEqual({
      isTerminal: true,
      isError: false,
      status: 'completed',
      result: 'line 1\nline 2',
    });
  });

  it('shows structured-only MCP results', () => {
    expect(normalizeCodexMcpToolState(
      'completed',
      { content: null, structuredContent: { saved: true, path: 'notes/plan.md' } },
      undefined,
    )).toEqual({
      isTerminal: true,
      isError: false,
      status: 'completed',
      result: '{\n  "saved": true,\n  "path": "notes/plan.md"\n}',
    });
  });

  it('keeps MCP structured content beside result text', () => {
    expect(normalizeCodexMcpToolState(
      'completed',
      { content: [{ type: 'text', text: 'Action completed.' }], structuredContent: { content: 'use std::collections::HashMap;\n' } },
      undefined,
    ).result).toBe('Action completed.\n\n{\n  "content": "use std::collections::HashMap;\\n"\n}');
  });

  it('drops an empty structured payload beside text', () => {
    expect(normalizeCodexMcpToolState(
      'completed',
      { content: [{ type: 'text', text: 'Action completed.' }], structuredContent: {} },
      undefined,
    ).result).toBe('Action completed.');
  });

  it.each(['Permission denied', { message: 'Permission denied' }])('preserves native MCP error details: %j', error => {
    expect(normalizeCodexMcpToolState(
      'failed',
      undefined,
      error,
    )).toEqual({
      isTerminal: true,
      isError: true,
      status: 'error',
      result: 'Permission denied',
    });
  });

  it.each([null, { message: 42 }, ['error'], { detail: 'not a native message' }])('ignores malformed MCP errors: %j', error => {
    expect(normalizeCodexMcpToolState('completed', { content: [{ text: 'Saved' }] }, error)).toEqual({
      isTerminal: true,
      isError: false,
      status: 'completed',
      result: 'Saved',
    });
  });
});

describe('normalizeCodexToolResult', () => {
  it('normalizes accepted async question results', () => {
    expect(normalizeCodexToolResult('AskUserQuestion', '{"accepted":true}'))
      .toBe('Question sent. Awaiting your reply.');
  });
  it('unwraps JSON { output: "..." } for Bash', () => {
    const result = normalizeCodexToolResult('Bash', '{"output":"hello world"}');
    expect(result).toBe('hello world');
  });

  it('strips Output:\\n prefix for Bash', () => {
    const result = normalizeCodexToolResult('Bash', 'Exit code: 0\nOutput:\nfile.txt');
    expect(result).toBe('file.txt');
  });

  it('unwraps JSON and then strips Output prefix', () => {
    const result = normalizeCodexToolResult('Bash', '{"output":"Exit code: 0\\nOutput:\\nresult"}');
    expect(result).toBe('result');
  });

  it('does not modify non-terminal tool results', () => {
    const result = normalizeCodexToolResult('apply_patch', '{"output":"something"}');
    expect(result).toBe('{"output":"something"}');
  });

  it('normalizes write_stdin results', () => {
    const result = normalizeCodexToolResult('write_stdin', '{"output":"done"}');
    expect(result).toBe('done');
  });

  it('passes through empty strings', () => {
    expect(normalizeCodexToolResult('Bash', '')).toBe('');
  });
});

describe('isCodexToolOutputError', () => {
  it('detects non-zero exit code', () => {
    expect(isCodexToolOutputError('Exit code: 1\nOutput:\nerror')).toBe(true);
  });

  it('detects "Process exited with code" format', () => {
    expect(isCodexToolOutputError('Process exited with code 127')).toBe(true);
  });

  it('returns false for exit code 0', () => {
    expect(isCodexToolOutputError('Exit code: 0\nOutput:\nok')).toBe(false);
  });

  it('returns false when no exit code pattern', () => {
    expect(isCodexToolOutputError('Search complete')).toBe(false);
  });

  it('detects Error: prefix', () => {
    expect(isCodexToolOutputError('Error: permission denied')).toBe(true);
  });

  it('detects lowercase error: prefix', () => {
    expect(isCodexToolOutputError('error: file not found')).toBe(true);
  });

  it('detects JSON error wrapper', () => {
    expect(isCodexToolOutputError('{"error":"not found"}')).toBe(true);
  });

  it('does not false-positive on normal output mentioning error', () => {
    expect(isCodexToolOutputError('Fixed the error in line 5')).toBe(false);
  });

  it('does not false-positive on exit code 0', () => {
    expect(isCodexToolOutputError('Exit code: 0\nOutput:\nall good')).toBe(false);
  });
});

describe('parseCodexArguments', () => {
  it('parses valid JSON object', () => {
    expect(parseCodexArguments('{"command":"ls"}')).toEqual({ command: 'ls' });
  });

  it('wraps non-object JSON', () => {
    expect(parseCodexArguments('"hello"')).toEqual({ value: 'hello' });
  });

  it('wraps unparseable string', () => {
    expect(parseCodexArguments('not json')).toEqual({ raw: 'not json' });
  });

  it('returns empty object for undefined', () => {
    expect(parseCodexArguments(undefined)).toEqual({});
  });
});


describe('Codex image-only output projection', () => {
  it('does not copy image payloads into result text and retains non-image structure', () => {
    const image = { type: 'input_image', image_url: 'data:image/png;base64,private-payload' };
    expect(stringifyCodexToolOutput([image])).toBe('');
    expect(stringifyCodexToolOutput([image, { type: 'metadata', count: 1 }])).toBe('[{"type":"metadata","count":1}]');
    expect(stringifyCodexToolOutput([image, { type: 'text', text: 'Visible output' }])).toBe('Visible output');
  });
});


describe('Codex code-mode apply_patch fragments', () => {
  const header = '*** Begin Patch\n';
  const rest = '*** Add File: note.md\n+body\n*** End Patch';

  it('joins mutable patch appends after the declaration', () => {
    const source = `let patch = ${JSON.stringify(header)}; patch += ${JSON.stringify(rest)}; text(await tools.apply_patch(patch));`;
    const [call] = decodeCodexExecEnvelopeCalls({ raw: source }) ?? [];
    expect(call?.name).toBe('apply_patch');
    expect(call?.input).toEqual({ patch: header + rest });
  });

  it('ignores appends that precede the declaration', () => {
    const source = `patch += ${JSON.stringify('WRONG')}; var patch = ${JSON.stringify(header)}; patch += ${JSON.stringify(rest)}; text(await tools.apply_patch(patch));`;
    const [call] = decodeCodexExecEnvelopeCalls({ raw: source }) ?? [];
    expect(call?.input).toEqual({ patch: header + rest });
  });
});


describe('Codex MCP completion', () => {
  it('matches Code Mode MCP names against dotted native names', () => {
    expect(codexScriptToolNamesMatch(
      'mcp__codex_apps__github_fetch',
      'mcp__codex_apps__github.fetch',
    )).toBe(true);
    expect(codexScriptToolNamesMatch(
      'mcp__codex_apps__github_fetch',
      'mcp__codex_apps__github_search',
    )).toBe(false);
  });

  it('returns real text results for completed calls', () => {
    expect(normalizeCodexMcpToolCompletion('completed', { content: [{ type: 'text', text: 'ok' }] }))
      .toEqual({ result: 'ok', isError: false });
  });

  it('falls back to Failed when a failed call has no message', () => {
    expect(normalizeCodexMcpToolCompletion('failed', undefined, undefined))
      .toEqual({ result: 'Failed', isError: true });
  });

  it('treats Codex Code Mode "Script failed" / "Script error:" outputs as tool errors', () => {
    expect(isCodexToolOutputError(
      'Script failed\nWall time 0.2 seconds\nOutput:\nScript error:\napply_patch verification failed: Failed to find expected lines',
    )).toBe(true);
    expect(isCodexToolOutputError('Script completed\nWall time 0.1 seconds\nOutput:\nOK')).toBe(false);
  });
});
