import type { ChatMessage, SubagentInfo } from '@/core/types';

import { isTerminalSubagentTranscriptStatus } from '../OpenSubagentTranscriptEvent';

interface RecordedRun {
  key: string;
  agent: SubagentInfo;
  timestamp: number;
}

export interface FinishedSubagent {
  key: string;
  description: string;
  agentId?: string;
  status: 'completed' | 'error' | 'orphaned';
  endedAt: number;
  runs: RecordedRun[];
}

/** Only top-level, recorded runs belong in the current conversation's task list. */
export function finishedSubagents(
  messages: readonly ChatMessage[],
  liveIds: ReadonlySet<string>,
  cleared?: ReadonlySet<string>,
  liveToolIds?: ReadonlySet<string>,
): FinishedSubagent[] {
  const groups = new Map<string, FinishedSubagent>();
  const seen = new Set<string>();
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    for (const tool of message.toolCalls ?? []) {
      const agent = tool.subagent;
      if (!agent) continue;
      const key = JSON.stringify([message.id, tool.id]);
      if (seen.has(key)) continue;
      seen.add(key);
      const identity = agent.agentId ? JSON.stringify(['agent', agent.agentId]) : key;
      const status = agent.asyncStatus ?? agent.status;
      if (
        !isTerminalSubagentTranscriptStatus(status)
        || (agent.agentId && liveIds.has(agent.agentId))
        || liveToolIds?.has(tool.id)
      ) {
        groups.delete(identity);
        continue;
      }
      if (!agent.result && !agent.prompt && !agent.toolCalls.length && !agent.agentId) continue;
      const timestamp = agent.completedAt ?? message.completedAt ?? message.timestamp;
      const runs = groups.get(identity)?.runs ?? [];
      runs.push({ key, agent, timestamp });
      groups.set(identity, {
        key, description: agent.description, agentId: agent.agentId, status, endedAt: timestamp, runs,
      });
    }
  }
  return Array.from(groups.values()).filter(entry => !cleared?.has(entry.key))
    .sort((a, b) => b.endedAt - a.endedAt);
}

/** Render only recorded content if there is no provider-native transcript. */
export function recordedAgentMessages(entry: FinishedSubagent): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const { key, agent, timestamp } of entry.runs) {
    if (agent.prompt) messages.push({
      id: key + '-request', role: 'user', content: agent.prompt, timestamp: agent.startedAt ?? timestamp,
    });
    if (agent.result || agent.toolCalls.length) messages.push({
      id: key + '-response', role: 'assistant', content: agent.result ?? '', timestamp,
      toolCalls: agent.toolCalls,
    });
  }
  return messages;
}
