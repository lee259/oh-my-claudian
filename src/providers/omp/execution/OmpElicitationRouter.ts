import {
  type PendingInteraction,
  PendingInteractionLedger,
  type ProviderInteractionDismissReason,
  type ProviderInteractionPort,
} from '../../../core/execution';
import type { AskUserAnswers } from '../../../core/types';
import type {
  ACPCreateElicitationRequest,
  ACPCreateElicitationResponse,
  ACPElicitationEnumOption,
  ACPElicitationProperty,
} from '../../acp';

interface OmpElicitationQuestion {
  readonly fieldId: string;
  readonly kind: 'choice' | 'boolean' | 'text';
  readonly multiSelect: boolean;
  readonly options: readonly ACPElicitationEnumOption[];
  readonly otherFieldId?: string;
  readonly question: string;
}

const CANCELLED: ACPCreateElicitationResponse = { action: 'cancel' };
const OTHER_FIELD_SUFFIX = '__other';

/**
 * Answers OMP's ACP form elicitations (such as `/plan` approval and select/confirm/input dialogs)
 * through Claudian's question UI. Fails closed on dismissal, abort, or unrecognized input.
 */
export class OmpElicitationRouter {
  private sequence = 0;
  private readonly pending: PendingInteractionLedger;

  constructor(
    private readonly interactionPort: ProviderInteractionPort,
    private readonly sessionInstanceId: string,
    private readonly getTurnId: () => string | null,
  ) {
    this.pending = new PendingInteractionLedger(interactionPort);
  }

  async handle(request: ACPCreateElicitationRequest, signal?: AbortSignal): Promise<ACPCreateElicitationResponse> {
    const turnId = this.getTurnId();
    const questions = parseOmpQuestions(request);
    if (!turnId || !questions || signal?.aborted) return CANCELLED;

    const pending = this.#begin(`${this.sessionInstanceId}:elicitation:${++this.sequence}`, signal);
    if (!pending) return CANCELLED;

    let dismissReason: ProviderInteractionDismissReason = 'cancelled';
    try {
      const response = await this.interactionPort.askUserQuestion({
        input: {
          questions: questions.map((question, index) => ({
            header: questions.length === 1 ? 'OMP' : `Q${index + 1}`,
            id: question.fieldId,
            isOther: question.kind === 'text' || Boolean(question.otherFieldId),
            multiSelect: question.multiSelect,
            options: question.options.map(option => ({
              description: '',
              label: option.title || option.const,
              value: option.const,
            })),
            question: question.question,
          })),
        },
        interactionId: pending.interactionId,
        kind: 'question',
        nativeContext: {
          sessionId: request.sessionId,
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        },
        sessionInstanceId: this.sessionInstanceId,
        turnId,
      }, pending.signal);

      if (this.pending.isStaleResponse(pending, response) || this.getTurnId() !== turnId) {
        dismissReason = 'native-rejected';
        return CANCELLED;
      }
      dismissReason = 'resolved';
      if (!response.answers) return { action: 'decline' };
      return buildOmpElicitationResponse(questions, response.answers);
    } catch {
      return CANCELLED;
    } finally {
      this.pending.settle(pending, dismissReason);
      this.pending.release(pending);
    }
  }

  dismissAll(reason: ProviderInteractionDismissReason): void {
    this.pending.dismissAll(reason);
  }

  #begin(interactionId: string, signal?: AbortSignal): PendingInteraction | null {
    this.dismissAll('superseded');
    return this.pending.begin(interactionId, signal);
  }
}

function extractOptions(property: ACPElicitationProperty, multiSelect: boolean): ACPElicitationEnumOption[] {
  const raw = multiSelect
    ? property.items?.anyOf ?? property.items?.oneOf ?? property.items?.enum?.map(value => ({ const: value }))
    : property.oneOf ?? property.enum?.map(value => ({ const: value }));
  return (raw ?? []).filter(option => typeof option?.const === 'string');
}

function parseOmpQuestions(request: ACPCreateElicitationRequest): OmpElicitationQuestion[] | null {
  const properties = request.requestedSchema?.properties;
  if (!properties || typeof properties !== 'object') return null;
  const entries = Object.entries(properties);
  const questions: OmpElicitationQuestion[] = [];
  for (const [fieldId, property] of entries) {
    if (fieldId.endsWith(OTHER_FIELD_SUFFIX) || !property || typeof property !== 'object') continue;
    const questionText = property.title || request.message;
    if (property.type === 'boolean') {
      questions.push({
        fieldId,
        kind: 'boolean',
        multiSelect: false,
        options: [
          { const: 'true', title: 'Yes' },
          { const: 'false', title: 'No' },
        ],
        question: questionText,
      });
      continue;
    }
    const multiSelect = property.type === 'array';
    const options = extractOptions(property, multiSelect);
    const otherFieldId = `${fieldId}${OTHER_FIELD_SUFFIX}`;
    if (options.length > 0) {
      questions.push({
        fieldId,
        kind: 'choice',
        multiSelect,
        options,
        ...(Object.hasOwn(properties, otherFieldId) ? { otherFieldId } : {}),
        question: questionText,
      });
    } else if (property.type === 'string' || property.type === 'number' || property.type === 'integer') {
      questions.push({
        fieldId,
        kind: 'text',
        multiSelect: false,
        options: [],
        question: questionText,
      });
    }
  }
  return questions.length > 0 ? questions : null;
}

function buildOmpElicitationResponse(
  questions: readonly OmpElicitationQuestion[],
  answers: AskUserAnswers,
): ACPCreateElicitationResponse {
  const content: Record<string, string | string[] | boolean> = {};
  for (const question of questions) {
    const raw = (Object.hasOwn(answers, question.fieldId) ? answers[question.fieldId] : undefined)
      ?? (Object.hasOwn(answers, question.question) ? answers[question.question] : undefined);
    if (raw === undefined) continue;
    const values = (Array.isArray(raw) ? raw : [raw]).map(value => value.trim()).filter(Boolean);
    if (values.length === 0) continue;

    if (question.kind === 'boolean') {
      const normalized = values[0].toLowerCase();
      if (normalized === 'true' || normalized === 'yes') content[question.fieldId] = true;
      else if (normalized === 'false' || normalized === 'no') content[question.fieldId] = false;
      continue;
    }

    if (question.kind === 'text') {
      content[question.fieldId] = values.join('\n');
      continue;
    }

    const selected: string[] = [];
    const freeText: string[] = [];
    for (const value of values) {
      const option = question.options.find(entry => entry.const === value)
        ?? question.options.find(entry => entry.title === value);
      if (option) selected.push(option.const);
      else freeText.push(value);
    }
    if (question.multiSelect) {
      if (selected.length > 0) content[question.fieldId] = selected;
    } else if (selected[0]) {
      content[question.fieldId] = selected[0];
    }
    if (freeText.length > 0 && question.otherFieldId) {
      content[question.otherFieldId] = freeText.join('\n');
    }
  }
  if (Object.keys(content).length === 0) return { action: 'decline' };
  return { action: 'accept', content };
}
