import { randomUUID } from 'node:crypto';

import type { ProviderSessionEvent } from '@/core/execution';

import { AcpExecutionEventNormalizer, type AcpSessionNotification, type AcpToolStreamAdapter } from '../../acp';
import { grokReplyId } from '../history/GrokHistoryStore';

export class GrokWakeTurn {
  readonly turnId = randomUUID();
  private readonly normalizer: AcpExecutionEventNormalizer;
  private sequence = 0;

  constructor(
    readonly promptId: string,
    private readonly reminderId: string,
    reminder: string,
    private readonly sessionId: string,
    private readonly sessionInstanceId: string,
    private readonly emit: (event: ProviderSessionEvent) => void,
    toolStreamAdapter: AcpToolStreamAdapter,
  ) {
    this.normalizer = new AcpExecutionEventNormalizer({
      scope: { kind: 'background', sessionInstanceId, turnId: this.turnId },
      toolStreamAdapter,
    });
    emit({ type: 'background_turn_started', scope: this.scope(), providerSessionId: sessionId });
    if (reminder) emit({ type: 'task_notification', scope: this.scope(), content: reminder });
  }

  update(update: AcpSessionNotification['update']): void {
    if (update.sessionUpdate === 'agent_message_chunk') {
      update = { ...update, messageId: grokReplyId(this.reminderId) };
    }
    for (const event of this.normalizer.normalize(update).events) {
      this.emit({ ...event, scope: this.scope() });
    }
  }

  finish(completed: boolean): void {
    this.normalizer.dispose();
    this.emit({
      type: 'background_turn_completed',
      scope: this.scope(),
      nativeAssistantId: grokReplyId(this.reminderId),
      providerSessionId: this.sessionId,
      reason: completed ? 'completed' : 'provider-ended',
    });
  }

  private scope() {
    return { kind: 'background' as const, sessionInstanceId: this.sessionInstanceId,
      turnId: this.turnId, sequence: ++this.sequence };
  }
}
