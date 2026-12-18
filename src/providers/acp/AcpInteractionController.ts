import type {
  ProviderInteractionDismissReason,
  ProviderInteractionPort,
} from '../../core/execution';
import {
  buildAcpApprovalDecisionOptions,
  mapAcpApprovalDecision,
} from './AcpPermissionAdapter';
import type {
  AcpPermissionOption,
  AcpRequestPermissionRequest,
  AcpRequestPermissionResponse,
} from './types';

const CANCELLED_RESPONSE: AcpRequestPermissionResponse = {
  outcome: { outcome: 'cancelled' },
};

interface PendingInteraction {
  readonly sessionId: string;
  readonly toolCallId: string;
  readonly abortController: AbortController;
  dismissed: boolean;
}

export interface AcpPermissionPresentation {
  readonly blockedPath?: string;
  readonly decisionReason?: string;
  readonly description: string;
  readonly toolName: string;
}

export interface AcpInteractionControllerOptions {
  readonly describePermissionOption?: (option: AcpPermissionOption) => string | undefined;
  readonly getTurnId: () => string | null;
  readonly interactionPort: ProviderInteractionPort;
  readonly onPermissionDenied?: (toolCallId: string) => void;
  readonly presentPermission?: (
    request: AcpRequestPermissionRequest,
    input: Readonly<Record<string, unknown>>,
  ) => AcpPermissionPresentation;
  readonly sessionInstanceId: string;
}

export class AcpInteractionController {
  private disposed = false;
  private interactionSequence = 0;
  private readonly pending = new Map<string, PendingInteraction>();

  constructor(private readonly options: AcpInteractionControllerOptions) {}

  async requestPermission(
    request: AcpRequestPermissionRequest,
    signal?: AbortSignal,
  ): Promise<AcpRequestPermissionResponse> {
    const turnId = this.options.getTurnId();
    if (this.disposed || !turnId || signal?.aborted) {
      return CANCELLED_RESPONSE;
    }

    const interactionId = [
      this.options.sessionInstanceId,
      'approval',
      ++this.interactionSequence,
    ].join(':');
    const abortController = new AbortController();
    const pending: PendingInteraction = {
      sessionId: request.sessionId,
      toolCallId: request.toolCall.toolCallId,
      abortController,
      dismissed: false,
    };
    this.pending.set(interactionId, pending);

    const abortFromCaller = (): void => {
      this.dismiss(interactionId, 'cancelled');
      abortController.abort();
    };
    signal?.addEventListener('abort', abortFromCaller, { once: true });

    try {
      const input = normalizeToolInput(request.toolCall.rawInput);
      const presentation = this.options.presentPermission?.(request, input) ?? {
        description: request.toolCall.title || 'ACP permission request',
        toolName: request.toolCall.title || request.toolCall.kind || 'tool',
      };
      // A detached presentation may never settle its approval promise.
      const cancelled = new Promise<null>(resolve => {
        abortController.signal.addEventListener('abort', () => resolve(null), { once: true });
      });
      const approval = this.options.interactionPort.requestApproval({
        ...(presentation.blockedPath
          ? { blockedPath: presentation.blockedPath }
          : {}),
        decisionOptions: buildAcpApprovalDecisionOptions(
          request.options,
          this.options.describePermissionOption,
        ),
        ...(presentation.decisionReason
          ? { decisionReason: presentation.decisionReason }
          : {}),
        description: presentation.description,
        exactOptionSelection: true,
        input,
        interactionId,
        kind: 'approval',
        nativeContext: {
          sessionId: request.sessionId,
          toolCallId: request.toolCall.toolCallId,
        },
        sessionInstanceId: this.options.sessionInstanceId,
        toolName: presentation.toolName,
        turnId,
      }, abortController.signal);

      const response = await Promise.race([approval, cancelled]);
      if (!response || pending.dismissed) return CANCELLED_RESPONSE;
      if (response.interactionId !== interactionId) {
        this.dismiss(interactionId, 'native-rejected');
        return CANCELLED_RESPONSE;
      }
      if (this.options.getTurnId() !== turnId) {
        this.dismiss(interactionId, 'superseded');
        return CANCELLED_RESPONSE;
      }

      this.dismiss(interactionId, 'resolved');
      const mappedResponse = mapAcpApprovalDecision(response.decision, request.options);
      const mappedOutcome = mappedResponse.outcome;
      const rejectedOption = mappedOutcome.outcome === 'selected'
        && request.options.find(option => option.optionId === mappedOutcome.optionId)?.kind.startsWith('reject');
      if (
        response.decision === 'deny'
        || rejectedOption
      ) {
        this.options.onPermissionDenied?.(request.toolCall.toolCallId);
      }
      return mappedResponse;
    } catch {
      this.dismiss(interactionId, 'cancelled');
      return CANCELLED_RESPONSE;
    } finally {
      signal?.removeEventListener('abort', abortFromCaller);
      this.pending.delete(interactionId);
    }
  }

  dismissToolCall(sessionId: string, toolCallId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId || pending.toolCallId !== toolCallId) continue;
      this.dismiss(id, 'native-rejected');
      pending.abortController.abort();
    }
  }

  dismissAll(reason: ProviderInteractionDismissReason): void {
    for (const [interactionId, pending] of this.pending) {
      this.dismiss(interactionId, reason);
      pending.abortController.abort();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.dismissAll('session-disposed');
  }

  private dismiss(
    interactionId: string,
    reason: ProviderInteractionDismissReason,
  ): void {
    const pending = this.pending.get(interactionId);
    if (!pending || pending.dismissed) return;
    pending.dismissed = true;
    this.options.interactionPort.dismissInteraction(interactionId, reason);
  }
}

function normalizeToolInput(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return value === undefined ? {} : { value };
}
