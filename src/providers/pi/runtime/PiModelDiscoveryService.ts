import type { ProviderLaunchHost } from '@/core/providers/ProviderRuntimeHost';

import { parseEnvironmentVariables } from '../../../utils/env';
import {
  normalizePiDiscoveredModels,
  type PiDiscoveredModel,
} from '../models';
import type { PiProviderSettings } from '../settings';
import { buildPiLaunchSpec } from './PiLaunchSpec';
import { PiRpcTransport } from './PiRpcTransport';
import { PiSubprocess } from './PiSubprocess';

export type PiModelDiscoveryResult =
  | {
    kind: 'completed';
    diagnostics?: string;
    models: PiDiscoveredModel[];
  }
  | {
    kind: 'skipped';
    reason: 'provider-disabled';
  };

export interface PiDiscoveryHost extends Pick<ProviderLaunchHost, 'workingDirectory' | 'environmentText' | 'resolveCliPath'> {
  readonly current: PiProviderSettings;
}

export class PiModelDiscoveryService {
  constructor(private readonly host: PiDiscoveryHost) {}

  async discoverModels(signal?: AbortSignal): Promise<PiModelDiscoveryResult> {
    const settings = this.host.current;
    if (!settings.enabled) {
      return { kind: 'skipped', reason: 'provider-disabled' };
    }

    const cwd = this.host.workingDirectory;
    const command = await this.host.resolveCliPath() ?? 'pi';
    const envText = this.host.environmentText;
    const env = {
      ...process.env,
      ...parseEnvironmentVariables(envText),
    };
    const launchSpec = buildPiLaunchSpec({
      command,
      cwd,
      env,
      envText,
      noSession: true,
      settings,
    });
    const subprocess = new PiSubprocess(launchSpec);
    let transport: PiRpcTransport | null = null;
    let removeEventListener: (() => void) | null = null;
    const abort = () => {
      transport?.dispose();
      void subprocess.shutdown().catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });

    try {
      signal?.throwIfAborted();
      subprocess.start();
      transport = new PiRpcTransport({
        input: subprocess.stdout,
        onClose: (listener) => subprocess.onClose(listener),
        output: subprocess.stdin,
      });
      transport.start();
      removeEventListener = transport.onEvent((event) => {
        if (event.type !== 'extension_ui_request') {
          return;
        }

        const id = typeof event.id === 'string' && event.id.trim() ? event.id.trim() : '';
        if (id) {
          transport?.send({
            cancelled: true,
            id,
            type: 'extension_ui_response',
          });
        }
      });
      const response = await transport.request('get_available_models', {}, 20_000);
      signal?.throwIfAborted();
      const models = normalizePiDiscoveredModels(extractModels(response), 'rpc').map((model) => {
        // This complete native response is authoritative, including non-reasoning models.
        delete model.reasoningMetadataResolved;
        return model;
      });
      return { kind: 'completed', models };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Pi model discovery failed';
      const stderr = subprocess.getStderrSnapshot();
      return {
        diagnostics: stderr ? `${message}\n\n${stderr}` : message,
        kind: 'completed',
        models: [],
      };
    } finally {
      signal?.removeEventListener('abort', abort);
      removeEventListener?.();
      transport?.dispose();
      await subprocess.shutdown().catch(() => {});
    }
  }
}

function extractModels(response: unknown): unknown {
  if (Array.isArray(response)) {
    return response;
  }
  if (response && typeof response === 'object' && !Array.isArray(response)) {
    const record = response as Record<string, unknown>;
    return record.models ?? record.availableModels ?? record.available_models ?? [];
  }
  return [];
}
