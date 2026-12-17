import { OwnedProbeRegistry } from '@/core/providers/metadata/OwnedProbeRegistry';
import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { t } from '@/i18n/i18n';

import { supportsAntigravityCheckpoints } from '../capabilities';
import { ANTIGRAVITY_ACP_ARGS, AntigravityNativeConnection } from '../execution/AntigravityNativeConnection';
import { resolveAntigravityLaunchSpec } from '../runtime/AntigravityExecutionContext';

const ABORT_MESSAGE = 'Antigravity fork aborted';
const DISPOSED_MESSAGE = 'Antigravity fork is unavailable.';
const FORK_TIMEOUT_MS = 30_000;

/**
 * Fork in a fresh process so agy reads the last persisted transcript.
 */
export class AntigravitySessionForker {
  private readonly forks = new OwnedProbeRegistry<AntigravityNativeConnection>({
    abortMessage: ABORT_MESSAGE,
    dispose: native => native.shutdown(),
    unavailableError: () => new Error(DISPOSED_MESSAGE),
  });
  private readonly transitionFence = new ProviderTransitionFence({ abortMessage: ABORT_MESSAGE });

  constructor(private readonly host: ProviderRuntimeHost) {}

  async fork(sourceSessionId: string, step?: string): Promise<string> {
    const signal = AbortSignal.timeout(FORK_TIMEOUT_MS);
    if (this.transitionFence.isUnavailable() && !await this.transitionFence.waitUntilAvailable(signal)) {
      throw new Error(DISPOSED_MESSAGE);
    }
    return this.forks.run({
      create: async ownedSignal => {
        const launch = await resolveAntigravityLaunchSpec(this.host, ANTIGRAVITY_ACP_ARGS);
        ownedSignal.throwIfAborted();
        return new AntigravityNativeConnection({
          launch,
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
          version: this.host.clientVersion ?? '0.0.0',
        });
      },
      query: async native => {
        const initialized = await native.initialize();
        if (!initialized.agentCapabilities?.sessionCapabilities?.fork) {
          throw new Error(t('chat.fork.errorCLIOutdated', { cli: 'agy' }));
        }
        // Older agy silently ignores the boundary and successfully copies the entire session.
        if (step && !supportsAntigravityCheckpoints(initialized.agentInfo?.version)) {
          throw new Error(t('chat.fork.errorCLIOutdated', { cli: 'agy 1.5.28+' }));
        }
        const child = await native.forkSession({
          cwd: native.launch.cwd, mcpServers: [], sessionId: sourceSessionId,
          ...(step ? { _meta: { jetbrains: { air: { fork: { messageId: step } } } } } : {}),
        });
        if (typeof child?.sessionId !== 'string' || !child.sessionId.trim() || child.sessionId.trim() === sourceSessionId) {
          throw new Error(t('chat.fork.errorInvalidFork'));
        }
        return child.sessionId.trim();
      },
    }, signal);
  }

  beginEnvironmentTransition(): void {
    this.transitionFence.beginTransition();
  }

  endEnvironmentTransition(): void {
    this.transitionFence.endTransition();
  }

  quiesceForEnvironmentChange(): Promise<void> {
    return this.forks.quiesce();
  }

  dispose(): Promise<void> {
    this.transitionFence.dispose();
    return this.forks.dispose();
  }
}
