import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import type { ProviderSessionConfig } from '@/core/execution';
import { ManagedCommandRunner } from '@/core/process/ManagedCommandRunner';
import { buildHostCliEnvironment } from '@/core/providers/cli/HostCliLifecycleAdapter';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import { getProviderAdditionalArguments } from '@/core/providers/ProviderAdditionalArguments';
import { resolveAllowedFileOperationPath } from '@/core/storage/pathAccessPolicy';
import { t } from '@/i18n/i18n';
import {
  AcpClientConnection,
  AcpInteractionController,
  AcpJsonRpcTransport,
  type AcpPermissionPresentation,
  type AcpPromptRequest,
  type AcpPromptResponse,
  type AcpReadTextFileRequest,
  type AcpRequestPermissionRequest,
  type AcpRequestPermissionResponse,
  type AcpSessionConfigOption,
  type AcpSessionModelState,
  type AcpSessionNotification,
  AcpSubprocess,
  type AcpWriteTextFileRequest,
  JsonRpcErrorResponse,
} from '@/providers/acp';

import { CURSOR_CLI_IDENTITY_PATTERN } from '../runtime/CursorCliIdentity';
import { buildCursorLaunchSpec } from '../runtime/CursorLaunchSpec';
import { CursorExtensionInteractionRouter } from './CursorExtensionInteractionRouter';

export interface CursorAcpSessionKernelOptions {
  readonly parameterizedModels?: boolean;
  readonly config: ProviderSessionConfig;
  readonly getActiveTurnId: () => string | null;
  readonly onClosed: (error: Error) => void;
  readonly onNotification: (notification: AcpSessionNotification) => void;
  readonly plugin: ProviderWorkerHost;
  readonly sessionInstanceId: string;
}

export interface CursorNativeSessionInfo {
  readonly configOptions?: AcpSessionConfigOption[] | null;
  readonly models?: AcpSessionModelState | null;
  readonly sessionId: string;
}

export interface CursorAcpSessionKernel {
  connect(): Promise<void>;
  listAvailableModels(): Promise<unknown>;
  openSession(resumeSessionId?: string): Promise<CursorNativeSessionInfo>;
  setModel(request: { modelId: string; sessionId: string }): Promise<void>;
  setMode(request: { modeId: string; sessionId: string }): Promise<void>;
  setConfigOption(request: {
    configId: string;
    sessionId: string;
    type: 'select';
    value: string;
  }): Promise<void>;
  prompt(request: AcpPromptRequest): Promise<Pick<AcpPromptResponse, 'usage' | 'userMessageId'>>;
  cancel(sessionId: string): void;
  dispose(): Promise<void>;
}

export class DefaultCursorAcpSessionKernel implements CursorAcpSessionKernel {
  private connection: AcpClientConnection | null = null;
  private process: AcpSubprocess | null = null;
  private transport: AcpJsonRpcTransport | null = null;
  private interaction: AcpInteractionController | null = null;
  private extensionInteraction: CursorExtensionInteractionRouter | null = null;
  private extensionUnsubscribers: Array<() => void> = [];
  private availableModelIds = new Set<string>();
  private disposed = false;
  private readonly abort = new AbortController();

  constructor(private readonly options: CursorAcpSessionKernelOptions) {}

  async connect(): Promise<void> {
    if (this.disposed) throw new Error('Cursor ACP kernel is disposed');
    if (this.connection) return;

    const command = await this.options.plugin.getResolvedProviderCliPath('cursor');
    if (!command) throw new Error('Cursor Agent CLI was not found. Check the Cursor CLI path in settings.');
    const spec = buildCursorLaunchSpec({
      command,
      cwd: this.options.config.vaultWorkingDirectory,
      env: buildHostCliEnvironment(this.options.plugin, 'cursor', command),
      additionalArguments: getProviderAdditionalArguments(this.options.plugin.settings, 'cursor'),
    });
    const identity = await new ManagedCommandRunner().run({
      ...spec,
      args: ['--help'],
      captureStderr: true,
      signal: this.abort.signal,
      stdoutLimitBytes: 64 * 1024,
      timeoutMs: 10_000,
    });
    if (this.disposed) throw new Error('Cursor ACP kernel is disposed');
    if (identity.exitCode !== 0 || identity.termination) {
      const reason = identity.error ?? identity.termination ?? `exit code ${identity.exitCode}`;
      throw new Error(`Could not verify Cursor Agent CLI (${reason}). Check the Cursor CLI path in settings.`);
    }
    if (!CURSOR_CLI_IDENTITY_PATTERN.test(identity.stdout + '\n' + (identity.stderr ?? ''))) {
      throw new Error('The configured executable does not match Cursor Agent. Check the Cursor CLI path in settings.');
    }
    const subprocess = new AcpSubprocess(spec);
    subprocess.onClose((error) => {
      if (!this.disposed) this.options.onClosed(error ?? new Error('Cursor ACP process closed'));
    });
    subprocess.start();
    this.process = subprocess;
    const transport = new AcpJsonRpcTransport({
      input: subprocess.stdout,
      onClose: (listener) => subprocess.onClose(listener),
      output: subprocess.stdin,
    });
    this.transport = transport;
    this.extensionInteraction = new CursorExtensionInteractionRouter(
      this.options.config.interactionPort,
      this.options.sessionInstanceId,
      this.options.getActiveTurnId,
    );
    for (const method of ['cursor/ask_question', 'cursor/create_plan']) {
      this.extensionUnsubscribers.push(transport.onRequest(
        method,
        params => this.extensionInteraction?.handle(method, params),
      ));
    }
    this.interaction = new AcpInteractionController({
      getTurnId: this.options.getActiveTurnId,
      interactionPort: this.options.config.interactionPort,
      presentPermission: presentCursorPermission,
      sessionInstanceId: this.options.sessionInstanceId,
    });
    const connection = new AcpClientConnection({
      ...(this.options.parameterizedModels ? {
        clientCapabilities: { _meta: { parameterizedModelPicker: true } },
      } : {}),
      clientInfo: {
        name: 'claudian',
        version: this.options.plugin.manifest?.version ?? '0.0.0',
      },
      delegate: {
        fileSystem: {
          readTextFile: request => this.readTextFile(request),
          writeTextFile: request => this.writeTextFile(request),
        },
        onSessionNotification: notification => this.options.onNotification(notification),
        requestPermission: request => this.requestPermission(request),
      },
      transport,
    });
    this.connection = connection;
    transport.start();
    await connection.initialize();
  }

  async openSession(resumeSessionId?: string): Promise<CursorNativeSessionInfo> {
    const connection = this.connection;
    if (!connection) throw new Error('Cursor ACP kernel is not connected');
    const request = {
      cwd: this.options.config.vaultWorkingDirectory,
      mcpServers: [],
    };
    const open = () => resumeSessionId
      ? connection.loadSession({ ...request, sessionId: resumeSessionId })
      : connection.newSession(request);
    const response = await open().catch(async (error: unknown) => {
      // ACP -32000 rejects the open before creating a session. Cursor owns the credentials.
      if (!(error instanceof JsonRpcErrorResponse) || error.code !== -32000
        || !connection.negotiatedAuthMethods?.some(method => method.id === 'cursor_login'
          && (!method.type || method.type === 'agent'))) throw error;
      this.abort.signal.throwIfAborted();
      await connection.authenticate({ methodId: 'cursor_login' });
      this.abort.signal.throwIfAborted();
      return open();
    });
    const sessionId = response.sessionId ?? resumeSessionId;
    if (!sessionId) throw new Error('Cursor ACP did not return a session ID');
    this.availableModelIds = new Set(response.models?.availableModels.map(model => model.modelId ?? model.id ?? ''));
    return { configOptions: response.configOptions, models: response.models, sessionId };
  }

  async setModel(request: { modelId: string; sessionId: string }): Promise<void> {
    if (!this.connection) throw new Error('Cursor ACP kernel is not connected');
    const model = this.options.parameterizedModels ? /^(.*?)\[([^[\]]*)\]$/u.exec(request.modelId) : null;
    // Older runtimes may ignore the extension and still advertise variant IDs.
    if (!model || !this.availableModelIds.has(model[1])) {
      await this.connection.setModel(request);
      return;
    }
    await this.connection.setModel({ ...request, modelId: model[1] });
    for (const parameter of model[2].split(',').filter(Boolean)) {
      const separator = parameter.indexOf('=');
      if (separator <= 0) continue;
      await this.connection.setConfigOption({
        configId: parameter.slice(0, separator),
        sessionId: request.sessionId,
        type: 'select',
        value: parameter.slice(separator + 1),
      });
    }
  }

  async listAvailableModels(): Promise<unknown> {
    if (!this.transport) throw new Error('Cursor ACP kernel is not connected');
    try {
      return await this.transport.request('cursor/list_available_models', {});
    } catch (error) {
      // Older Cursor versions only expose the standard model list.
      if (error instanceof JsonRpcErrorResponse && error.code === -32601) return null;
      throw error;
    }
  }

  async setMode(request: { modeId: string; sessionId: string }): Promise<void> {
    if (!this.connection) throw new Error('Cursor ACP kernel is not connected');
    await this.connection.setMode(request);
  }

  async setConfigOption(request: {
    configId: string;
    sessionId: string;
    type: 'select';
    value: string;
  }): Promise<void> {
    if (!this.connection) throw new Error('Cursor ACP kernel is not connected');
    await this.connection.setConfigOption(request);
  }

  prompt(request: AcpPromptRequest): Promise<Pick<AcpPromptResponse, 'usage' | 'userMessageId'>> {
    if (!this.connection) throw new Error('Cursor ACP kernel is not connected');
    return this.connection.prompt(request);
  }

  cancel(sessionId: string): void {
    this.connection?.cancel({ sessionId });
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    this.interaction?.dispose();
    this.extensionInteraction?.dispose();
    for (const unsubscribe of this.extensionUnsubscribers.splice(0)) unsubscribe();
    this.connection?.dispose();
    this.transport?.dispose();
    await this.process?.shutdown();
    this.connection = null;
    this.transport = null;
    this.process = null;
    this.extensionInteraction = null;
  }

  private async readTextFile(request: AcpReadTextFileRequest): Promise<{ content: string }> {
    const filePath = resolveWorkspacePath(this.options.config.vaultWorkingDirectory, request.path, 'read');
    const content = await fs.readFile(filePath, 'utf8');
    if (request.line === undefined && request.limit === undefined) return { content };
    const lines = content.split(/\r?\n/u);
    const start = Math.max(0, (request.line ?? 1) - 1);
    const end = request.limit == null ? lines.length : start + Math.max(0, request.limit);
    return { content: lines.slice(start, end).join('\n') };
  }

  private async writeTextFile(request: AcpWriteTextFileRequest): Promise<Record<string, never>> {
    const filePath = resolveWorkspacePath(this.options.config.vaultWorkingDirectory, request.path, 'write');
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, request.content, 'utf8');
    return {};
  }

  private requestPermission(request: AcpRequestPermissionRequest): Promise<AcpRequestPermissionResponse> {
    return this.interaction?.requestPermission(request)
      ?? Promise.resolve({ outcome: { outcome: 'cancelled' } });
  }
}

export function resolveWorkspacePath(
  workspaceRoot: string,
  requestedPath: string,
  operation: 'read' | 'write' = 'read',
): string {
  try {
    return resolveAllowedFileOperationPath({
      operation,
      requestedPath,
      workspaceRoot,
    });
  } catch {
    throw new Error('Cursor file access is limited to the current workspace');
  }
}

function presentCursorPermission(
  request: AcpRequestPermissionRequest,
  _input: Readonly<Record<string, unknown>>,
): AcpPermissionPresentation {
  return {
    description: t('settings.cursor.permissionRequest', {
      tool: request.toolCall.title || t('settings.cursor.tool'),
    }),
    toolName: request.toolCall.title || t('settings.cursor.tool'),
  };
}
