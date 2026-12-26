import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isWriteEditTool } from '@/core/tools/toolNames';
import type { AskUserAnswers, ChatMessage, ContentBlock, ImageAttachment, ToolCallInfo } from '@/core/types';
import { extractDiffData } from '@/utils/diff';
import { readFileRevision } from '@/utils/fileRevision';
import { normalizeImageMediaType } from '@/utils/imageAttachment';
import { forEachJSONLLine } from '@/utils/jsonlFile';

import {
  buildAntigravityToolProviderPayload,
  normalizeAntigravityToolInput,
  normalizeAntigravityToolName,
  normalizeAntigravityToolResult,
  readAntigravityHookNotice,
  stripAntigravityResultHeader,
} from '../normalization/antigravityToolNormalization';
import type { AntigravityInheritedHistory } from '../types';
import { type NativeToolResult, readNativeToolResults } from './AntigravityCommandOutput';
import { readAntigravityCompletionTimes } from './AntigravityCompletionTime';
import { resolveAntigravityTranscriptPaths } from './AntigravityHistoryPaths';

interface TranscriptStep {
  content?: string;
  created_at?: string;
  error?: string;
  exit_code?: number;
  media?: Array<{ mime_type?: string; uri?: string }>;
  source?: string;
  status?: string;
  step_index?: number;
  thinking?: string;
  tool_calls?: Array<{ args?: Record<string, unknown>; name?: string }>;
  type?: string;
}

interface PendingTool {
  readonly planned: NativeToolResult['call'];
  readonly call: ToolCallInfo;
  readonly rawInput: Record<string, unknown>;
  readonly rawName: string;
}

interface TurnBuilder {
  readonly assistant: ChatMessage;
  readonly blocks: ContentBlock[];
  readonly pending: PendingTool[];
  readonly toolCalls: ToolCallInfo[];
  /** Request time of a user turn; automatic responses have none. */
  readonly requestedAt?: number;
  lastStep?: TranscriptStep;
}

/** Older agy releases omit results for calls a denial aborted. */
const ABORTED_TOOL_RESULT = 'Antigravity did not run this tool.';

const USER_REQUEST_PATTERN = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/;
/** A message agy injects into the conversation; `sender=system` marks its own notices, others are task reports. */
const SYSTEM_REPORT_PATTERN = /<SYSTEM_MESSAGE>\n\[Message\][^\n]*?\bsender=(\S+)[^\n]*?\bcontent=([\s\S]*?)\n?<\/SYSTEM_MESSAGE>/;
/** A command, workflow or timer agy moved to the background answers with this instead of a result. */
const BACKGROUND_LAUNCH_PATTERN = /^Tool is running as a background task\b/;
/** agy appends instructions for the model to a command it moved to the background. */
const BACKGROUND_INSTRUCTIONS_PATTERN = /\s*YOU MUST TAKE ONE OF THE FOLLOWING TWO ACTIONS:[\s\S]*$/;
const QUESTION_ANSWER_PATTERN = /^A(\d+): (.*)$/;

/** A session's transcript steps, read from the first transcript file that exists. */
export interface AntigravityTranscript {
  /** Only the short transcript string-encodes tool arguments. */
  readonly argumentsEncoded: boolean;
  readonly steps: readonly TranscriptStep[];
}

/** Reads the first existing transcript; a missing store yields null. */
export async function readAntigravityTranscript(storeRoot: string, sessionId: string): Promise<AntigravityTranscript | null> {
  for (const [index, transcriptPath] of resolveAntigravityTranscriptPaths(storeRoot, sessionId).entries()) {
    try {
      await fs.access(transcriptPath);
    } catch {
      continue;
    }
    const steps: TranscriptStep[] = [];
    await forEachJSONLLine(transcriptPath, line => {
      try {
        const step: unknown = JSON.parse(line);
        if (step && typeof step === 'object' && !Array.isArray(step)) steps.push(step);
      } catch {
        // A partially written last line is skipped; the next read sees it complete.
      }
    });
    return { argumentsEncoded: index > 0, steps };
  }
  return null;
}

// agy can append an identical result twice inside a parallel batch. Only drop a
// repeat if the remaining indices account for every call, including a later result.
function alignParallelResults(steps: readonly TranscriptStep[]): readonly TranscriptStep[] {
  const repeats = new Set<number>();
  for (let i = 0; i < steps.length; i++) {
    const plan = steps[i];
    const count = plan.tool_calls?.length ?? 0;
    if (plan.type !== 'PLANNER_RESPONSE' || count < 2 || plan.step_index === undefined) continue;
    let end = i + 1;
    while (steps[end]?.type === 'GENERIC') end++;
    if (end !== i + count + 2) continue;

    let repeat = -1;
    let expected = plan.step_index + 1;
    for (let j = i + 1; j < end; j++) {
      if (steps[j].step_index === expected) {
        expected++;
      } else if (repeat < 0 && j > i + 1 && j < end - 1
        && steps[j].step_index === expected - 1
        && JSON.stringify(steps[j]) === JSON.stringify(steps[j - 1])) {
        repeat = j;
      } else {
        repeat = -1;
        break;
      }
    }
    if (repeat >= 0) repeats.add(repeat);
  }
  return repeats.size ? steps.filter((_, index) => !repeats.has(index)) : steps;
}

/** Reads the first existing transcript; a missing or unreadable store yields no messages. */
export async function loadAntigravityHistory(
  storeRoot: string,
  sessionId: string,
  endStep?: number,
  checkpointForks = false,
): Promise<ChatMessage[]> {
  const transcript = await readAntigravityTranscript(storeRoot, sessionId);
  if (!transcript) return [];
  const steps = alignParallelResults(endStep === undefined
    ? transcript.steps
    : transcript.steps.filter(step => typeof step.step_index === 'number' && step.step_index < endStep));
  const created = new Map<number, number>();
  for (const step of steps) {
    if (step.type !== 'PLANNER_RESPONSE' || step.status !== 'DONE' || step.tool_calls?.length) continue;
    const index = step.step_index;
    const start = parseTimestamp(step.created_at);
    if (index !== undefined && Number.isSafeInteger(index) && index >= 0 && start) created.set(index, start);
  }
  const times = readAntigravityCompletionTimes(storeRoot, sessionId, created);
  // Inherited transcripts are frozen at the fork. A later result must not cross that boundary.
  const outputs = endStep === undefined ? readNativeToolResults(storeRoot, sessionId, steps) : undefined;
  const reported = new Map<string, ToolCallInfo>();
  const messages = parseSteps(steps, sessionId, transcript.argumentsEncoded, times, outputs, reported, checkpointForks);
  // Child transcripts have no inherited step cutoff. Never follow them from a fork prefix.
  if (endStep === undefined) {
    for (const [childId, call] of reported) {
      if (childId === sessionId) continue;
      try {
        const child = await readAntigravityTranscript(storeRoot, childId);
        const first = child?.steps[0];
        const last = child?.steps.at(-1);
        if (!child || first?.type !== 'SYSTEM_MESSAGE'
          || SYSTEM_REPORT_PATTERN.exec(first.content ?? '')?.[1] !== sessionId
          || last?.type !== 'PLANNER_RESPONSE' || last.status !== 'DONE' || last.tool_calls?.length) continue;
        const childSteps = alignParallelResults(child.steps);
        const childOutputs = readNativeToolResults(storeRoot, childId, childSteps);
        const records = parseAntigravityTranscript(childSteps, childId, child.argumentsEncoded, undefined, childOutputs);
        call.subagent = {
          id: call.id,
          agentId: childId,
          status: 'completed',
          description: typeof call.input.target === 'string' ? call.input.target : call.name,
          prompt: typeof call.input.message === 'string' ? call.input.message : undefined,
          isExpanded: false,
          result: call.result,
          toolCalls: records.flatMap(record => record.toolCalls ?? []),
        };
      } catch {
        // A missing or malformed child must leave the original parent report usable.
      }
    }
  }
  await attachUploadedImages(messages, steps, storeRoot, sessionId);
  return messages;
}

/** agy keeps the complete turn up to (but excluding) the next user input.
 * Child transcripts continue the ancestor's numbering and omit inherited steps.
 */
export async function resolveReplyHistory(
  root: string,
  inherited: readonly AntigravityInheritedHistory[],
  sessionId: string,
  resumeAt: string,
): Promise<{ inheritedHistory: AntigravityInheritedHistory[]; digest: string } | null> {
  const match = /^step-(0|[1-9]\d*)$/.exec(resumeAt);
  if (!match) return null;
  const target = Number(match[1]);
  if (!Number.isSafeInteger(target)) return null;
  let start = 0;
  // The running session may append during fork. Only the selected prefix must stay identical.
  const hash = createHash('sha256');
  const result: AntigravityInheritedHistory[] = [];
  const lineage = [...inherited, { sessionId, endStep: Infinity }];
  const finish = () => ({ inheritedHistory: result, digest: hash.update(JSON.stringify(result)).digest('hex') });
  for (const segment of lineage) {
    const transcript = await readAntigravityTranscript(root, segment.sessionId);
    if (!transcript || segment.endStep <= start) return null;
    let found = false;
    let previous = start - 1;
    for (const step of transcript.steps) {
      const at = step.step_index;
      if (at === undefined || !Number.isSafeInteger(at) || at < start || at < previous) return null;
      if (at >= segment.endStep) break;
      previous = at;
      if (found && step.type === 'USER_INPUT') {
        result.push({ sessionId: segment.sessionId, endStep: at });
        return finish();
      }
      hash.update(JSON.stringify(step)).update('\n');
      if (at === target) {
        if (step.type !== 'PLANNER_RESPONSE' || step.status !== 'DONE' || step.tool_calls?.length) return null;
        found = true;
      }
    }
    if (segment.endStep !== Infinity && previous + 1 !== segment.endStep) return null;
    result.push({ sessionId: segment.sessionId, endStep: previous + 1 });
    if (found) return finish();
    start = segment.endStep;
  }
  return null;
}

/** Returns the exclusive step boundary of a readable native transcript. */
export async function readAntigravityTranscriptEnd(storeRoot: string, sessionId: string): Promise<number | null> {
  const transcript = await readAntigravityTranscript(storeRoot, sessionId);
  let end = 0;
  for (const step of transcript?.steps ?? []) {
    if (typeof step.step_index !== 'number' || !Number.isSafeInteger(step.step_index) || step.step_index < 0) {
      return null;
    }
    end = Math.max(end, step.step_index + 1);
  }
  return end || null;
}

export async function readAntigravityHistoryRevision(storeRoot: string, sessionId: string): Promise<string | null> {
  for (const transcriptPath of resolveAntigravityTranscriptPaths(storeRoot, sessionId)) {
    const revision = await readFileRevision(transcriptPath);
    if (revision) return revision;
  }
  return null;
}

/**
 * Builds chat messages from transcript steps. Parallel tool calls in one planner step are
 * followed by their result steps in call order; agy records no tool-call ids.
 */
export function parseAntigravityTranscript(
  steps: readonly TranscriptStep[],
  sessionId: string,
  argumentsEncoded = false,
  completionTimes?: ReadonlyMap<number, number>,
  nativeResults?: ReadonlyMap<number, NativeToolResult>,
): ChatMessage[] {
  return parseSteps(steps, sessionId, argumentsEncoded, completionTimes, nativeResults);
}

function parseSteps(
  steps: readonly TranscriptStep[],
  sessionId: string,
  argumentsEncoded: boolean,
  completionTimes?: ReadonlyMap<number, number>,
  nativeResults?: ReadonlyMap<number, NativeToolResult>,
  reported?: Map<string, ToolCallInfo>,
  checkpointForks = false,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  const launches = new Map<string, ToolCallInfo>();
  let turn: TurnBuilder | null = null;

  const abortPendingTools = (): void => {
    for (const pending of (turn)?.pending.splice(0) ?? []) {
      pending.call.status = 'error';
      pending.call.result = ABORTED_TOOL_RESULT;
    }
  };

  const finishTurn = (endOfTranscript = false): void => {
    if (!turn) return;
    // Calls without a result at the end of the transcript may still be running.
    const { assistant, blocks, lastStep, requestedAt, toolCalls } = turn;
    // Newer agy records a stopped model step explicitly. Older transcripts can only imply
    // an interruption at the end because a user steer or task report can split a running turn.
    const stopped = lastStep?.status === 'CANCELED';
    const completed = !stopped && (lastStep?.type === 'CHECKPOINT'
      || (lastStep?.type === 'PLANNER_RESPONSE' && !lastStep.tool_calls?.length)
      || isPermissionDenial(lastStep));
    if (lastStep && !completed && (stopped || endOfTranscript)) assistant.isInterrupt = true;
    const end = lastStep?.type === 'PLANNER_RESPONSE' && lastStep.step_index !== undefined
      ? completionTimes?.get(lastStep.step_index) : undefined;
    const lastStepAt = lastStep?.type === 'CHECKPOINT' ? 0 : end ?? parseTimestamp(lastStep?.created_at);
    if (checkpointForks) {
      const index = lastStep?.step_index;
      assistant.assistantMessageId = completed && lastStep?.type === 'PLANNER_RESPONSE'
        && lastStep.status === 'DONE' && index !== undefined && Number.isSafeInteger(index) && index >= 0
        ? `step-${index}` : undefined;
    }
    if (completed && requestedAt && lastStepAt && lastStepAt >= requestedAt) {
      assistant.completedAt = lastStepAt;
      assistant.durationSeconds = Math.floor((lastStepAt - requestedAt) / 1_000);
    }
    if (assistant.content || blocks.length > 0 || toolCalls.length > 0 || stopped) {
      if (blocks.length > 0) assistant.contentBlocks = blocks;
      if (toolCalls.length > 0) assistant.toolCalls = toolCalls;
      messages.push(assistant);
    }
    turn = null;
  };

  const startTurn = (stepId: string, timestamp: number, automatic: boolean): TurnBuilder => {
    finishTurn();
    const id = `${sessionId}:${stepId}:assistant`;
    const created: TurnBuilder = {
      assistant: {
        assistantMessageId: id,
        content: '',
        id,
        role: 'assistant',
        timestamp,
        turnId: id,
        ...(automatic ? { isAutomaticResponse: true } : {}),
      },
      blocks: [],
      pending: [],
      ...(automatic ? {} : { requestedAt: timestamp }),
      toolCalls: [],
    };
    turn = created;
    return created;
  };

  for (const step of steps) {
    const stepId = String(step.step_index ?? messages.length);
    const timestamp = parseTimestamp(step.created_at);
    if (step.type === 'USER_INPUT' || step.type === 'SYSTEM_MESSAGE' || step.type === 'PLANNER_RESPONSE') {
      abortPendingTools();
    }
    switch (step.type) {
      case 'USER_INPUT': {
        finishTurn();
        const content = extractUserRequest(step.content ?? '');
        const id = `${sessionId}:${stepId}:user`;
        messages.push({ content, id, role: 'user', timestamp, userMessageId: id });
        startTurn(stepId, timestamp, false);
        break;
      }
      case 'SYSTEM_MESSAGE': {
        // Background task and subagent reports start a response without a user request. A notice before the
        // current turn has produced anything (agy's restart notice follows the next request) is only context, and
        // a report agy delivers at the start of a turn joins it without counting as its output.
        const current = turn as TurnBuilder | null;
        const answered = current && (current.assistant.content || current.toolCalls.length > 0
          || current.blocks.some(block => block.type !== 'task_notification'));
        const target = !current || answered ? startTurn(stepId, timestamp, true) : current;
        const report = SYSTEM_REPORT_PATTERN.exec(step.content ?? '');
        if (report && report[1] !== 'system' && report[2].trim()) {
          const result = report[2].trim();
          target.blocks.push({ content: result, type: 'task_notification' });
          // A child can report more than once. Keep the latest report on its launch.
          const launch = launches.get(report[1]);
          if (launch) {
            launch.result = result;
            reported?.set(report[1], launch);
          }
        }
        break;
      }
      case 'CHECKPOINT': {
        if (step.status !== 'DONE') break;
        const current: TurnBuilder = turn ?? startTurn(stepId, timestamp, true);
        current.blocks.push({ type: 'context_compacted' });
        current.lastStep = step;
        break;
      }
      case 'PLANNER_RESPONSE': {
        const current: TurnBuilder = turn ?? startTurn(stepId, timestamp, true);
        if (step.thinking) appendBlock(current.blocks, 'thinking', step.thinking);
        if (step.content) {
          appendBlock(current.blocks, 'text', step.content);
          current.assistant.content += current.assistant.content ? `\n\n${step.content}` : step.content;
        }
        for (const [index, toolCall] of (step.tool_calls ?? []).entries()) {
          const rawName = typeof toolCall.name === 'string' ? toolCall.name : 'tool';
          const rawInput = decodeArguments(toolCall.args, argumentsEncoded);
          const call: ToolCallInfo = {
            id: `${sessionId}:${stepId}:tool:${index}`,
            ...presentCall(rawName, rawInput),
            status: 'running',
          };
          current.toolCalls.push(call);
          current.blocks.push({ toolId: call.id, type: 'tool_use' });
          current.pending.push({ call, rawInput, rawName, planned: toolCall });
        }
        break;
      }
      case 'GENERIC': {
        const pending = (turn as TurnBuilder | null)?.pending.shift();
        if (!pending) break;
        const native = step.step_index === undefined ? undefined : nativeResults?.get(step.step_index);
        const { output, rewritten } = native?.call === pending.planned ? native : {};
        completeTool(pending, output ? { ...step, content: output, status: 'DONE' } : step, rewritten);
        if (pending.rawName === 'invoke_subagent' && pending.call.status === 'completed') {
          const body = stripAntigravityResultHeader(step.content ?? '');
          const child = /^Created the following subagent:\s*\{\s*"conversationId":\s*"([\w-]+)"/.exec(body);
          if (child) launches.set(child[1], pending.call);
        }
        break;
      }
      default:
        break;
    }
    const current = turn as TurnBuilder | null;
    // A denial ends the reply and cancels what is left of its batch. The batch runs in parallel, so its other results,
    // canceled or finished, can be recorded on either side of the denial.
    const deniedSibling = step.type === 'GENERIC' && isPermissionDenial(current?.lastStep);
    if (current && (step.type === 'PLANNER_RESPONSE' || step.type === 'GENERIC') && !deniedSibling) {
      current.lastStep = step;
    }
  }
  finishTurn(true);
  return messages;
}

function isPermissionDenial(step: TranscriptStep | undefined): boolean {
  return step?.type === 'GENERIC' && step.status === 'ERROR'
    && /\bpermission check failed\b/.test(step.error ?? step.content ?? '');
}

function presentCall(rawName: string, rawInput: Record<string, unknown>) {
  return {
    input: normalizeAntigravityToolInput(rawName, rawInput),
    name: normalizeAntigravityToolName(rawName, rawInput),
    providerPayload: buildAntigravityToolProviderPayload(rawName, rawInput, undefined),
  };
}

function completeTool(pending: PendingTool, step: TranscriptStep, rewritten?: Record<string, unknown>): void {
  const { call, rawName } = pending;
  if (rewritten) Object.assign(call, presentCall(rawName, rewritten));
  const text = (step.status === 'ERROR' ? step.error ?? step.content : step.content) ?? '';
  const body = stripAntigravityResultHeader(text).replace(BACKGROUND_INSTRUCTIONS_PATTERN, '');
  const result = normalizeAntigravityToolResult(rawName, body, { exit_code: step.exit_code, output: body });
  const content = [rewritten ? undefined : readAntigravityHookNotice(text), result.content].filter(Boolean).join('\n\n');
  if (content) call.result = content;
  if (rawName === 'ask_question') {
    const answers = decodeQuestionAnswers(rewritten ?? pending.rawInput, body);
    if (answers) call.resolvedAnswers = answers;
  }
  // A RUNNING command, workflow or timer step is one agy moved to the background; the step keeps that status after
  // the task ends, and its outcome arrives as a later task report.
  const running = step.status === 'RUNNING' && rawName !== 'run_command' && !BACKGROUND_LAUNCH_PATTERN.test(body);
  const failed = step.status === 'ERROR' || step.status === 'CANCELED' || result.isError;
  call.status = failed ? 'error' : running ? 'running' : 'completed';
  if (call.name === 'Read') call.resultFormat = 'plain';
  if (call.status === 'completed' && isWriteEditTool(call.name)) {
    const diffData = extractDiffData(undefined, call);
    if (diffData) call.diffData = diffData;
  }
}

/**
 * agy records answers as `A<n>: <text>` lines, numbered by question; a multiline answer continues until the next
 * answer line. Unanswered questions have no line.
 */
function decodeQuestionAnswers(input: Record<string, unknown>, result: string): AskUserAnswers | undefined {
  const questions = Array.isArray(input.questions) ? input.questions as unknown[] : [];
  const answers: Record<string, string> = {};
  let current: string | null = null;
  for (const line of result.split('\n')) {
    const match = QUESTION_ANSWER_PATTERN.exec(line);
    if (!match) {
      if (current !== null) answers[current] += `\n${line}`;
      continue;
    }
    const question = questions[Number(match[1]) - 1];
    const text = question && typeof question === 'object' ? (question as { question?: unknown }).question : undefined;
    current = typeof text === 'string' && text ? text : null;
    if (current !== null) answers[current] = match[2];
  }
  return Object.keys(answers).length > 0 ? answers : undefined;
}

/**
 * agy stores uploads in the session's `.user_uploaded` directory and references them from the user step. Only
 * files there are read; a missing or unsupported file is left out.
 */
async function attachUploadedImages(
  messages: ChatMessage[],
  steps: readonly TranscriptStep[],
  storeRoot: string,
  sessionId: string,
): Promise<void> {
  const uploads = path.join(storeRoot, 'brain', sessionId, '.user_uploaded') + path.sep;
  let usersById: Map<string, ChatMessage> | undefined;
  for (const step of steps) {
    if (step.type !== 'USER_INPUT' || !Array.isArray(step.media) || !step.media.length) continue;
    if (!usersById) {
      usersById = new Map();
      // Repeated step indices target the first message, as in transcript order.
      for (const entry of messages) {
        if (entry.role === 'user' && !usersById.has(entry.id)) usersById.set(entry.id, entry);
      }
    }
    const message = usersById.get(`${sessionId}:${String(step.step_index)}:user`);
    if (!message) continue;
    const images: ImageAttachment[] = [];
    for (const [index, media] of step.media.entries()) {
      const mediaType = normalizeImageMediaType(media?.mime_type);
      if (!mediaType || typeof media.uri !== 'string') continue;
      const file = path.resolve(media.uri.startsWith('file:') ? fileURLToPath(media.uri) : media.uri);
      if (!file.startsWith(uploads)) continue;
      let data: Buffer;
      try {
        data = await fs.readFile(file);
      } catch {
        continue;
      }
      images.push({
        data: data.toString('base64'),
        id: `${sessionId}:${String(step.step_index)}:image:${index}`,
        mediaType,
        name: path.basename(file),
        size: data.length,
        source: 'file',
      });
    }
    if (images.length > 0) message.images = images;
  }
}

function extractUserRequest(content: string): string {
  return content.match(USER_REQUEST_PATTERN)?.[1] ?? content;
}

function decodeArguments(args: unknown, encoded: boolean): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  if (!encoded) return { ...(args as Record<string, unknown>) };
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (typeof value !== 'string') return [key, value];
    try {
      return [key, JSON.parse(value) as unknown];
    } catch {
      return [key, value];
    }
  }));
}

function appendBlock(blocks: ContentBlock[], type: 'text' | 'thinking', content: string): void {
  const previous = blocks[blocks.length - 1];
  if (previous?.type === type) previous.content += `\n\n${content}`;
  else blocks.push({ content, type });
}

function parseTimestamp(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}
