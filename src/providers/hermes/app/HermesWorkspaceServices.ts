import { buildHostCliEnvironment } from '@/core/providers/cli/HostCliLifecycleAdapter';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderWorkspaceRegistration, ProviderWorkspaceServices } from '@/core/providers/types';

import { HermesSkillCatalog } from '../commands/HermesSkillCatalog';
import { listHermesWorkspaceSkills } from '../commands/HermesWorkspaceSkillListing';
import { DefaultHermesAcpSessionKernel } from '../execution/HermesAcpSessionKernel';
import { listHermesNativeSessions, loadHermesSessionModels } from '../history/HermesNativeSessionCatalog';
import { HermesModelDiscoveryService } from '../metadata/HermesModelDiscoveryService';
import { HermesCliResolver } from '../runtime/HermesCliResolver';
import { getHermesProviderSettings, updateHermesProviderSettings } from '../settings';
import { hermesSettingsTabRenderer } from '../ui/HermesSettingsTab';

export interface HermesWorkspaceServices extends ProviderWorkspaceServices { cliResolver: HermesCliResolver }
export const hermesWorkspaceRegistration: ProviderWorkspaceRegistration<HermesWorkspaceServices> = {
  providesNativeSessionList: true,
  initialize: async ({ plugin }) => {
    const resolver = new HermesCliResolver();
    const discovery = new HermesModelDiscoveryService(plugin);
    const skills = new HermesSkillCatalog(plugin, signal => discovery.discoverCommands(signal), () => listHermesWorkspaceSkills(plugin.storage.getAdapter()));
    const active = new Map<AbortController, Promise<void>>();
    let transitioning = false;
    let disposed = false;
    const quiesce = async () => {
      for (const controller of active.keys()) controller.abort();
      await Promise.allSettled(active.values());
    };
    const unregister = plugin.executionLifecycleRegistry.registerTransitionHook('hermes', {
      beforeTransition: async () => { transitioning = true; skills.suspend(); await Promise.all([quiesce(), skills.quiesce()]); },
      afterTransition: async () => { try { await quiesce(); } finally { transitioning = false; skills.resume(); } },
    });
    return {
      cliResolver: resolver,
      commandCatalog: skills,
      settingsTabRenderer: hermesSettingsTabRenderer,
      async listNativeSessions(signal) {
        if (disposed || transitioning) throw new Error('Hermes runtime is changing.');
        const controller = new AbortController();
        const abort = () => controller.abort();
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) controller.abort();
        let finish!: () => void;
        active.set(controller, new Promise<void>(resolve => { finish = resolve; }));
        const adapter = plugin.app.vault.adapter as { basePath?: unknown };
        const cwd = typeof adapter.basePath === 'string' && adapter.basePath ? adapter.basePath : process.cwd();
        const kernel = new DefaultHermesAcpSessionKernel({ plugin, sessionInstanceId: 'hermes-session-list',
          getActiveTurnId: () => null, onClosed: () => undefined, onNotification: () => undefined,
          config: { lifecycle: 'ephemeral', nativePersistence: 'disabled-if-supported', vaultWorkingDirectory: cwd,
            interactionPort: { askUserQuestion: async ({ interactionId }) => ({ answers: null, interactionId }),
              dismissInteraction: () => undefined, requestApproval: async ({ interactionId }) => ({ decision: 'deny', interactionId }),
              requestPlanDecision: async ({ interactionId }) => ({ decision: null, interactionId }) } } });
        let disposal: Promise<void> | undefined;
        const dispose = () => { disposal ??= kernel.dispose(); };
        controller.signal.addEventListener('abort', dispose, { once: true });
        try {
          const sessions = await listHermesNativeSessions(kernel, cwd, controller.signal);
          let models = new Map<string, string>();
          try { models = await loadHermesSessionModels(sessions.map(session => session.sessionId), {
            environment: buildHostCliEnvironment(plugin, 'hermes'), hostPlatform: process.platform, vaultPath: cwd,
          }, controller.signal); } catch { controller.signal.throwIfAborted(); }
          return sessions.map(session => ({ ...session, ...(models.has(session.sessionId) ? { selectedModel: models.get(session.sessionId) } : {}) }));
        }
        finally {
          controller.signal.removeEventListener('abort', dispose); signal?.removeEventListener('abort', abort);
          try { await disposal; } finally { active.delete(controller); finish(); }
        }
      },
      async refreshModelCatalog(context) {
        if (disposed || (transitioning && !context?.providerTransitionOwner)) {
          return { changed: false, diagnostics: 'Hermes runtime is changing.' };
        }
        for (const existing of active.keys()) existing.abort();
        const controller = new AbortController();
        const abort = () => controller.abort();
        context?.signal?.addEventListener('abort', abort, { once: true });
        if (context?.signal?.aborted) controller.abort();
        let finish!: () => void;
        const settled = new Promise<void>(resolve => { finish = resolve; });
        active.set(controller, settled);
        try {
          const discovered = await discovery.discover(controller.signal);
          controller.signal.throwIfAborted();
          await plugin.mutateSettings(settings => {
            controller.signal.throwIfAborted();
            const current = getHermesProviderSettings(settings);
            const known = new Set(discovered.map(model => model.rawId));
            const selected = current.discoveredModels.filter(model => current.visibleModels.includes(model.rawId) && !known.has(model.rawId));
            updateHermesProviderSettings(settings, { discoveredModels: [...discovered, ...selected.map(model => ({ ...model, available: false }))], catalogTimestamp: Date.now() });
          });
          return { changed: true };
        } catch (error) { return { changed: false, diagnostics: error instanceof Error ? error.message : String(error) }; }
        finally {
          context?.signal?.removeEventListener('abort', abort);
          active.delete(controller);
          finish();
        }
      },
      async dispose() { disposed = true; skills.suspend(); unregister(); await Promise.all([quiesce(), skills.quiesce()]); },
    };
  },
};
export function maybeGetHermesWorkspaceServices(): HermesWorkspaceServices | null {
  return ProviderWorkspaceRegistry.getServices('hermes') as HermesWorkspaceServices | null;
}
