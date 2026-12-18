import type { ProviderSessionConfig } from '@/core/execution';
import { buildHostCliEnvironment } from '@/core/providers/cli/HostCliLifecycleAdapter';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import { getProviderAdditionalArguments } from '@/core/providers/ProviderAdditionalArguments';
import { t } from '@/i18n/i18n';
import {
  AcpClientConnection,
  AcpInteractionController,
  AcpJsonRpcTransport,
  type AcpLoadSessionResponse,
  type AcpPromptRequest,
  type AcpPromptResponse,
  type AcpRequestPermissionRequest,
  type AcpRequestPermissionResponse,
  type AcpSessionModelState,
  type AcpSessionNotification,
  AcpSubprocess,
} from '@/providers/acp';

import { buildHermesLaunchSpec } from '../runtime/HermesLaunchSpec';

export interface HermesAcpSessionKernelOptions {
  config: ProviderSessionConfig;
  environmentOverrides?: NodeJS.ProcessEnv;
  getActiveTurnId: () => string | null;
  onApprovedEditPreview?: (request: AcpRequestPermissionRequest) => void;
  onClosed: (error: Error) => void;
  onNotification: (notification: AcpSessionNotification) => void;
  plugin: ProviderWorkerHost;
  sessionInstanceId: string;
}
export interface HermesNativeSessionInfo { sessionId: string; models?: AcpSessionModelState | null }
export interface HermesAcpSessionKernel {
  connect(): Promise<void>;
  openSession(resumeSessionId?: string): Promise<HermesNativeSessionInfo>;
  setModel(request: { modelId: string; sessionId: string }): Promise<void>;
  setMode(request: { modeId: string; sessionId: string }): Promise<void>;
  prompt(request: AcpPromptRequest): Promise<Pick<AcpPromptResponse, 'usage' | 'userMessageId' | 'stopReason'>>;
  cancel(sessionId: string): void;
  dispose(): Promise<void>;
}
export class DefaultHermesAcpSessionKernel implements HermesAcpSessionKernel {
  private connection: AcpClientConnection | null = null;
  private subprocess: AcpSubprocess | null = null;
  private transport: AcpJsonRpcTransport | null = null;
  private interaction: AcpInteractionController | null = null;
  private disposed = false;
  constructor(private readonly options: HermesAcpSessionKernelOptions) {}
  async connect(): Promise<void> {
    if (this.disposed) throw new Error('Hermes ACP kernel is disposed');
    if (this.connection) return;
    const command = await this.options.plugin.getResolvedProviderCliPath('hermes');
    if (this.disposed) throw new Error('Hermes ACP kernel is disposed');
    if (!command) throw new Error('Hermes CLI was not found. Configure its path in settings.');
    const spec = buildHermesLaunchSpec({ command, cwd: this.options.config.vaultWorkingDirectory,
      env: { ...buildHostCliEnvironment(this.options.plugin, 'hermes', command), ...this.options.environmentOverrides },
      additionalArguments: getProviderAdditionalArguments(this.options.plugin.settings, 'hermes') });
    const subprocess = new AcpSubprocess(spec);
    this.subprocess = subprocess;
    subprocess.onClose(error => { if (!this.disposed) this.options.onClosed(error ?? new Error('Hermes ACP process closed')); });
    subprocess.start();
    const transport = new AcpJsonRpcTransport({ input: subprocess.stdout, output: subprocess.stdin,
      onClose: listener => subprocess.onClose(listener) });
    this.transport = transport;
    this.interaction = new AcpInteractionController({ getTurnId: this.options.getActiveTurnId,
      interactionPort: this.options.config.interactionPort, sessionInstanceId: this.options.sessionInstanceId });
    const connection = new AcpClientConnection({ clientInfo: { name: 'claudian', version: this.options.plugin.manifest?.version ?? '0.0.0' },
      delegate: { onSessionNotification: notification => this.options.onNotification(notification),
        requestPermission: request => this.requestPermission(request) },
      // Hermes session/resume creates a new session when it cannot restore the original.
      methodOverrides: { loadSession: 'session/load' }, transport });
    this.connection = connection;
    transport.start();
    const result = await connection.initialize();
    if (result.agentInfo?.name !== 'hermes-agent') throw new Error('Configured executable is not Hermes Agent.');
    if (this.disposed) throw new Error('Hermes ACP kernel is disposed');
  }
  private async requestPermission(request: AcpRequestPermissionRequest): Promise<AcpRequestPermissionResponse> {
    if (!this.interaction) return { outcome: { outcome: 'cancelled' } };
    const turnId = this.options.getActiveTurnId();
    const response = await this.interaction.requestPermission(request);
    const { outcome } = response;
    const { onApprovedEditPreview } = this.options;
    if (!onApprovedEditPreview || this.disposed || this.options.getActiveTurnId() !== turnId
      || request.toolCall.kind !== 'edit' || outcome.outcome !== 'selected') return response;

    const option = request.options.find(candidate => candidate.optionId === outcome.optionId);
    if (option?.kind === 'allow_once' || option?.kind === 'allow_always') {
      try {
        onApprovedEditPreview(request);
      } catch {
        // Observing an approved preview must not alter the permission response.
      }
    }
    return response;
  }
  async openSession(resumeSessionId?: string): Promise<HermesNativeSessionInfo> {
    if (!this.connection) throw new Error('Hermes ACP kernel is not connected');
    const request = { cwd: this.options.config.vaultWorkingDirectory, mcpServers: [] };
    if (resumeSessionId) {
      const result = await this.connection.loadSession({ ...request, sessionId: resumeSessionId });
      const reportedId = getHermesAcpSessionId(result);
      // Hermes can serialize a missing session as an empty response object.
      if (!result || typeof result !== 'object' || Array.isArray(result)
        || Object.keys(result).length === 0
        || (result.sessionId != null && result.sessionId !== resumeSessionId)
        || (reportedId != null && reportedId !== resumeSessionId)) {
        throw new Error(t('settings.hermes.restoreSessionFailed'));
      }
      return { sessionId: resumeSessionId, models: result.models };
    }
    return this.connection.newSession(request);
  }
  async setModel(request: { modelId: string; sessionId: string }): Promise<void> {
    if (!this.connection) throw new Error('Hermes ACP kernel is not connected');
    await this.connection.setModel(request);
  }
  async listSessions(request: { cwd: string; cursor?: string }) {
    if (!this.connection) throw new Error('Hermes ACP kernel is not connected');
    return this.connection.listSessions(request);
  }
  async setMode(request: { modeId: string; sessionId: string }): Promise<void> {
    if (!this.connection) throw new Error('Hermes ACP kernel is not connected');
    await this.connection.setMode(request);
  }
  prompt(request: AcpPromptRequest): Promise<Pick<AcpPromptResponse, 'usage' | 'userMessageId' | 'stopReason'>> {
    if (!this.connection) throw new Error('Hermes ACP kernel is not connected');
    return this.connection.prompt(request);
  }
  cancel(sessionId: string): void { this.connection?.cancel({ sessionId }); }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.interaction?.dispose(); this.connection?.dispose(); this.transport?.dispose();
    await this.subprocess?.shutdown();
    this.connection = null; this.transport = null; this.subprocess = null;
  }
}

function getHermesAcpSessionId(result: AcpLoadSessionResponse | null): unknown {
  const hermes = result?._meta?.hermes;
  if (typeof hermes !== 'object' || !hermes || !('sessionProvenance' in hermes)) return undefined;
  const provenance = hermes.sessionProvenance;
  if (typeof provenance !== 'object' || !provenance || !('acpSessionId' in provenance)) return undefined;
  return provenance.acpSessionId;
}
