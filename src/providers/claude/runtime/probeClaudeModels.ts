import type { Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { throwIfAborted, toAbortError } from '../../../utils/abort';
import { getEnhancedPath, parseEnvironmentVariables } from '../../../utils/env';
import { loadClaudeAgentQuery } from '../loadClaudeAgentSdk';
import type { ClaudeDiscoveredModel } from '../modelCatalog';
import { decodeClaudeModels } from '../modelCatalog';
import { resolveClaudeSettingSources } from '../settings';
import type { ClaudeCatalogHost } from './ClaudeModelCatalog';
import { createCustomSpawnFunction } from './customSpawn';

/** Start an independent SDK query to read supported models without sending a prompt. */
export async function probeClaudeModels(
  host: Pick<ClaudeCatalogHost, 'vaultPath' | 'resolveCliPath' | 'environmentText' | 'loadUserSettings'>,
  signal?: AbortSignal,
): Promise<ClaudeDiscoveredModel[]> {
  return probeClaudeControl(host, async conversation => {
    const models = await conversation.supportedModels();
    return decodeClaudeModels(models.map(model => ({
      value: model.value,
      resolvedModel: model.resolvedModel,
      label: model.displayName,
      description: model.description,
    })));
  }, signal);
}

export async function probeClaudeControl<T>(
  host: Pick<ClaudeCatalogHost, 'vaultPath' | 'resolveCliPath' | 'environmentText' | 'loadUserSettings'>,
  read: (conversation: Query) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal, 'Claude Code model discovery cancelled');
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  signal?.addEventListener('abort', cancel, { once: true });
  const timeout = window.setTimeout(
    () => controller.abort(new Error('Claude Code model discovery timed out')),
    30_000,
  );
  let conversation: Query | undefined;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(toAbortError(controller.signal, 'Claude Code model discovery cancelled'));
    controller.signal.addEventListener('abort', onAbort, { once: true });
  });

  const discover = async (): Promise<T> => {
    const cwd = host.vaultPath;
    if (!cwd) throw new Error('Claude Code model discovery requires a local vault');
    const cliPath = await host.resolveCliPath();
    throwIfAborted(controller.signal, 'Claude Code model discovery cancelled');
    if (!cliPath) throw new Error('Claude Code installation not found');
    const query = await loadClaudeAgentQuery();
    throwIfAborted(controller.signal, 'Claude Code model discovery cancelled');
    const customEnv = parseEnvironmentVariables(host.environmentText);
    const enhancedPath = getEnhancedPath(customEnv.PATH, cliPath);

    // The SDK query is intentionally held open until cancellation without yielding a user message.
    // eslint-disable-next-line require-yield -- The probe keeps the SDK query open without sending a prompt.
    async function* prompt(): AsyncGenerator<SDKUserMessage> {
      await new Promise<void>(resolve => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        controller.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    conversation = query({
      prompt: prompt(),
      options: {
        cwd,
        pathToClaudeCodeExecutable: cliPath,
        env: { MCP_TIMEOUT: '5000', ...process.env, ...customEnv, PATH: enhancedPath },
        settingSources: resolveClaudeSettingSources(host.loadUserSettings),
        abortController: controller,
        spawnClaudeCodeProcess: createCustomSpawnFunction(enhancedPath),
        persistSession: false,
      },
    });
    return read(conversation);
  };

  try {
    return await Promise.race([discover(), aborted]);
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
    controller.abort();
    conversation?.close();
  }
}
