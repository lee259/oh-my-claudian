import type { OpencodeKernelConnectOptions } from '../execution/OpencodeSessionContract';
import { isRecord } from '../http/OpencodeHttpClient';
import { AUX_AGENT_IDS, WEB_GET_ACTION } from './OpencodeExecutionAgents';

export function supportsInlineWebGet(
  version: string | undefined,
  options: OpencodeKernelConnectOptions,
  enabled: boolean,
): boolean {
  return enabled && version === '2.7.0' && options.profile === 'readonly'
    && options.systemInstructions.kind === 'explicit' && options.systemInstructions.purpose === 'inline-edit'
    && Boolean(options.obsidianWorkspaceToolBridgeConnection);
}

// MCP actions do not inherit webfetch rules. Refuse scoped or ambiguous native
// restrictions instead of attempting to reproduce OpenCode's policy evaluator.
function checkRules(rules: unknown, agent = false): 'managed' | 'neutral' | 'deny' {
  if (rules === undefined) return 'neutral';
  if (!Array.isArray(rules)) return 'deny';
  let blanketDeny = false;
  const grants = new Set<string>();
  for (const rule of rules) {
    if (!isRecord(rule) || typeof rule.action !== 'string' || typeof rule.resource !== 'string'
      || !['allow', 'ask', 'deny'].includes(String(rule.effect))) return 'deny';
    const { action, resource, effect } = rule;
    if (action === 'webfetch' || action === WEB_GET_ACTION) {
      if (effect !== 'allow' || resource !== '*') return 'deny';
      grants.add(action);
    } else if (/[*?]/.test(action)) {
      // The managed agent starts with a blanket deny, then explicitly grants both reads.
      if (agent && action === '*' && resource === '*' && effect === 'deny' && rule === rules[0]) {
        blanketDeny = true;
        continue;
      }
      if (effect !== 'allow' || resource !== '*') return 'deny';
    }
  }
  if (blanketDeny && grants.size !== 2) return 'deny';
  return agent && grants.size === 2 ? 'managed' : 'neutral';
}

export function allowsInlineWebGet(catalog: unknown): boolean {
  if (!Array.isArray(catalog)) return false;
  let managed = false;
  for (const entry of catalog) {
    if (!isRecord(entry)) return false;
    if (entry.type === 'directory') continue;
    if (entry.type !== 'document' || !isRecord(entry.info)) return false;
    const { permissions, policies, agents } = entry.info;
    if (checkRules(permissions) === 'deny' || checkRules(policies) === 'deny') return false;
    if (agents === undefined) continue;
    if (!isRecord(agents)) return false;
    const readonly = agents[AUX_AGENT_IDS.readonly];
    if (readonly === undefined) continue;
    if (!isRecord(readonly) || checkRules(readonly.policies) === 'deny') return false;
    const result = checkRules(readonly.permissions, true);
    if (result === 'deny') return false;
    if (result === 'managed') managed = true;
  }
  return managed;
}
