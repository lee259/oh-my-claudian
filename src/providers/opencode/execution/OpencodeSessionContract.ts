import type { ProviderAsyncSubagentCompletedEvent, ProviderBackgroundOutputEvent, ProviderBackgroundTask, ProviderSessionConfig, ProviderSystemInstructions } from '@/core/execution';
import type { ObsidianWorkspaceToolBridgeConnection } from '@/core/obsidian/ObsidianWorkspaceToolBridge';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { SubagentProgress } from '@/core/types';
import type { AcpPromptRequest, AcpPromptResponse, AcpSessionConfigOption, AcpSessionModelState, AcpSessionModeState, AcpSessionNotification } from '@/providers/acp';

import type { OpencodeTextRange } from '../runtime/buildOpencodePrompt';
import type { OpencodeForkSource } from '../types';

type WithoutScope<T> = T extends unknown ? Omit<T, 'scope'> : never;
export type OpencodeNativeOutput = WithoutScope<ProviderBackgroundOutputEvent>;

export type OpencodeExecutionProfile = 'managed' | 'passive' | 'readonly';

export interface OpencodeKernelConnectOptions {
  readonly selectedRawModelId?: string;
  readonly selectedModeId?: string;
  readonly profile: OpencodeExecutionProfile;
  readonly systemInstructions: ProviderSystemInstructions;
  readonly obsidianWorkspaceToolBridgeConnection?: ObsidianWorkspaceToolBridgeConnection;
}

export interface OpencodeNativeSessionInfo {
  readonly sessionId: string;
  readonly nativeVersion?: 1 | 2;
  readonly databasePath: string | null;
  readonly configOptions?: AcpSessionConfigOption[] | null;
  readonly models?: AcpSessionModelState | null;
  readonly modes?: AcpSessionModeState | null;
}

export interface OpencodeSessionKernelOptions {
  readonly openNativeInteraction?: () => { turnId: string; close(): void } | undefined;
  readonly onBackgroundTasksChanged?: () => void;
  readonly onNativeTaskStarted?: (sessionId: string, originatingTurnId: string) => string | undefined;
  readonly onNativeTaskCompleted?: (event: Omit<ProviderAsyncSubagentCompletedEvent, 'scope'>) => void;
  readonly onNativeSubagentProgress?: (progress: SubagentProgress) => void;
  readonly onNativeOutput?: (event: OpencodeNativeOutput, childSessionId?: string) => void;
  readonly onNativeTurn?: (status: 'started' | 'completed', error?: string, requested?: boolean) => void;
  readonly artifactsSubdir?: string;
  readonly config: ProviderSessionConfig;
  readonly databasePath?: string;
  readonly nativeVersion?: 1 | 2;
  readonly getActiveTurnId: () => string | null;
  readonly onClosed: (error: Error) => void;
  readonly onNotification: (notification: AcpSessionNotification) => void;
  readonly onPermissionDenied?: (toolCallId: string) => void;
  readonly plugin: ProviderWorkerHost;
  readonly sessionInstanceId: string;
}

export interface OpencodeSessionKernel {
  /** An admitted prompt whose user boundary has not been emitted yet. */
  readonly unannouncedPromptId?: string;
  connect(options: OpencodeKernelConnectOptions): Promise<void>;
  openSession(resumeSessionId?: string): Promise<OpencodeNativeSessionInfo>;
  openFork?(source: OpencodeForkSource): Promise<OpencodeNativeSessionInfo>;
  setAutoApprove?(enabled: boolean): void;
  setConfigOption(request: Record<string, unknown>): Promise<{
    configOptions?: AcpSessionConfigOption[] | null;
  }>;
  /** `userText` locates typed input whose native skill mentions may be resolved. */
  prompt(request: AcpPromptRequest, userText?: OpencodeTextRange | null, webTurn?: {
    instruction: string; signal: AbortSignal;
  }): Promise<Pick<
    AcpPromptResponse,
    'usage' | 'userMessageId'
  > & Partial<Pick<AcpPromptResponse, 'stopReason'>> & { readonly nativeAssistantId?: string }>;
  /** Native protocols without an inbox decline running-turn input. */
  steer?(request: AcpPromptRequest, userText?: OpencodeTextRange | null): Promise<boolean>;
  getBackgroundTasks?(): readonly ProviderBackgroundTask[];
  stopBackgroundTask?(id: string): Promise<boolean>;
  blocksIdleRelease?(): boolean;
  cancel(sessionId: string): void;
  dispose(): Promise<void>;
}

export class OpencodeSessionMissingError extends Error {
  readonly name = 'OpencodeSessionMissingError';

  constructor(
    readonly sessionId: string,
    readonly providerError: unknown,
  ) {
    super(providerError instanceof Error
      ? providerError.message
      : 'OpenCode session is missing');
  }
}
