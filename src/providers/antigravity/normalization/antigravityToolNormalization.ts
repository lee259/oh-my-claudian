import { OBSIDIAN_WORKSPACE_MCP_TOOL_NAME } from '@/core/obsidian/ObsidianWorkspaceTool';
import type { ProviderSubagentLifecycleAdapter } from '@/core/providers/types';
import {
  TOOL_ASK_USER_QUESTION,
  TOOL_BASH,
  TOOL_BASH_OUTPUT,
  TOOL_CLOSE_AGENT,
  TOOL_EDIT,
  TOOL_GENERATE_IMAGE,
  TOOL_KILL_SHELL,
  TOOL_LIST_AGENTS,
  TOOL_LIST_MCP_RESOURCES,
  TOOL_MANAGE_TASKS,
  TOOL_READ,
  TOOL_READ_MCP_RESOURCE,
  TOOL_SEND_MESSAGE,
  TOOL_SPAWN_AGENT,
  TOOL_WEB_SEARCH,
  TOOL_WORKFLOW,
  TOOL_WRITE,
  TOOL_WRITE_STDIN,
} from '@/core/tools/toolNames';
import type { AskUserAnswers, ToolProviderPayload } from '@/core/types';
import type { SDKToolUseResult } from '@/core/types/diff';
import type { ACPSessionNotification } from '@/providers/acp';
import {
  type AcpPermissionOption,
  type ACPResolvedToolRawName,
  ACPToolStreamAdapter,
} from '@/providers/acp';

const CREATED_SUBAGENT_ID_PATTERN = /^Created the following subagent:[\s\S]*?(?:"(?:conversationId|conversation_id)"\s*:\s*"([\w-]+)"|conversation_id:\s*([\w-]+))/;

function extractAntigravitySubagentId(rawContent?: string, rawOutput?: unknown): string | undefined {
  const candidates: string[] = [];
  if (typeof rawContent === 'string' && rawContent) candidates.push(rawContent);
  if (typeof rawOutput === 'string' && rawOutput) candidates.push(rawOutput);
  if (isRecord(rawOutput)) {
    if (typeof rawOutput.conversationId === 'string' && rawOutput.conversationId.trim()) {
      return rawOutput.conversationId.trim();
    }
    if (typeof rawOutput.conversation_id === 'string' && rawOutput.conversation_id.trim()) {
      return rawOutput.conversation_id.trim();
    }
    if (typeof rawOutput.output === 'string' && rawOutput.output) candidates.push(rawOutput.output);
  }
  for (const text of candidates) {
    const match = CREATED_SUBAGENT_ID_PATTERN.exec(text);
    const id = match?.[1] ?? match?.[2];
    if (id) return id;
  }
  return undefined;
}

/**
 * Exposes live Antigravity `invoke_subagent` calls to the shared subagent strip
 * and transcript panel while preserving full history-loaded subagent records.
 */
export const antigravitySubagentAdapter: ProviderSubagentLifecycleAdapter = {
  protocol: 'lifecycle',
  isHiddenTool: () => false,
  isToolCallFullyOwned: () => false,
  isSpawnTool: name => name === TOOL_SPAWN_AGENT,
  isWaitTool: () => false,
  isCloseTool: () => false,
  resolveSpawnToolIds: () => [],
  extractSpawnResult: (rawContent, call) => {
    const agentId = extractAntigravitySubagentId(rawContent, call?.providerPayload?.rawOutput);
    return agentId ? { agentId } : {};
  },
  extractWaitResult: () => ({ statuses: {}, timedOut: false }),
  buildSubagentInfo: call => {
    if (call.subagent && call.subagent.status !== 'running') {
      return call.subagent;
    }
    const agentId = call.subagent?.agentId
      ?? extractAntigravitySubagentId(call.result, call.providerPayload?.rawOutput);
    const description =
      (typeof call.input.target === 'string' && call.input.target.trim())
      || (typeof call.input.Role === 'string' && call.input.Role.trim())
      || 'Subagent';
    const prompt =
      (typeof call.input.message === 'string' && call.input.message)
      || (typeof call.input.Prompt === 'string' && call.input.Prompt)
      || undefined;
    const status = call.status === 'error' || call.status === 'blocked'
      ? 'error'
      : call.status === 'running'
        ? 'running'
        : 'completed';
    return {
      id: call.id,
      ...(agentId ? { agentId } : {}),
      description,
      prompt,
      status,
      result: call.result || undefined,
      mode: 'async',
      isExpanded: false,
      toolCalls: call.subagent?.toolCalls ?? [],
    };
  },
};

/** Tool names as agy reports them over ACP (its internal names such as `view_file` never appear). */
const ANTIGRAVITY_TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  mcp_claudian_obsidian_vault: OBSIDIAN_WORKSPACE_MCP_TOOL_NAME,
  'Run mcp_claudian_obsidian_vault': OBSIDIAN_WORKSPACE_MCP_TOOL_NAME,
  ask_question: TOOL_ASK_USER_QUESTION,
  edit_file: TOOL_EDIT,
  generate_image: TOOL_GENERATE_IMAGE,
  invoke_subagent: TOOL_SPAWN_AGENT,
  list_resources: TOOL_LIST_MCP_RESOURCES,
  read_file: TOOL_READ,
  read_resource: TOOL_READ_MCP_RESOURCE,
  run_command: TOOL_BASH,
  run_workflow: TOOL_WORKFLOW,
  search_web: TOOL_WEB_SEARCH,
  send_message: TOOL_SEND_MESSAGE,
  write_file: TOOL_WRITE,
};

/** `manage_task` covers background commands. */
const MANAGE_TASK_ACTION_MAP: Readonly<Record<string, string>> = {
  kill: TOOL_KILL_SHELL,
  list: TOOL_MANAGE_TASKS,
  send_input: TOOL_WRITE_STDIN,
  status: TOOL_BASH_OUTPUT,
};

/** `manage_subagents` lists or stops subagents; agy reports no other subagent lifecycle. */
const MANAGE_SUBAGENTS_ACTION_MAP: Readonly<Record<string, string>> = {
  kill: TOOL_CLOSE_AGENT,
  kill_all: TOOL_CLOSE_AGENT,
  list: TOOL_LIST_AGENTS,
  list_peers: TOOL_LIST_AGENTS,
};

/** Results that carry only conversation ids and instructions to the model: a launch receipt and a message receipt. */
const HIDDEN_RESULT_PATTERNS: Readonly<Record<string, RegExp>> = {
  invoke_subagent: /^Created the following subagent:/,
  send_message: /^Message sent to "[^"]*"\.\s*$/,
};
/**
 * agy prefixes every transcript result, and a foreground command's live result, with these lines. Other live results
 * (MCP text) are passed through verbatim, so only commands strip them live.
 */
const RESULT_HEADER_PATTERN = /^(?:(?:Created|Completed) At: [^\n]*\r?\n)+/;
/** Follows the header when a pre-tool hook rewrote the call. */
const HOOK_NOTICE_PATTERN = /^(A pre-tool hook changed the arguments of this tool call before it ran\. Changed: [^\r\n]*)(?:\r?\n){0,2}/;
const SUBAGENT_LIST_PATTERN = /^You have \d+ active subagent\(s\):\s*(\[[\s\S]*\])\s*$/;

const COMMAND_OUTPUT_PATTERN = /^(?:Duration: [^\n]+\n)?Command exited with code (-?\d+)\.\s*(?:Command output:\n?|No output from the command\.\s*$)?([\s\S]*)$/;

export function normalizeAntigravityToolName(rawName: string, rawInput?: unknown): string {
  const name = rawName.trim();
  if (name === 'manage_task' && isRecord(rawInput) && typeof rawInput.Action === 'string'
    && Object.hasOwn(MANAGE_TASK_ACTION_MAP, rawInput.Action)) {
    return MANAGE_TASK_ACTION_MAP[rawInput.Action];
  }
  if (name === 'manage_subagents' && isRecord(rawInput) && typeof rawInput.Action === 'string'
    && Object.hasOwn(MANAGE_SUBAGENTS_ACTION_MAP, rawInput.Action)) {
    return MANAGE_SUBAGENTS_ACTION_MAP[rawInput.Action];
  }
  // MCP servers from the user's agy config dispatch through `call_mcp_tool`; present the tool it calls.
  if (name === 'call_mcp_tool' && isRecord(rawInput)) {
    const server = typeof rawInput.ServerName === 'string' ? rawInput.ServerName.trim() : '';
    const tool = typeof rawInput.ToolName === 'string' ? rawInput.ToolName.trim() : '';
    if (server && tool) return `mcp__${server}__${tool}`;
  }
  return Object.hasOwn(ANTIGRAVITY_TOOL_NAME_MAP, name) ? ANTIGRAVITY_TOOL_NAME_MAP[name] : (name || 'tool');
}

/** Projects agy's PascalCase arguments onto the shared tool inputs; native keys stay alongside. */
export function normalizeAntigravityToolInput(rawName: string, input: Record<string, unknown>): Record<string, unknown> {
  switch (rawName.trim()) {
    case 'read_file':
      return withAliases(input, { file_path: input.Path });
    case 'write_file':
      return withAliases(input, { content: input.Content, file_path: input.Path });
    case 'edit_file':
      return withAliases(input, { file_path: input.Path, new_string: input.Replacement, old_string: input.Target });
    case 'run_command':
      return withAliases(input, { command: input.CommandLine, description: input.toolSummary });
    case 'ask_question':
      return normalizeQuestionInput(input);
    case 'generate_image':
      return withAliases(input, { prompt: input.Prompt });
    case 'call_mcp_tool':
      return isRecord(input.Arguments) ? input.Arguments : input;
    case 'list_resources':
    case 'read_resource':
      return withAliases(input, { server: input.ServerName, uri: input.Uri ?? input.URI });
    case 'invoke_subagent':
      return withAliases(input, { message: input.Prompt, target: input.Role });
    // Recipients and kill targets are conversation ids, which mean nothing to the user; only roles are shown.
    case 'send_message':
      return withAliases(input, { message: input.Message });
    case 'run_workflow':
      // agy workflow scripts are Python.
      return withAliases(input, { code: input.Script, language: 'Python', title: input.Description });
    case 'manage_task':
      return input.Action === 'send_input' ? withAliases(input, { chars: input.Input, session_id: input.TaskId }) : input;
    default:
      return input;
  }
}

export function stripAntigravityResultHeader(text: string): string {
  return text.replace(RESULT_HEADER_PATTERN, '').replace(HOOK_NOTICE_PATTERN, '');
}

export function readAntigravityHookNotice(text: string): string | undefined {
  return HOOK_NOTICE_PATTERN.exec(text.replace(RESULT_HEADER_PATTERN, ''))?.[1];
}

/**
 * agy reports command outcomes as text (`Command exited with code N.`), so a nonzero exit is the
 * failure signal. A post-tool hook can replace that text, leaving only the structured code. Results
 * agy never streams (web search, `manage_task`) stay empty instead of showing a generic completion placeholder.
 */
export function normalizeAntigravityToolResult(
  rawName: string,
  content: string,
  rawOutput: unknown,
): { content: string; isError: boolean } {
  if (rawName.trim() === 'run_command') {
    const text = stripAntigravityResultHeader(
      isRecord(rawOutput) && typeof rawOutput.output === 'string' ? rawOutput.output : content,
    );
    const match = text.replace(/\r\n/g, '\n').match(COMMAND_OUTPUT_PATTERN);
    const reported = isRecord(rawOutput) && typeof rawOutput.exit_code === 'number' ? rawOutput.exit_code : 0;
    if (match || reported !== 0) {
      const exitCode = match ? Number(match[1]) : reported;
      const output = (match ? match[2] : text).replace(/\n+$/, '');
      const failed = exitCode !== 0;
      return { content: failed ? [`exit: ${exitCode}`, output].filter(Boolean).join('\n') : output, isError: failed };
    }
  }
  if (HIDDEN_RESULT_PATTERNS[rawName.trim()]?.test(content)) return { content: '', isError: false };
  if (rawName.trim() === 'manage_subagents') {
    const listed = formatSubagentList(content);
    if (listed) return { content: listed, isError: false };
  }
  const empty = rawOutput === undefined || (isRecord(rawOutput) && Object.keys(rawOutput).length === 0);
  if (empty && (content === 'Tool completed' || content === 'Tool failed')) return { content: '', isError: false };
  return { content, isError: false };
}

/** agy lists subagents as a count line followed by a one-line JSON array; each becomes `role (state)`. */
function formatSubagentList(content: string): string | undefined {
  const match = content.match(SUBAGENT_LIST_PATTERN);
  if (!match) return undefined;
  let entries: unknown;
  try {
    entries = JSON.parse(match[1]);
  } catch {
    return undefined;
  }
  if (!Array.isArray(entries)) return undefined;
  const lines = entries.filter(isRecord).map((entry) => {
    const role = typeof entry.role === 'string' ? entry.role : '';
    const state = typeof entry.state === 'string' ? ` (${entry.state})` : '';
    return `${role}${state}`.trim();
  }).filter(Boolean);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

export function buildAntigravityToolProviderPayload(
  rawName: string,
  rawInput: unknown,
  rawOutput: unknown,
): ToolProviderPayload {
  return {
    ...(rawInput !== undefined ? { rawInput } : {}),
    rawName,
    ...(rawOutput !== undefined ? { rawOutput } : {}),
  };
}

/**
 * A session update as one turn presents it. agy sends its tool name in a non-standard `name` field (the ACP title is
 * display text), and a background command an earlier turn launched completes in a later one, as an update for a call
 * that turn never saw; it is presented as that call. `seen` holds the turn's tool call ids.
 */
export function presentAntigravityUpdate<T extends ACPSessionNotification['update'] & { name?: unknown }>(
  seen: Set<string>,
  update: T,
): T {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return update;
  const unseen = !seen.has(update.toolCallId);
  seen.add(update.toolCallId);
  const presented = unseen && update.sessionUpdate === 'tool_call_update'
    ? { ...update, sessionUpdate: 'tool_call' as const }
    : update;
  return typeof update.name === 'string' && update.name.trim()
    ? { ...presented, title: update.name.trim() }
    : presented;
}

export function antigravityPermissionWarning(option: AcpPermissionOption): string | undefined {
  if (option.kind !== 'allow_always') return undefined;
  const warning = option._meta?.['agy.security.warning'];
  if (!isRecord(warning)) return undefined;
  for (const text of [warning.message, warning.title]) {
    if (typeof text === 'string' && text.trim()) return text.trim();
  }
  return undefined;
}

/** `takeAnswers` returns the answers the user gave to a question tool; agy's result does not report them. */
export function createAntigravityToolStreamAdapter(
  takeAnswers: (toolCallId: string) => AskUserAnswers | undefined = () => undefined,
): ACPToolStreamAdapter {
  return new ACPToolStreamAdapter({
    normalizeToolInput: (rawName, input) => normalizeAntigravityToolInput(rawName ?? 'tool', input),
    normalizeToolName: (rawName, rawInput) => normalizeAntigravityToolName(rawName ?? 'tool', rawInput),
    normalizeToolResult: (rawName, content, rawOutput) => normalizeAntigravityToolResult(rawName ?? 'tool', content, rawOutput),
    normalizeToolUseResult: (rawName, _input, rawOutput, _rawInput, toolCallId) => {
      const resolvedAnswers = toolCallId ? takeAnswers(toolCallId) : undefined;
      const result: SDKToolUseResult = {
        providerPayload: buildAntigravityToolProviderPayload(rawName ?? 'tool', undefined, rawOutput),
        ...(resolvedAnswers ? { resolvedAnswers } : {}),
      };
      return result;
    },
    resolveRawToolName: (current, update) => resolveAntigravityRawToolName(current, update),
  });
}

function resolveAntigravityRawToolName(
  current: ACPResolvedToolRawName | undefined,
  update: { kind?: string | null; title?: string | null },
): ACPResolvedToolRawName {
  if (current?.provenance === 'title') return current;
  const title = update.title?.trim();
  if (title) return { provenance: 'title', rawName: title };
  if (current) return current;
  const kind = update.kind?.trim();
  return kind ? { provenance: 'kind', rawName: kind } : { provenance: 'fallback', rawName: 'tool' };
}

function normalizeQuestionInput(input: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(input.questions)) return input;
  return {
    ...input,
    questions: input.questions.filter(isRecord).map((question, index) => ({
      header: `Q${index + 1}`,
      multiSelect: question.is_multi_select === true,
      options: Array.isArray(question.options)
        ? question.options.filter((option): option is string => typeof option === 'string')
          .map(label => ({ description: '', label }))
        : [],
      question: typeof question.question === 'string' ? question.question : '',
    })),
  };
}

function withAliases(input: Record<string, unknown>, aliases: Record<string, unknown>): Record<string, unknown> {
  const next = { ...input };
  for (const [key, value] of Object.entries(aliases)) {
    if (next[key] === undefined && value !== undefined) next[key] = value;
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
