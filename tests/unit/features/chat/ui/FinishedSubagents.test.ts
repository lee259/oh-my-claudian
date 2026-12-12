import type { ChatMessage, SubagentInfo } from '@/core/types';
import { finishedSubagents, recordedAgentMessages } from '@/features/chat/ui/FinishedSubagents';

function run(id: string, changes: Partial<SubagentInfo> = {}): ChatMessage {
  const subagent: SubagentInfo = {
    id: 'reused', description: 'Review', status: 'completed', result: id, isExpanded: false,
    toolCalls: [], ...changes,
  };
  return { id, role: 'assistant', timestamp: 1, content: '', toolCalls: [
    { id: 'reused', name: 'Agent', input: {}, status: 'completed', subagent },
  ] };
}

it('keeps reused tool ids distinct and orders by completion without promoting nested tools', () => {
  const parent = run('first', { completedAt: 10, toolCalls: run('nested').toolCalls });
  const failed = run('second', { asyncStatus: 'error', completedAt: 20 });
  const entries = finishedSubagents([parent, failed, run('pending', { asyncStatus: 'pending' })], new Set());
  expect(entries.map(entry => entry.status)).toEqual(['error', 'completed']);
  expect(recordedAgentMessages(entries[1])[0].toolCalls).toHaveLength(1);
  expect(finishedSubagents([parent, failed], new Set(), new Set([entries[1].key]))).toEqual([entries[0]]);
});

it('groups confirmed continuations only and lets a new run reappear after clear', () => {
  const first = run('first', { agentId: 'same', prompt: 'Check' });
  const second = run('second', { agentId: 'same', prompt: 'Continue' });
  const cleared = new Set([finishedSubagents([first], new Set())[0].key]);
  const entries = finishedSubagents([first, second], new Set(), cleared);
  expect(entries).toHaveLength(1);
  expect(recordedAgentMessages(entries[0]).map(m => m.content)).toEqual(['Check', 'first', 'Continue', 'second']);
  expect(finishedSubagents([first, second], new Set(['same']))).toHaveLength(0);
  expect(finishedSubagents([first, run('next', { agentId: 'same', status: 'running' })], new Set())).toHaveLength(0);
});
