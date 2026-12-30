import {
  TOOL_CLOSE_AGENT,
  TOOL_LIST_AGENTS,
  TOOL_SEND_MESSAGE,
  TOOL_SPAWN_AGENT,
  TOOL_WORKFLOW,
} from '@/core/tools/toolNames';
import {
  antigravityPermissionWarning,
  antigravitySubagentAdapter,
  normalizeAntigravityToolInput,
  normalizeAntigravityToolName,
  normalizeAntigravityToolResult,
  presentAntigravityUpdate,
  readAntigravityHookNotice,
  stripAntigravityResultHeader,
} from '@/providers/antigravity/normalization/antigravityToolNormalization';

describe('normalizeAntigravityToolName', () => {
  it('keeps the same vault identity for eager, display-only and deferred calls', () => {
    const expected = 'mcp__claudian_obsidian__vault';
    expect(normalizeAntigravityToolName('mcp_claudian_obsidian_vault')).toBe(expected);
    expect(normalizeAntigravityToolName('Run mcp_claudian_obsidian_vault')).toBe(expected);
    expect(normalizeAntigravityToolName('call_mcp_tool', { ServerName: 'claudian_obsidian', ToolName: 'vault' })).toBe(expected);
    expect(normalizeAntigravityToolName('mcp_other_vault')).toBe('mcp_other_vault');
  });

  it('presents subagent and workflow tools as the shared tools that render them', () => {
    expect(normalizeAntigravityToolName('invoke_subagent', { Role: 'reviewer' })).toBe(TOOL_SPAWN_AGENT);
    expect(normalizeAntigravityToolName('send_message', { Message: 'go' })).toBe(TOOL_SEND_MESSAGE);
    expect(normalizeAntigravityToolName('run_workflow', { Script: 'print(1)' })).toBe(TOOL_WORKFLOW);
    expect(normalizeAntigravityToolName('manage_subagents', { Action: 'list' })).toBe(TOOL_LIST_AGENTS);
    expect(normalizeAntigravityToolName('manage_subagents', { Action: 'list_peers' })).toBe(TOOL_LIST_AGENTS);
    expect(normalizeAntigravityToolName('manage_subagents', { Action: 'kill' })).toBe(TOOL_CLOSE_AGENT);
    expect(normalizeAntigravityToolName('manage_subagents', { Action: 'kill_all' })).toBe(TOOL_CLOSE_AGENT);
  });
});

describe('normalizeAntigravityToolInput', () => {
  it('projects the arguments the shared presentations read', () => {
    expect(normalizeAntigravityToolInput('invoke_subagent', { Prompt: 'Check it', Role: 'reviewer' }))
      .toMatchObject({ message: 'Check it', target: 'reviewer' });
    // Recipients are conversation ids, so only the message is shown.
    expect(normalizeAntigravityToolInput('send_message', { Message: 'Go on', Target: 'sub-1' }))
      .toMatchObject({ message: 'Go on' });
    expect(normalizeAntigravityToolInput('run_workflow', { Description: 'Build the site', Script: 'print(1)' }))
      .toMatchObject({ code: 'print(1)', language: 'Python', title: 'Build the site' });
  });
});

describe('normalizeAntigravityToolResult', () => {
  it('strips agy result timestamps from a live command result', () => {
    const output = 'Created At: 2026-01-01T00:00:00+00:00\nCompleted At: 2026-01-01T00:00:01+00:00\n'
      + 'Command exited with code 1.\n\nCommand output:\nboom\n';

    expect(normalizeAntigravityToolResult('run_command', output, { exit_code: 1, output }))
      .toEqual({ content: 'exit: 1\nboom', isError: true });
  });

  it('strips Windows line endings in the result header', () => {
    const output = 'Created At: 2026-01-01T00:00:00+00:00\r\nCompleted At: 2026-01-01T00:00:01+00:00\r\n'
      + 'Command exited with code 0.\r\n\r\nCommand output:\nok\n';

    expect(normalizeAntigravityToolResult('run_command', output, output))
      .toEqual({ content: 'ok', isError: false });
  });

  it('keeps a header-shaped line that an MCP server produced', () => {
    const text = 'Created At: 2026-01-01\n{"hits":1}';

    expect(normalizeAntigravityToolResult('call_mcp_tool', text, text))
      .toEqual({ content: text, isError: false });
  });

  it('drops receipts that carry only conversation ids', () => {
    expect(normalizeAntigravityToolResult('invoke_subagent', 'Created the following subagent:\nconversation_id: sub-1', undefined))
      .toEqual({ content: '', isError: false });
    expect(normalizeAntigravityToolResult('send_message', 'Message sent to "sub-1".', undefined))
      .toEqual({ content: '', isError: false });
  });

  it('lists subagents by role and state instead of raw JSON', () => {
    const content = 'You have 2 active subagent(s):\n'
      + '[{"conversation_id":"sub-1","role":"reviewer","state":"running"},'
      + '{"conversation_id":"sub-2","role":"writer","state":"completed"}]';
    expect(normalizeAntigravityToolResult('manage_subagents', content, undefined))
      .toEqual({ content: 'reviewer (running)\nwriter (completed)', isError: false });
    expect(normalizeAntigravityToolResult('manage_subagents', 'You have 0 active subagent(s):\n[]', undefined))
      .toEqual({ content: 'You have 0 active subagent(s):\n[]', isError: false });
  });
});

describe('antigravitySubagentAdapter', () => {
  it('extracts conversationId from JSON and plain-text spawn outputs', () => {
    expect(antigravitySubagentAdapter.extractSpawnResult('', {
      id: 'call-1',
      name: TOOL_SPAWN_AGENT,
      input: { Role: 'Reviewer' },
      status: 'completed',
      providerPayload: { rawName: 'invoke_subagent', rawOutput: 'Created the following subagent:\n{"conversationId":"child-1"}' },
    })).toEqual({ agentId: 'child-1' });

    const info = antigravitySubagentAdapter.buildSubagentInfo({
      id: 'call-2',
      name: TOOL_SPAWN_AGENT,
      input: { Role: 'Writer' },
      status: 'completed',
      providerPayload: { rawName: 'invoke_subagent', rawOutput: 'Created the following subagent:\nconversation_id: child-2' },
    }, []);
    expect(info.agentId).toBe('child-2');
    expect(info.description).toBe('Writer');
  });
});

describe('presentAntigravityUpdate', () => {
  it('presents an unseen tool update as the call it completes', () => {
    const seen = new Set<string>();
    const update = {
      name: 'run_command',
      rawInput: { CommandLine: 'echo done' },
      sessionUpdate: 'tool_call_update' as const,
      status: 'completed' as const,
      toolCallId: 'background-command',
    };

    const presented = presentAntigravityUpdate(seen, update);

    expect(presented).toMatchObject({
      sessionUpdate: 'tool_call',
      title: 'run_command',
      toolCallId: 'background-command',
    });
    expect(seen).toEqual(new Set(['background-command']));
  });

  it('keeps later updates for a call the turn already saw', () => {
    const seen = new Set(['call-1']);
    const update = {
      name: 'write_file',
      sessionUpdate: 'tool_call_update' as const,
      status: 'completed' as const,
      toolCallId: 'call-1',
    };

    expect(presentAntigravityUpdate(seen, update)).toMatchObject({
      sessionUpdate: 'tool_call_update',
      title: 'write_file',
    });
  });

  it('exposes the provider warning attached to a persistent approval', () => {
    expect(antigravityPermissionWarning({
      _meta: {
        'agy.security.warning': {
          message: 'Future shell calls may run without asking.',
        },
      },
      kind: 'allow_always',
      name: 'Always allow',
      optionId: 'always',
    })).toBe('Future shell calls may run without asking.');
    expect(antigravityPermissionWarning({
      kind: 'allow_once',
      name: 'Allow once',
      optionId: 'once',
    })).toBeUndefined();
  });
});

describe('hook-rewritten tool results', () => {
  it('reads and strips pre-tool hook notices while preserving command exit codes', () => {
    const raw = [
      'Created At: 2026-12-23T00:00:00Z',
      'A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine',
      '',
      'Duration: 1s',
      'Command exited with code 2.',
      'Command output:',
      'boom',
    ].join('\n');

    expect(readAntigravityHookNotice(raw)).toBe(
      'A pre-tool hook changed the arguments of this tool call before it ran. Changed: CommandLine',
    );
    expect(stripAntigravityResultHeader(raw)).toBe('Duration: 1s\nCommand exited with code 2.\nCommand output:\nboom');
    expect(normalizeAntigravityToolResult('run_command', raw, { output: raw })).toEqual({
      content: 'exit: 2\nboom',
      isError: true,
    });
    expect(normalizeAntigravityToolResult('run_command', 'rewritten by post-tool hook', { exit_code: 3 })).toEqual({
      content: 'exit: 3\nrewritten by post-tool hook',
      isError: true,
    });
  });
});
