import {
  AcpClientConnection,
  AcpJsonRpcTransport,
  type AcpLoadSessionResponse,
  AcpSubprocess,
  normalizeAcpAvailableCommands,
} from '../../acp';
import {
  requestGrokCancelSubagent,
  requestGrokInterjection,
  requestGrokKillTask,
  requestGrokRewind,
  requestGrokSessionFork,
} from '../runtime/GrokExtensionRequests';
import {
  GROK_SESSION_UPDATE_NOTIFICATION_METHODS,
  GROK_TASK_NOTIFICATION_METHODS,
  GROK_WRAPPED_SESSION_NOTIFICATION_METHOD,
  parseGrokSessionNotification,
} from '../runtime/GrokSessionNotifications';
import type {
  GrokExecutionNativeConnection,
  GrokExecutionNativeCreateOptions,
} from './GrokExecutionBackend';
import { parseGrokModelUpdateState } from './GrokSessionModelMetadata';

const GROK_EXTENSION_REQUEST_METHODS = [
  'x.ai/ask_user_question',
  '_x.ai/ask_user_question',
  'x.ai/exit_plan_mode',
  '_x.ai/exit_plan_mode',
] as const;

const GROK_EXTENSION_NOTIFICATION_METHODS = [
  'x.ai/yolo_mode_changed',
  '_x.ai/yolo_mode_changed',
] as const;

const GROK_MODEL_UPDATE_NOTIFICATION_METHODS = [
  'x.ai/models/update',
  '_x.ai/models/update',
] as const;

export class GrokExecutionNativeConnectionImpl
implements GrokExecutionNativeConnection {
  private readonly connection: AcpClientConnection;
  private readonly listeners = new Set<Parameters<GrokExecutionNativeConnection['onNotification']>[0]>();
  private readonly interjectionListeners = new Set<
    Parameters<NonNullable<GrokExecutionNativeConnection['onInterjection']>>[0]
  >();
  private readonly modeListeners = new Set<(mode: 'normal' | 'yolo') => void>();
  private readonly modelListeners = new Set<
    Parameters<NonNullable<GrokExecutionNativeConnection['onModelsChanged']>>[0]
  >();
  private readonly process: AcpSubprocess;
  private readonly transport: AcpJsonRpcTransport;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: GrokExecutionNativeCreateOptions) {
    this.process = new AcpSubprocess({
      args: buildGrokLaunchArguments(options.additionalArguments),
      command: options.command,
      cwd: options.cwd,
      env: options.env,
    });
    this.process.start();
    this.transport = new AcpJsonRpcTransport({
      input: this.process.stdout,
      onClose: listener => this.process.onClose(listener),
      output: this.process.stdin,
    });
    this.connection = new AcpClientConnection({
      clientInfo: { name: 'claudian', version: options.version },
      delegate: {
        onSessionNotification: notification => this.notify(notification, 'standard'),
        requestPermission: request => options.requestPermission(request),
      },
      methodOverrides: { cancel: 'session/cancel' },
      transport: this.transport,
    });
    for (const method of [
      ...GROK_SESSION_UPDATE_NOTIFICATION_METHODS,
      ...GROK_TASK_NOTIFICATION_METHODS,
      GROK_WRAPPED_SESSION_NOTIFICATION_METHOD,
    ]) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        const notification = parseGrokSessionNotification(method, params);
        if (notification) this.notify(notification, 'extension');
      }));
    }
    for (const method of ['x.ai/session/interjection', '_x.ai/session/interjection']) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        if (!isRecord(params) || typeof params.sessionId !== 'string') return;
        const notification = {
          sessionId: params.sessionId,
          ...(typeof params.interjectionId === 'string'
            ? { interjectionId: params.interjectionId }
            : {}),
        };
        for (const listener of this.interjectionListeners) listener(notification);
      }));
    }
    for (const method of GROK_EXTENSION_REQUEST_METHODS) {
      this.unsubscribers.push(this.transport.onRequest(
        method,
        params => options.requestExtension(method, params),
      ));
    }
    for (const method of GROK_EXTENSION_NOTIFICATION_METHODS) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        if (!isRecord(params) || typeof params.yolo_mode !== 'boolean') return;
        const mode = params.yolo_mode ? 'yolo' : 'normal';
        for (const listener of this.modeListeners) listener(mode);
      }));
    }
    for (const method of GROK_MODEL_UPDATE_NOTIFICATION_METHODS) {
      this.unsubscribers.push(this.transport.onNotification(method, params => {
        const models = parseGrokModelUpdateState(params);
        if (!models) return;
        for (const listener of this.modelListeners) listener(models);
      }));
    }
  }

  cancel(sessionId: string): void {
    this.connection.cancel({ sessionId });
  }

  cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
    return requestGrokCancelSubagent(this.transport, sessionId, subagentId);
  }

  killTask(sessionId: string, taskId: string): Promise<boolean> {
    return requestGrokKillTask(this.transport, sessionId, taskId);
  }

  flush(): Promise<void> {
    return this.transport.flush();
  }

  fork: NonNullable<GrokExecutionNativeConnection['fork']> = request => (
    requestGrokSessionFork(this.transport, request)
  );

  async initialize(): Promise<void> {
    await this.connection.initialize();
  }

  isAlive(): boolean {
    return this.process.isAlive();
  }

  onClose(listener: (error?: Error) => void): () => void {
    return this.process.onClose(listener);
  }

  interject(
    request: Parameters<typeof requestGrokInterjection>[1],
    signal?: AbortSignal,
  ): Promise<void> {
    return requestGrokInterjection(this.transport, request, signal);
  }

  loadSession: GrokExecutionNativeConnection['loadSession'] = (request, options) => {
    // Unified accepts session/resume but only session/load emits the transcript.
    if (options?.replay) return this.transport.request<AcpLoadSessionResponse>('session/load', request);
    return this.connection.loadSession(request);
  };

  async closeSession(sessionId: string): Promise<void> {
    await this.connection.closeSession({ sessionId });
  }

  async deleteSession(sessionId: string): Promise<void> {
    const response = await this.transport.request<unknown>('_x.ai/session/delete', { sessionId });
    if (!isRecord(response) || response.success !== true) {
      throw new Error('Grok Build could not delete the temporary fork.');
    }
  }

  async listCommands(
    cwd: string,
    signal?: AbortSignal,
  ): Promise<Awaited<ReturnType<GrokExecutionNativeConnection['listCommands']>>> {
    const response = await this.transport.request<{ commands?: unknown }>(
      '_x.ai/commands/list',
      { cwd },
      { signal, timeoutMs: 5_000 },
    );
    if (!Array.isArray(response.commands)) {
      throw new Error('Grok Build returned malformed command metadata.');
    }
    return normalizeAcpAvailableCommands(response.commands);
  }

  newSession: GrokExecutionNativeConnection['newSession'] = request => (
    this.connection.newSession(request)
  );

  onNotification(
    listener: Parameters<GrokExecutionNativeConnection['onNotification']>[0],
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onInterjection(
    listener: Parameters<NonNullable<GrokExecutionNativeConnection['onInterjection']>>[0],
  ): () => void {
    this.interjectionListeners.add(listener);
    return () => { this.interjectionListeners.delete(listener); };
  }

  onModeChanged(listener: (mode: 'normal' | 'yolo') => void): () => void {
    this.modeListeners.add(listener);
    return () => this.modeListeners.delete(listener);
  }

  onModelsChanged(
    listener: Parameters<NonNullable<GrokExecutionNativeConnection['onModelsChanged']>>[0],
  ): () => void {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  }

  prompt: GrokExecutionNativeConnection['prompt'] = request => (
    this.connection.prompt(request)
  );

  rewind: NonNullable<GrokExecutionNativeConnection['rewind']> = request => (
    requestGrokRewind(this.transport, request)
  );

  setMode: GrokExecutionNativeConnection['setMode'] = request => (
    this.connection.setMode(request)
  );

  setModel: GrokExecutionNativeConnection['setModel'] = request => (
    this.connection.setModel(request)
  );

  async shutdown(): Promise<void> {
    while (this.unsubscribers.length > 0) this.unsubscribers.pop()?.();
    this.listeners.clear();
    this.interjectionListeners.clear();
    this.modeListeners.clear();
    this.modelListeners.clear();
    this.connection.dispose();
    this.transport.dispose();
    await this.process.shutdown();
  }

  private notify(
    notification: Parameters<Parameters<GrokExecutionNativeConnection['onNotification']>[0]>[0],
    source: 'extension' | 'standard',
  ): void {
    for (const listener of this.listeners) listener(notification, source);
  }
}

export function buildGrokLaunchArguments(additionalArguments: readonly string[] = []): string[] {
  return ['agent', '--no-leader', 'stdio', ...additionalArguments];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
