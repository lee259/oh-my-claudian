import type { SDKBackgroundTasksChangedMessage, SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import type { ProviderBackgroundTask } from '@/core/execution';

import { parseClaudeTaskNotification } from '../normalization/claudeTaskNotification';

type NativeBackgroundTask = SDKBackgroundTasksChangedMessage['tasks'][number];

interface ClaudeAgentStart {
  runId?: string;
  taskToolId: string;
  sessionId: string;
}

/** Delays notification presentation until Claude's native transcript shows consumption. */
export class ClaudeTaskNotificationQueue {
  private readonly backgroundModes = new Map<string, boolean>();
  private readonly pending = new Map<string, { content: string }>();
  private turnNotifications = new Map<string, { content: string }>();
  private liveBackgroundTasks: readonly NativeBackgroundTask[] = [];
  private readonly agentStarts = new Map<string, ClaudeAgentStart>();

  /** Returns whether a start event may have changed an already visible task's target. */
  observe(message: SDKMessage): boolean {
    if (message.type !== 'system') return false;
    if (message.subtype === 'init') {
      this.turnNotifications = new Map(this.pending);
    } else if (message.subtype === 'task_started') {
      if (message.is_backgrounded !== undefined) {
        this.backgroundModes.set(message.task_id, message.is_backgrounded);
      }
      if (message.task_type === 'local_agent' && !message.ambient && !message.skip_transcript && message.tool_use_id) {
        const previous = this.agentStarts.get(message.task_id);
        if (previous?.runId && (!message.run_id || message.run_id < previous.runId)) return false;
        this.agentStarts.set(message.task_id, {
          runId: message.run_id, taskToolId: message.tool_use_id, sessionId: message.session_id,
        });
        return this.liveBackgroundTasks.some(task => task.task_id === message.task_id);
      }
    } else if (message.subtype === 'task_updated' && message.patch.is_backgrounded !== undefined) {
      this.backgroundModes.set(message.task_id, message.patch.is_backgrounded);
    } else if (message.subtype === 'background_tasks_changed') {
      this.liveBackgroundTasks = message.tasks.filter(task => !task.ambient);
    }
    return false;
  }

  get backgroundTasks(): readonly NativeBackgroundTask[] {
    return this.liveBackgroundTasks;
  }

  getSubagentTranscript(task: NativeBackgroundTask): ProviderBackgroundTask['subagentTranscript'] {
    const start = this.getMatchingAgentStart(task);
    if (!start) return undefined;
    return { agentId: task.task_id, taskToolId: start.taskToolId };
  }

  getRunningBackgroundAgents(): Array<{ taskId: string; sessionId: string; toolCallId: string }> {
    return this.liveBackgroundTasks.flatMap(task => {
      const start = this.getMatchingAgentStart(task);
      if (!start?.sessionId) return [];
      return [{ taskId: task.task_id, sessionId: start.sessionId, toolCallId: start.taskToolId }];
    });
  }

  private getMatchingAgentStart(task: NativeBackgroundTask): ClaudeAgentStart | undefined {
    const start = this.agentStarts.get(task.task_id);
    return task.task_type === 'local_agent' && start?.runId === task.run_id ? start : undefined;
  }

  complete(message: SDKMessage, content: string | undefined): void {
    if (message.type !== 'system' || message.subtype !== 'task_notification') return;
    const backgrounded = this.backgroundModes.get(message.task_id) !== false;
    this.backgroundModes.delete(message.task_id);
    if (this.agentStarts.get(message.task_id)?.runId === message.run_id) {
      this.agentStarts.delete(message.task_id);
    }
    if (backgrounded && !message.skip_transcript && content) {
      this.pending.set(message.task_id, { content });
    }
  }

  consume(content: unknown): string | null {
    const notification = parseClaudeTaskNotification(content);
    if (!notification) return null;
    this.pending.delete(notification.taskId);
    this.turnNotifications.delete(notification.taskId);
    return notification.content;
  }

  /** The latest native init selected a completion: the automatic turn it starts consumes a notification. */
  hasTurnNotifications(): boolean {
    return this.turnNotifications.size > 0;
  }

  takeTurnNotifications(): string[] {
    const contents: string[] = [];
    for (const [taskId, notification] of this.turnNotifications) {
      contents.push(notification.content);
      if (this.pending.get(taskId) === notification) this.pending.delete(taskId);
    }
    this.turnNotifications.clear();
    return contents;
  }

  reset(): void {
    this.pending.clear();
    this.backgroundModes.clear();
    this.agentStarts.clear();
    this.turnNotifications.clear();
    this.liveBackgroundTasks = [];
  }
}
