import type {
  CanUseTool,
  PermissionMode as SDKPermissionMode,
  PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';

import type {
  ProviderApprovalDecisionOption,
  ProviderInteractionDismissReason,
  ProviderInteractionPort,
} from '../../../core/execution';
import {
  getActionDescription,
  getActionPattern,
} from '../../../core/security/approvalRules';
import { evaluatePathAccess } from '../../../core/storage/pathAccessPolicy';
import {
  isEditTool,
  TOOL_ASK_USER_QUESTION,
  TOOL_EXIT_PLAN_MODE,
} from '../../../core/tools/toolNames';
import type { PermissionMode } from '../../../core/types/settings';
import { buildPersistentPermissionUpdates } from '../security/ClaudePermissionUpdates';

const ONE_TIME_APPROVAL_OPTIONS: readonly ProviderApprovalDecisionOption[] = [
  { label: 'Deny', value: 'Deny', decision: 'deny' },
  { label: 'Allow once', value: 'Allow once', decision: 'allow' },
];

const PERSISTABLE_APPROVAL_OPTIONS: readonly ProviderApprovalDecisionOption[] = [
  ...ONE_TIME_APPROVAL_OPTIONS,
  { label: 'Always allow', value: 'Always allow', decision: 'allow-always' },
];

export interface ClaudeExecutionInteractionDeps {
  readonly interactionPort: ProviderInteractionPort;
  readonly sessionInstanceId: string;
  readonly getBackgroundApproval?: (agentId: string) => {
    id: string;
    allowedTools: ReadonlySet<string> | null;
    bypass: boolean;
  } | null | undefined;
  readonly getTurnId: () => string | null;
  readonly isToolAllowed: (toolName: string) => boolean;
  readonly getPermissionMode: () => PermissionMode;
  readonly resolveSdkPermissionMode: (
    mode: PermissionMode,
  ) => SDKPermissionMode;
  readonly onToolBlocked: (toolUseId: string) => void;
  readonly workspaceRoot?: string;
}

export class ClaudeInteractionHandler {
  private readonly agentApprovals = new Map<string, { agentId: string; owner: string; controller: AbortController }>();
  private readonly pendingInteractionIds = new Set<string>();

  constructor(private readonly deps: ClaudeExecutionInteractionDeps) {}

  readonly canUseTool: CanUseTool = async (
    toolName,
    input,
    options,
  ): Promise<PermissionResult> => {
    const agentId = options.agentID;
    const background = agentId ? this.deps.getBackgroundApproval?.(agentId) : undefined;
    if (background === null || (background && (options.signal.aborted
      || toolName === TOOL_ASK_USER_QUESTION || toolName === TOOL_EXIT_PLAN_MODE))) {
      return { behavior: 'deny', message: 'No active agent approval scope for this request.', interrupt: false };
    }
    if (!this.deps.isToolAllowed(toolName) || (background?.allowedTools && !background.allowedTools.has(toolName))) {
      return {
        behavior: 'deny',
        message: `Tool "${toolName}" is not allowed by this execution policy.`,
      };
    }

    let requiresExternalWriteApproval = false;
    if (isEditTool(toolName) && this.deps.workspaceRoot) {
      const requestedPath = getActionPattern(toolName, input);
      if (requestedPath) {
        const decision = evaluatePathAccess({
          operation: 'write',
          requestedPath,
          workspaceRoot: this.deps.workspaceRoot,
          externalPathMode: 'needsApproval',
        });
        if (decision.outcome === 'deny') {
          return {
            behavior: 'deny',
            message: 'Direct edits outside the current vault are blocked.',
            interrupt: false,
          };
        }
        requiresExternalWriteApproval = decision.outcome === 'needsApproval';
      }
    }

    // The SDK still calls canUseTool when it is registered, even while the
    // session runs in bypassPermissions mode. Do not turn YOLO back into an
    // approval flow for ordinary tools. External writes remain explicitly
    // guarded by Claudian's local-file boundary.
    if (
      this.deps.getPermissionMode() === 'yolo'
      && (!background || background.bypass)
      && !requiresExternalWriteApproval
      && toolName !== TOOL_ASK_USER_QUESTION
      && toolName !== TOOL_EXIT_PLAN_MODE
    ) {
      return {
        behavior: 'allow',
        updatedInput: input,
      };
    }

    const turnId = background?.id ?? this.deps.getTurnId();
    if (!turnId) {
      return {
        behavior: 'deny',
        message: 'No current Claude turn owns this interaction.',
        interrupt: true,
      };
    }

    const interactionId = this.getInteractionId(options.toolUseID);
    if (this.pendingInteractionIds.has(interactionId)) {
      return {
        behavior: 'deny',
        message: `Interaction "${interactionId}" is already pending.`,
      };
    }
    this.pendingInteractionIds.add(interactionId);

    let dismissReason: ProviderInteractionDismissReason = 'native-rejected';
    try {
      const identity = {
        interactionId,
        sessionInstanceId: this.deps.sessionInstanceId,
        turnId,
        nativeContext: {
          toolUseId: options.toolUseID,
          requestId: options.requestId,
          agentId: options.agentID,
        },
      };

      if (toolName === TOOL_ASK_USER_QUESTION) {
        const questionInput = addCustomAnswerSupport(input);
        const response = await this.deps.interactionPort.askUserQuestion({
          ...identity,
          kind: 'question',
          input: questionInput,
        }, options.signal);
        assertResponseIdentity(interactionId, response.interactionId);
        dismissReason = 'resolved';
        if (response.answers === null) {
          return {
            behavior: 'deny',
            message: 'User declined to answer.',
            interrupt: true,
          };
        }
        return {
          behavior: 'allow',
          updatedInput: {
            ...questionInput,
            answers: response.answers,
          },
        };
      }

      if (toolName === TOOL_EXIT_PLAN_MODE) {
        const response = await this.deps.interactionPort.requestPlanDecision({
          ...identity,
          kind: 'plan-decision',
          input,
        }, options.signal);
        assertResponseIdentity(interactionId, response.interactionId);
        dismissReason = 'resolved';
        const decision = response.decision;
        if (decision === null) {
          return {
            behavior: 'deny',
            message: 'User cancelled.',
            interrupt: true,
          };
        }
        if (decision.type === 'feedback') {
          return {
            behavior: 'deny',
            message: decision.text,
            interrupt: false,
          };
        }
        if (decision.type === 'abandon') {
          return {
            behavior: 'deny',
            message: 'User abandoned the plan.',
            interrupt: true,
          };
        }

        const sdkMode = this.deps.resolveSdkPermissionMode(
          this.deps.getPermissionMode(),
        );
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: [{
            type: 'setMode',
            mode: sdkMode,
            destination: 'session',
          }],
        };
      }

      let signal = options.signal;
      if (background && agentId) {
        const controller = new AbortController();
        this.agentApprovals.set(interactionId, { agentId, owner: background.id, controller });
        signal = AbortSignal.any([options.signal, controller.signal]);
      }
      const persistentPermissionUpdates = background || options.suppressAlwaysAllowRule
        ? []
        : buildPersistentPermissionUpdates(toolName, input, options.suggestions);
      const canPersistApproval = persistentPermissionUpdates.length > 0;
      const response = await this.deps.interactionPort.requestApproval({
        ...identity,
        kind: 'approval',
        ...(background && { backgroundTaskId: background.id }),
        toolName,
        input,
        description: getActionDescription(toolName, input),
        decisionReason: options.decisionReason,
        blockedPath: options.blockedPath,
        decisionOptions: canPersistApproval
          ? PERSISTABLE_APPROVAL_OPTIONS
          : ONE_TIME_APPROVAL_OPTIONS,
        additionalPermissions: background ? undefined : options.suggestions,
      }, signal);
      if (background && (signal.aborted || !agentId || !this.deps.isToolAllowed(toolName)
        || this.deps.getBackgroundApproval?.(agentId)?.id !== background.id)) {
        return { behavior: 'deny', message: 'Background task ended.', interrupt: false };
      }
      assertResponseIdentity(interactionId, response.interactionId);
      dismissReason = 'resolved';
      const decision = response.decision;
      if (decision === 'cancel') {
        return {
          behavior: 'deny',
          message: 'User interrupted.',
          interrupt: !background,
        };
      }
      if (decision === 'allow') {
        return {
          behavior: 'allow',
          updatedInput: input,
        };
      }
      if (decision === 'allow-always') {
        if (!canPersistApproval) {
          return {
            behavior: 'allow',
            updatedInput: input,
          };
        }
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: persistentPermissionUpdates,
        };
      }
      if (!background) this.deps.onToolBlocked(options.toolUseID);
      return {
        behavior: 'deny',
        message: 'User denied this action.',
        interrupt: false,
      };
    } catch (error) {
      if (background) return { behavior: 'deny', message: 'Background approval unavailable.', interrupt: false };
      if (error instanceof StaleClaudeInteractionResponseError) {
        return {
          behavior: 'deny',
          message: error.message,
          interrupt: true,
        };
      }
      return {
        behavior: 'deny',
        message: error instanceof Error
          ? `Interaction failed: ${error.message}`
          : 'Interaction failed.',
        interrupt: options.signal.aborted,
      };
    } finally {
      this.agentApprovals.delete(interactionId);
      this.pendingInteractionIds.delete(interactionId);
      this.deps.interactionPort.dismissInteraction(
        interactionId,
        options.signal.aborted ? 'cancelled' : dismissReason,
      );
    }
  };

  dismissExpiredAgents(): void {
    for (const { agentId, owner, controller } of this.agentApprovals.values()) {
      if (this.deps.getBackgroundApproval?.(agentId)?.id !== owner) controller.abort();
    }
  }

  dismissForeground(): void {
    for (const id of this.pendingInteractionIds) {
      if (!this.agentApprovals.has(id)) this.deps.interactionPort.dismissInteraction(id, 'cancelled');
    }
  }

  dismissAll(reason: ProviderInteractionDismissReason): void {
    for (const { controller } of this.agentApprovals.values()) controller.abort();
    for (const interactionId of this.pendingInteractionIds) {
      this.deps.interactionPort.dismissInteraction(interactionId, reason);
    }
    this.pendingInteractionIds.clear();
  }

  private getInteractionId(nativeToolUseId: string): string {
    return `claude:${this.deps.sessionInstanceId}:${nativeToolUseId}`;
  }
}

export function createClaudeExecutionCanUseTool(
  deps: ClaudeExecutionInteractionDeps,
): CanUseTool {
  return new ClaudeInteractionHandler(deps).canUseTool;
}

class StaleClaudeInteractionResponseError extends Error {}

function assertResponseIdentity(expected: string, actual: string): void {
  if (actual !== expected) {
    throw new StaleClaudeInteractionResponseError(
      `Stale interaction response: expected "${expected}", received "${actual}".`,
    );
  }
}

function addCustomAnswerSupport(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const copy = {
    ...input,
  };
  if (!Array.isArray(input.questions)) {
    return copy;
  }
  const questions: unknown[] = input.questions;
  copy.questions = questions.map((question) => (
    isRecord(question) && !('isOther' in question)
      ? { ...question, isOther: true }
      : question
  ));
  return copy;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
