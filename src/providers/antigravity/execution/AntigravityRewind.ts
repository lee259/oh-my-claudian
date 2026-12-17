import { readAntigravityTranscript, resolveReplyHistory } from '../history/AntigravityHistoryStore';
import type { AntigravityInheritedHistory } from '../types';

type RewindTarget =
  | { kind: 'fresh' }
  | { kind: 'fork'; step: string; inheritedHistory: AntigravityInheritedHistory[]; digest: string };

/** A displayed prompt must belong to this branch. A missing prior id alone never implies a fresh start. */
export async function resolveAntigravityRewind(
  root: string,
  sessionId: string,
  inherited: readonly AntigravityInheritedHistory[],
  userMessageId: string,
  previousReply: string | undefined,
): Promise<RewindTarget | null> {
  const match = /^([\w-]+):(0|[1-9]\d*):user$/.exec(userMessageId);
  if (!match) return null;
  const index = Number(match[2]);
  const lineage = [...inherited, { sessionId, endStep: Infinity }];
  const owner = lineage.find(segment => index < segment.endStep);
  if (!Number.isSafeInteger(index) || owner?.sessionId !== match[1]) return null;
  const transcript = await readAntigravityTranscript(root, owner.sessionId);
  const prompt = transcript?.steps.find(step => step.step_index === index);
  if (prompt?.type !== 'USER_INPUT') return null;
  if (index === 0 && previousReply === undefined) return { kind: 'fresh' };
  if (!previousReply) return null;
  const cut = await resolveReplyHistory(root, inherited, sessionId, previousReply);
  if (cut?.inheritedHistory.at(-1)?.endStep !== index) return null;
  return { kind: 'fork', step: previousReply, ...cut };
}
