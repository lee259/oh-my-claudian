import type { ChatMessage } from '../types';
import type { ProviderId } from '../types/provider';
import type {
  ProviderExecutionEvent,
  ProviderSessionEvent,
} from './ProviderExecutionEvent';
import type { ProviderExecutionRequest } from './ProviderExecutionRequest';
import type {
  ProviderSessionSnapshot,
  ProviderSessionStatus,
} from './ProviderSessionSnapshot';

export interface ProviderExecutionRun {
  /** Oh My Claudian-local identities shared by every requested event envelope. */
  readonly executionId: string;
  readonly turnId: string;
  /**
   * Terminates exactly once with turn_completed, cancelled, or execution_error.
   * Ending iteration early cancels native work and detaches run listeners.
   */
  readonly events: AsyncIterable<ProviderExecutionEvent>;
  /** Idempotently cancels only this requested execution. */
  cancel(): void;
}

/**
 * One independent provider-native session/process lifecycle.
 *
 * Implementations accept at most one requested execution at a time. Expected
 * provider, transport, cancellation, and missing-session failures terminate
 * the run stream; only API misuse fails directly. Disposal is idempotent,
 * cancels native work and pending interactions, fences late events, and
 * prevents later execution. Requested events are never duplicated through
 * the session-level listener channel.
 */
/** A review the provider denied, which the user may approve again for one retry. */
export interface ProviderReviewDenialOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  /** Records the approval natively; false when the session moved on before it could. */
  approve(): Promise<boolean>;
}

export interface ProviderBackgroundTask {
  /** Opaque live-task identity, scoped to the provider session. */
  readonly id: string;
  readonly description: string;
  readonly agentType?: string;
  /** Read-only transcript identity, when the provider can identify the live subagent. */
  readonly subagentTranscript?: { readonly agentId: string; readonly taskToolId: string };
  readonly readTranscript?: () => Promise<ChatMessage[] | null>;
  readonly stopping?: boolean;
}

export interface ProviderExecutionSession {
  readonly providerId: ProviderId;
  readonly sessionInstanceId: string;
  execute(request: ProviderExecutionRequest): ProviderExecutionRun;
  cancel(): void;
  getSnapshot(): ProviderSessionSnapshot;
  getStatus(): ProviderSessionStatus;
  /** Whether provider-owned work is still active after the requested turn ends. */
  hasBackgroundWork?(): boolean;
  /** The provider cannot safely branch while this session owns additional work. */
  blocksStreamingFork?(): boolean;
  /** Process-bound work may prevent cooling without making the chat busy. */
  blocksIdleRelease?(): boolean;
  /** Live tasks belong to the current session and are never persisted. */
  getBackgroundTasks?(): readonly ProviderBackgroundTask[];
  /** Requests Stop for one live task. Stale or already stopping tasks return false. */
  stopBackgroundTask?(id: string): Promise<boolean>;
  /** Recent denials eligible for an explicit user-approved retry in this session. */
  getReviewDenials?(): readonly ProviderReviewDenialOption[];
  onEvent(listener: (event: ProviderSessionEvent) => void): () => void;
  dispose(): Promise<void>;
}
