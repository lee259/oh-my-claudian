import type { ChatState } from '@/features/chat/state/ChatState';
import { t } from '@/i18n/i18n';

import type { ZenPreview } from './ZenModeController';

function stripPreviewMarkdown(line: string): string {
  return line
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Bounded text projection, independent of whether the transcript is visible. */
export function getZenActivityPreview(state: ChatState | null | undefined, title: string): ZenPreview {
  const working = state?.isStreaming ?? false;
  const requiresAction = state?.phase === 'needs-you';
  const hasMessages = (state?.messages.length ?? 0) > 0;
  const startedAt = working ? state?.responseStartTime : null;
  const status = { title, startedAt, hasMessages, working, requiresAction };
  if (requiresAction) return { ...status, text: t('chat.zen.actionRequired') };
  const message = state?.messages.at(-1);
  if (!working && message?.isInterrupt) return { ...status, text: t('chat.rendering.interrupted') };
  const runningTool = message?.toolCalls?.slice().reverse().find(tool => tool.status === 'running');
  let text: string;
  if (working && runningTool) text = t('chat.zen.toolRunning', { tool: runningTool.name });
  else if (working && state?.response.thinking && !state.response.text) text = t('chat.zen.thinking');
  else {
    const finalText = message?.contentBlocks?.slice().reverse().find(block => block.type === 'text');
    const content = finalText?.type === 'text' ? finalText.content : message?.content;
    const reply = working && message?.role === 'user' ? undefined : content;
    text = state?.response.text || reply || t(working ? 'chat.zen.working' : 'chat.home.title');
  }
  const error = !working && message?.role === 'assistant'
    ? message.content.slice(-1000).match(/(?:^|\n)\*\*Error:\*\* ([^\n]+)\s*$/)?.[1] : undefined;
  if (error) text = error;
  const before = text.charCodeAt(999);
  const after = text.charCodeAt(1000);
  const scanEnd = before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF ? 999 : 1000;
  let prefix = stripPreviewMarkdown(text.slice(0, scanEnd).trim().split(/\r?\n/, 1)[0]);
  const failed = !working && (state?.attention?.outcome === 'error' || !!error);
  const duration = message?.durationSeconds ?? (message?.turnStats && message.turnStats.durationMs / 1000);
  if (failed) prefix = [t('chat.history.failedResult'), prefix].filter(Boolean).join(' · ');
  else if (!working && message?.role === 'assistant' && duration !== undefined && Number.isFinite(duration) && duration >= 0) {
    const minutes = Math.floor(duration / 60);
    const seconds = Math.floor(duration % 60);
    const elapsed = minutes ? t('chat.completedWork.minutes', { minutes, seconds }) : t('chat.completedWork.seconds', { seconds });
    prefix = [elapsed, prefix].filter(Boolean).join(' · ');
  }
  // Array.from keeps a trailing supplementary-plane character intact.
  const characters = Array.from(prefix);
  return { ...status, failed, text: characters.length > 240 ? `${characters.slice(0, 239).join('')}…` : prefix };
}
