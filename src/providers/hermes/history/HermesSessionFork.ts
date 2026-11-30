import { AcpClientConnection, AcpJsonRpcTransport, AcpSubprocess } from '@/providers/acp';

import { buildHermesLaunchSpec } from '../runtime/HermesLaunchSpec';

export interface HermesSessionForkOptions {
  cliPath: string;
  cwd: string;
  environment: NodeJS.ProcessEnv;
  additionalArguments: readonly string[];
  sourceSessionId: string;
}

/** Hermes ACP forks the complete native session, never a historical checkpoint. */
export async function forkHermesSession(options: HermesSessionForkOptions): Promise<string> {
  const subprocess = new AcpSubprocess(buildHermesLaunchSpec({
    command: options.cliPath, cwd: options.cwd, env: options.environment, additionalArguments: options.additionalArguments,
  }));
  let transport: AcpJsonRpcTransport | undefined;
  let connection: AcpClientConnection | undefined;
  try {
    subprocess.start();
    transport = new AcpJsonRpcTransport({ input: subprocess.stdout, output: subprocess.stdin,
      onClose: listener => subprocess.onClose(listener) });
    connection = new AcpClientConnection({ transport });
    transport.start();
    const initialized = await connection.initialize();
    if (initialized.agentInfo?.name !== 'hermes-agent') throw new Error('Configured executable is not Hermes Agent.');
    if (!initialized.agentCapabilities?.sessionCapabilities?.fork) throw new Error('This Hermes version does not support session forking.');
    const fork = await connection.forkSession({ cwd: options.cwd, mcpServers: [], sessionId: options.sourceSessionId });
    if (!fork.sessionId?.trim() || fork.sessionId === options.sourceSessionId) throw new Error('Hermes returned an invalid forked session.');
    return fork.sessionId;
  } finally {
    connection?.dispose();
    transport?.dispose();
    await subprocess.shutdown();
  }
}
