import { buildOpencodeRuntimeEnv } from '../runtime/OpencodeRuntimeEnvironment';
import { assertOpencodeSessionCompatibility, detectOpencodeVersion } from '../runtime/OpencodeVersion';
import { DefaultOpencodeAcpSessionKernel } from './OpencodeAcpSessionKernel';
import { OpencodeHttpSessionKernel } from './OpencodeHttpSessionKernel';
import type { OpencodeKernelConnectOptions,OpencodeSessionKernel, OpencodeSessionKernelOptions } from './OpencodeSessionContract';

/** Chooses the native transport once per independent execution lease. */
export class DefaultOpencodeSessionKernel implements OpencodeSessionKernel {
  private kernel: OpencodeSessionKernel | null = null;
  private disposed = false;
  private connecting: Promise<void> | null = null;
  constructor(private readonly options: OpencodeSessionKernelOptions) {}

  connect(options: OpencodeKernelConnectOptions): Promise<void> {
    if (this.disposed) return Promise.reject(new Error('OpenCode session is disposed'));
    return this.connecting ??= this.connectInternal(options);
  }

  private async connectInternal(options: OpencodeKernelConnectOptions): Promise<void> {
    const cliPath = await this.options.plugin.getResolvedProviderCliPath('opencode') ?? 'opencode';
    const environment = buildOpencodeRuntimeEnv(this.options.plugin.settings, cliPath, this.options.databasePath);
    const { major, version } = await detectOpencodeVersion(cliPath, environment);
    if (this.disposed) throw new Error('OpenCode session is disposed');
    assertOpencodeSessionCompatibility(this.options.nativeVersion, major);
    this.kernel = major === 2
      ? new OpencodeHttpSessionKernel(this.options, cliPath, environment, version)
      : new DefaultOpencodeAcpSessionKernel(this.options);
    await this.kernel.connect(options);
  }

  openSession(...args: Parameters<OpencodeSessionKernel['openSession']>) { return this.requireKernel().openSession(...args); }
  openFork(...args: Parameters<NonNullable<OpencodeSessionKernel['openFork']>>) {
    const kernel = this.requireKernel();
    if (!kernel.openFork) throw new Error('Deferred forks require OpenCode v2.');
    return kernel.openFork(...args);
  }
  setAutoApprove(enabled: boolean): void { this.requireKernel().setAutoApprove?.(enabled); }
  setConfigOption(...args: Parameters<OpencodeSessionKernel['setConfigOption']>) { return this.requireKernel().setConfigOption(...args); }
  prompt(...args: Parameters<OpencodeSessionKernel['prompt']>) { return this.requireKernel().prompt(...args); }
  steer(...args: Parameters<NonNullable<OpencodeSessionKernel['steer']>>): Promise<boolean> {
    const kernel = this.disposed ? null : this.kernel;
    return kernel?.steer ? kernel.steer(...args) : Promise.resolve(false);
  }
  get unannouncedPromptId(): string | undefined {
    return this.disposed ? undefined : this.kernel?.unannouncedPromptId;
  }
  getBackgroundTasks() { return this.disposed ? [] : this.kernel?.getBackgroundTasks?.() ?? []; }
  stopBackgroundTask(id: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return this.kernel?.stopBackgroundTask?.(id) ?? Promise.resolve(false);
  }
  blocksIdleRelease(): boolean { return !this.disposed && (this.kernel?.blocksIdleRelease?.() ?? false); }
  cancel(sessionId: string): void { this.kernel?.cancel(sessionId); }
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.kernel?.dispose();
    await this.connecting?.catch(() => undefined);
  }
  private requireKernel(): OpencodeSessionKernel {
    if (!this.kernel || this.disposed) throw new Error('OpenCode session is not connected');
    return this.kernel;
  }
}
