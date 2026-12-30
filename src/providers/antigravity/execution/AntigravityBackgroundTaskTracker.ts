import type { ProviderBackgroundTask } from '@/core/execution/ProviderExecutionSession';
import type { ChatMessage } from '@/core/types';
import type { ACPSessionNotification } from '@/providers/acp';

import {
  parseAntigravityTranscript,
  readAntigravityTranscript,
} from '../history/AntigravityHistoryStore';

type AntigravitySessionUpdate = ACPSessionNotification['update'] & { name?: unknown };

interface TrackedAntigravityBackgroundTask {
  readonly id: string;
  readonly kind: 'subagent' | 'command' | 'schedule';
  description: string;
  agentType?: string;
  daemon: boolean;
  taskId?: string;
  agentId?: string;
  taskToolId?: string;
  storeRoot?: string;
}

const CREATED_SUBAGENT_PATTERN = /^Created the following subagent:[\s\S]*?(?:"(?:conversationId|conversation_id)"\s*:\s*"([\w-]+)"|conversation_id:\s*([\w-]+))/;
const BACKGROUND_COMMAND_TASK_ID_PATTERN = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/;

function extractCreatedSubagentId(text: string): string | undefined {
  const match = CREATED_SUBAGENT_PATTERN.exec(text);
  return match?.[1] ?? match?.[2];
}

/** Tracks live Antigravity subagents, backgrounded commands, daemons, and schedules for the UI. */
export class AntigravityBackgroundTaskTracker {
  private readonly tasks = new Map<string, TrackedAntigravityBackgroundTask>();
  private readonly commandInputs = new Map<string, { description: string; daemon: boolean }>();

  handleUpdate(update: AntigravitySessionUpdate, storeRoot?: string): boolean {
    if (update.sessionUpdate === 'tool_call') {
      return this.handleToolCall(update, storeRoot);
    }
    if (update.sessionUpdate === 'tool_call_update') {
      return this.handleToolCallUpdate(update, storeRoot);
    }
    return false;
  }

  private handleToolCall(
    update: Extract<AntigravitySessionUpdate, { sessionUpdate: 'tool_call' }>,
    storeRoot?: string,
  ): boolean {
    const rawName = (typeof update.name === 'string' ? update.name : update.title ?? '').trim();
    const input = isRecord(update.rawInput) ? update.rawInput : {};

    if (rawName === 'invoke_subagent') {
      const description = nonEmptyString(input.Role) ?? nonEmptyString(input.TypeName) ?? 'Subagent';
      const agentType = nonEmptyString(input.TypeName);
      this.tasks.set(update.toolCallId, {
        id: update.toolCallId,
        kind: 'subagent',
        description,
        ...(agentType ? { agentType } : {}),
        daemon: false,
        taskToolId: update.toolCallId,
        ...(storeRoot ? { storeRoot } : {}),
      });
      return true;
    }

    if (rawName === 'run_command') {
      const description = nonEmptyString(input.toolSummary) ?? nonEmptyString(input.CommandLine) ?? 'Background command';
      const daemon = input.IsDaemon === true;
      this.commandInputs.set(update.toolCallId, { description, daemon });
      if (daemon) {
        this.tasks.set(update.toolCallId, {
          id: update.toolCallId,
          kind: 'command',
          description,
          daemon: true,
        });
        return true;
      }
      return false;
    }

    if (rawName === 'schedule') {
      const description = nonEmptyString(input.Prompt) ?? nonEmptyString(input.CronExpression) ?? 'Scheduled task';
      this.tasks.set(update.toolCallId, {
        id: update.toolCallId,
        kind: 'schedule',
        description,
        daemon: input.IsDaemon === true,
      });
      return true;
    }

    return false;
  }

  private handleToolCallUpdate(
    update: Extract<AntigravitySessionUpdate, { sessionUpdate: 'tool_call_update' }>,
    storeRoot?: string,
  ): boolean {
    const rawName = (typeof update.name === 'string' ? update.name : update.title ?? '').trim();
    const input = isRecord(update.rawInput) ? update.rawInput : {};
    const text = extractUpdateText(update);
    const existing = this.tasks.get(update.toolCallId);

    if (rawName === 'invoke_subagent' || existing?.kind === 'subagent') {
      if (update.status === 'failed') {
        return this.tasks.delete(update.toolCallId);
      }
      if (update.status === 'completed') {
        const childId = extractCreatedSubagentId(text);
        if (existing) {
          let changed = false;
          if (childId && existing.agentId !== childId) {
            existing.agentId = childId;
            changed = true;
          }
          if (storeRoot && existing.storeRoot !== storeRoot) {
            existing.storeRoot = storeRoot;
            changed = true;
          }
          return changed;
        }
        if (childId) {
          this.tasks.set(update.toolCallId, {
            id: update.toolCallId,
            kind: 'subagent',
            description: nonEmptyString(input.Role) ?? nonEmptyString(input.TypeName) ?? 'Subagent',
            agentId: childId,
            daemon: false,
            taskToolId: update.toolCallId,
            ...(storeRoot ? { storeRoot } : {}),
          });
          return true;
        }
      }
      return false;
    }

    if (rawName === 'run_command' || existing?.kind === 'command') {
      const taskIdMatch = BACKGROUND_COMMAND_TASK_ID_PATTERN.exec(text)?.[1];
      if (taskIdMatch) {
        const meta = this.commandInputs.get(update.toolCallId);
        const description = existing?.description
          ?? meta?.description
          ?? nonEmptyString(input.toolSummary)
          ?? nonEmptyString(input.CommandLine)
          ?? 'Background command';
        const daemon = existing?.daemon ?? meta?.daemon ?? input.IsDaemon === true;
        this.tasks.set(update.toolCallId, {
          id: update.toolCallId,
          kind: 'command',
          description,
          daemon,
          taskId: taskIdMatch,
        });
        return true;
      }
      if (update.status === 'failed' || (update.status === 'completed' && !existing?.daemon)) {
        this.commandInputs.delete(update.toolCallId);
        return this.tasks.delete(update.toolCallId);
      }
      return false;
    }

    if (rawName === 'manage_task' && update.status === 'completed' && input.Action === 'kill') {
      const targetId = nonEmptyString(input.TaskId);
      if (!targetId) return false;
      let changed = false;
      for (const [key, task] of this.tasks) {
        if (task.taskId === targetId || task.id === targetId) {
          this.tasks.delete(key);
          changed = true;
        }
      }
      return changed;
    }

    if (rawName === 'manage_subagents' && update.status === 'completed') {
      if (input.Action === 'kill_all') {
        let changed = false;
        for (const [key, task] of this.tasks) {
          if (task.kind === 'subagent') {
            this.tasks.delete(key);
            changed = true;
          }
        }
        return changed;
      }
      if (input.Action === 'kill' && Array.isArray(input.ConversationIds)) {
        const ids = new Set(input.ConversationIds.filter((value: unknown): value is string => typeof value === 'string'));
        let changed = false;
        for (const [key, task] of this.tasks) {
          if (task.kind === 'subagent' && task.agentId && ids.has(task.agentId)) {
            this.tasks.delete(key);
            changed = true;
          }
        }
        return changed;
      }
    }

    return false;
  }

  /** Clears turn-scoped background work (non-daemon subagents/commands/timers) once the turn settles. */
  clearTurnScoped(): boolean {
    this.commandInputs.clear();
    let changed = false;
    for (const [key, task] of this.tasks) {
      if (!task.daemon) {
        this.tasks.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  clearAll(): boolean {
    this.commandInputs.clear();
    if (this.tasks.size === 0) return false;
    this.tasks.clear();
    return true;
  }

  hasDaemonTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.daemon) return true;
    }
    return false;
  }

  list(): readonly ProviderBackgroundTask[] {
    return [...this.tasks.values()].map(task => {
      const agentId = task.agentId;
      const storeRoot = task.storeRoot;
      const subagentTranscript = agentId && task.taskToolId
        ? { agentId, taskToolId: task.taskToolId }
        : undefined;
      const readTranscript = agentId && storeRoot
        ? async (): Promise<ChatMessage[] | null> => {
          const transcript = await readAntigravityTranscript(storeRoot, agentId);
          if (!transcript) return null;
          return parseAntigravityTranscript(transcript.steps, agentId, transcript.argumentsEncoded);
        }
        : undefined;
      return {
        id: task.id,
        description: task.description,
        ...(task.agentType ? { agentType: task.agentType } : {}),
        ...(subagentTranscript ? { subagentTranscript } : {}),
        ...(readTranscript ? { readTranscript } : {}),
      };
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function extractUpdateText(update: Extract<AntigravitySessionUpdate, { sessionUpdate: 'tool_call_update' }>): string {
  const parts: string[] = [];
  if (typeof update.rawOutput === 'string') {
    parts.push(update.rawOutput);
  } else if (isRecord(update.rawOutput) && typeof update.rawOutput.output === 'string') {
    parts.push(update.rawOutput.output);
  }
  for (const item of update.content ?? []) {
    if (item.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
      parts.push(item.content.text);
    }
  }
  return parts.join('\n').trim();
}
