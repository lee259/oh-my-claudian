import type { ChatRewindResult } from '@/core/execution';
import { t } from '@/i18n/i18n';

import { resolveOpencodeV2MessageId } from '../history/OpencodeSqliteReader';
import { isRecord, OpencodeHttpClient } from '../http/OpencodeHttpClient';
import { readOpencodeHttpMessages } from '../http/OpencodeHttpHistory';
import { assertOpencodeSessionCompatibility, detectOpencodeNativeVersion } from '../runtime/OpencodeVersion';

interface RewindTarget {
  sessionId: string;
  userMessageId: string;
  confirmed: boolean;
  automaticWithdrawal?: boolean;
  isIdle: () => boolean;
}

interface NativeSession {
  id: string;
  revert?: { messageID?: string } | null;
  time?: { busy?: number; idle?: number };
}

interface NativeRewindResult extends ChatRewindResult {
  emptied?: boolean;
}

export async function rewindOpencodeConversation(
  options: RewindTarget & { cliPath: string; cwd: string; databasePath: string; environment: NodeJS.ProcessEnv },
): Promise<NativeRewindResult> {
  assertOpencodeSessionCompatibility(2, await detectOpencodeNativeVersion(options.cliPath, options.environment));
  const client = new OpencodeHttpClient(options.cliPath, options.cwd, options.environment);
  try {
    await client.waitForActivation();
    return await rewindNativeOpencodeConversation(client, options, () => resolveOpencodeV2MessageId(
      options.databasePath, options.sessionId, options.userMessageId, 'user', options.environment,
    ));
  } finally {
    await client.dispose();
  }
}

export async function rewindNativeOpencodeConversation(
  client: Pick<OpencodeHttpClient, 'request'>,
  target: RewindTarget,
  resolveInheritedPrompt: () => Promise<string | null>,
): Promise<NativeRewindResult> {
  const route = `/api/session/${encodeURIComponent(target.sessionId)}`;
  const readSession = async (): Promise<NativeSession> => {
    const { data } = await client.request<{ data: NativeSession }>(route);
    if (data?.id !== target.sessionId) throw new Error(t('chat.rewind.targetMissing'));
    return data;
  };
  const initial = await readSession();
  if (initial.revert) return { canRewind: false, error: t('chat.rewind.existingStage') };
  if (!target.isIdle() || isNativeSessionBusy(initial)) return { canRewind: false, error: t('chat.rewind.busy') };

  const rows = await readOpencodeHttpMessages(client, target.sessionId);
  const findPrompt = (id: string | null) => rows.findIndex(row => row.type === 'user' && row.id === id);
  let index = findPrompt(target.userMessageId);
  if (index === -1 && !target.automaticWithdrawal) index = findPrompt(await resolveInheritedPrompt());
  const messageID = rows[index]?.id;
  if (typeof messageID !== 'string' || !messageID) return { canRewind: false, error: t('chat.rewind.targetMissing') };
  // Output can reach native history after the plugin has stopped listening.
  if (target.automaticWithdrawal && !rows.slice(index + 1).every(isEmptyInterruptionRecord)) {
    return { canRewind: false };
  }
  if (!target.isIdle()) return { canRewind: false, error: t('chat.rewind.busy') };
  if (!target.confirmed) return { canRewind: true };

  const current = await readSession();
  if (current.revert) return { canRewind: false, error: t('chat.rewind.existingStage') };
  if (!target.isIdle() || isNativeSessionBusy(current)) return { canRewind: false, error: t('chat.rewind.busy') };

  let staged = false;
  try {
    const { data } = await client.request<{ data: { messageID?: string; files?: unknown[] } }>(
      route + '/revert/stage', { method: 'POST', body: { messageID, files: false } },
    );
    if (data?.messageID !== messageID || data.files?.length) throw new Error(t('chat.rewind.stageChanged'));
    staged = true;
    await client.request(route + '/revert/commit', { method: 'POST' });
  } catch (error) {
    const current = await readSession();
    if (current.revert?.messageID === messageID) {
      await client.request(route + '/revert', { method: 'DELETE' });
      throw error;
    }
    if (!staged || current.revert) throw error;
    // A commit may have succeeded even though its response was lost.
    const retained = await readOpencodeHttpMessages(client, target.sessionId);
    const conversationIds = (messages: typeof rows) => messages
      .filter(row => row.type === 'user' || row.type === 'assistant')
      .map(row => row.id);
    const expected = conversationIds(rows.slice(0, index));
    const actual = conversationIds(retained);
    if (actual.length !== expected.length || actual.some((id, position) => id !== expected[position])) throw error;
  }
  return {
    canRewind: true,
    sessionStrategy: 'preserve-provider-session',
    emptied: !rows.slice(0, index).some(row => row.type === 'user'),
  };
}

function isNativeSessionBusy(session: NativeSession): boolean {
  const busy = session.time?.busy;
  return typeof busy === 'number' && busy > (session.time?.idle ?? 0);
}

function isEmptyInterruptionRecord(row: Record<string, unknown>): boolean {
  if (row.type === 'idle') return row.outcome === 'interrupted';
  return row.type === 'assistant' && row.finish === 'error'
    && isRecord(row.error) && row.error.type === 'aborted'
    && Array.isArray(row.content) && row.content.length === 0;
}
