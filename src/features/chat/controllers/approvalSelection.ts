import { isBashTool, isEditTool, TOOL_APPLY_PATCH, TOOL_WRITE_STDIN } from '../../../core/tools/toolNames';
import type { ApprovalDecision } from '../../../core/types';

export type ApprovalRiskLevel = 'low' | 'medium' | 'high';
export type ApprovalOptionTone = 'primary' | 'danger' | 'neutral';

export interface ApprovalRiskContext {
  suspicious?: boolean;
  blockedPath?: string;
  hasAdditionalPermissions?: boolean;
}

/** Classifies an approval request into a visual risk tier for clearer review hierarchy. */
export function classifyApprovalRisk(
  toolName: string,
  _command: string,
  context: ApprovalRiskContext = {},
): ApprovalRiskLevel {
  if (context.suspicious || context.blockedPath || isBashTool(toolName) || toolName === TOOL_WRITE_STDIN) {
    return 'high';
  }
  if (isEditTool(toolName) || toolName === TOOL_APPLY_PATCH || context.hasAdditionalPermissions) {
    return 'medium';
  }
  return 'low';
}

/** Maps an approval option to a semantic button tone for visual hierarchy. */
export function classifyApprovalOptionTone(
  decision: ApprovalDecision | undefined,
  value: string,
): ApprovalOptionTone {
  if (decision === 'allow') return 'primary';
  if (decision === 'deny' || decision === 'cancel') return 'danger';
  if (decision === 'allow-always') return 'neutral';
  const normalized = value.toLowerCase();
  if (normalized.includes('deny') || normalized.includes('reject') || normalized.includes('cancel')) {
    return 'danger';
  }
  if (normalized.includes('allow') && !normalized.includes('always') && !normalized.includes('session')) {
    return 'primary';
  }
  return 'neutral';
}

/** The approval answer for one selected option; exact providers receive the option's native value. */
export function resolveApprovalSelection(
  selectedValue: string,
  optionDecisions: ReadonlyMap<string, ApprovalDecision>,
  exactOptionSelection: boolean,
): ApprovalDecision {
  return exactOptionSelection
    ? { type: 'select-option', value: selectedValue }
    : optionDecisions.get(selectedValue) ?? { type: 'select-option', value: selectedValue };
}
