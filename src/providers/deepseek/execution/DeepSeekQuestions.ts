import type { ProviderInteractionIdentity, ProviderInteractionPort, ProviderInteractionTimeout } from '@/core/execution/ProviderInteractionPort';
import { t } from '@/i18n/i18n';

import { type DeepSeekRemoteClient, isRecord } from '../remote/DeepSeekRemoteClient';

/** A foreground tool wait may expire independently. Only the Host's blocking timeout owns this prompt. */
function blockingTimeout(
  client: DeepSeekRemoteClient, agentId: string, timeout: unknown, signal: AbortSignal,
): ProviderInteractionTimeout | undefined {
  if (!isRecord(timeout) || typeof timeout.id !== 'string' || !timeout.id) return undefined;
  const args = { agentId, id: timeout.id };
  return {
    watch: update => client.subscribe('userQuestions/watchTimeout', args, frame => {
      if (signal.aborted || !isRecord(frame)) return;
      if (frame.held === true) update(null);
      else if (typeof frame.remainingMs === 'number' && Number.isFinite(frame.remainingMs)) update(frame.remainingMs);
    }, () => { /* Native cancellation still owns dismissal when the stream ends. */ }),
    hold: async () => {
      if (signal.aborted) return false;
      return await client.call('userQuestions/holdTimeout', args, { signal }) === true;
    },
  };
}

export async function requestDeepSeekQuestions(
  port: ProviderInteractionPort, client: DeepSeekRemoteClient, agentId: string, identity: ProviderInteractionIdentity,
  request: Record<string, unknown>, signal: AbortSignal,
) {
  const timeout = blockingTimeout(client, agentId, request.timeout, signal);
  const questions = Array.isArray(request.questions) ? request.questions.filter(isRecord) : [];
  const single = questions.length === 1 ? questions[0] : undefined;
  if (single && isRecord(single.intent) && single.intent.kind === 'approval') {
    const decisionOptions = Array.isArray(single.options) ? single.options.filter(isRecord).flatMap(option =>
      typeof option.label === 'string' && option.label ? [{ label: option.label, value: option.label }] : []) : [];
    const computerUse = single.id === 'cua-app-access' || single.id === 'cua-system-input';
    const answer = await port.requestApproval({
      ...identity, kind: 'approval', input: {}, timeout, exactOptionSelection: true, decisionOptions,
      toolName: t(computerUse ? 'chat.timer.computerUse' : 'chat.approval.title'),
      description: typeof single.question === 'string' ? single.question : t('chat.approval.deepseekRequest'),
      decisionReason: typeof single.detail === 'string' ? single.detail : undefined,
    }, signal);
    const selected = typeof answer.decision === 'object' ? answer.decision.value : null;
    // An empty selection can persist a denial. Esc must cancel without selecting any scope.
    if (!selected || !decisionOptions.some(option => option.value === selected)) {
      return { answer, outcome: { kind: 'rejected', error: {
        name: 'UserQuestionError', code: 'ASK_CANCELLED', message: 'the user cancelled ask_user_question',
      } } };
    }
    return { answer, outcome: { kind: 'result', value: { answers: [{ id: single.id, selected: [selected] }] } } };
  }
  const acknowledgement = single?.id === 'cua-first-use' && single.intent === undefined && typeof single.detail === 'string'
    && Array.isArray(single.options) && single.options.length === 1 && single.multiSelect !== true;
  const input = { questions: questions.map(question => ({ ...question, isOther: !acknowledgement })) };
  const answer = await port.askUserQuestion({ ...identity, kind: 'question', input, timeout, acknowledgement }, signal);
  return { answer, outcome: { kind: 'result', value: questionAnswers(request, answer.answers) } };
}

function questionAnswers(request: Record<string, unknown>, answers: Record<string, string | string[]> | null): unknown {
  return { answers: Array.isArray(request.questions) ? request.questions.filter(isRecord).map(question => {
    const id = typeof question.id === 'string' ? question.id : '';
    const text = typeof question.question === 'string' ? question.question : '';
    // Own-key reads keep inherited entries out; the string check and ?? retain the
    // original question-text fallback, including an own empty-string text key.
    const value = (answers && Object.hasOwn(answers, id) ? answers[id] : undefined)
      ?? (answers && typeof question.question === 'string' && Object.hasOwn(answers, text) ? answers[text] : undefined);
    const values = Array.isArray(value) ? value : value ? [value] : [];
    const options = Array.isArray(question.options) ? question.options.filter(isRecord).map(option => option.label) : [];
    const selected = values.filter(value => options.includes(value));
    const custom = values.filter(value => !options.includes(value)).join('\n');
    return { id, selected, ...(custom ? { custom } : {}) };
  }) : [] };
}
