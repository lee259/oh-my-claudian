import {
  AcpClientConnection,
  AcpJsonRpcTransport,
  AcpSubprocess,
} from '@/providers/acp';

import { OpencodeHttpClient } from '../http/OpencodeHttpClient';
import { readOpencodeHttpMessages } from '../http/OpencodeHttpHistory';
import { assertOpencodeSessionCompatibility, detectOpencodeNativeVersion, parseOpencodeNativeVersion } from '../runtime/OpencodeVersion';

export interface OpencodeSessionForkOptions {
  cliPath: string;
  cwd: string;
  environment: NodeJS.ProcessEnv;
  nativeVersion?: 1 | 2;
  onNativeVersion?: (version: 1 | 2 | undefined) => void;
  sourceSessionId: string;
  resumeAt?: string;
}

/** Creates the native child before the source can accept another turn. */
export async function forkOpencodeSession(options: OpencodeSessionForkOptions): Promise<string> {
  const detectedVersion = await detectOpencodeNativeVersion(options.cliPath, options.environment);
  assertOpencodeSessionCompatibility(options.nativeVersion, detectedVersion);
  const version = detectedVersion ?? options.nativeVersion ?? 1;

  if (version === 2) {
    const client = new OpencodeHttpClient(options.cliPath, options.cwd, options.environment);
    try {
      await client.waitForActivation();
      const sessionId = await forkOpencodeHttpSession(client, options.sourceSessionId, options.resumeAt);
      options.onNativeVersion?.(2);
      return sessionId;
    } finally {
      await client.dispose();
    }
  }

  const subprocess = new AcpSubprocess({
    command: options.cliPath,
    args: ['acp'],
    cwd: options.cwd,
    env: options.environment,
  });
  let transport: AcpJsonRpcTransport | undefined;
  let connection: AcpClientConnection | undefined;
  try {
    subprocess.start();
    transport = new AcpJsonRpcTransport({
      input: subprocess.stdout,
      output: subprocess.stdin,
      onClose: listener => subprocess.onClose(listener),
    });
    connection = new AcpClientConnection({ transport });
    transport.start();
    const initialized = await connection.initialize();
    const runtimeVersion = parseOpencodeNativeVersion(initialized.agentInfo?.version);
    assertOpencodeSessionCompatibility(options.nativeVersion, runtimeVersion);
    options.onNativeVersion?.(runtimeVersion);
    if (!initialized.agentCapabilities?.sessionCapabilities?.fork) {
      throw new Error('This OpenCode version does not support ACP session forking. Update OpenCode to fork conversations.');
    }
    const response = await connection.forkSession({
      cwd: options.cwd,
      mcpServers: [],
      sessionId: options.sourceSessionId,
    });
    if (!response.sessionId.trim() || response.sessionId === options.sourceSessionId) {
      throw new Error('OpenCode fork returned an invalid child session.');
    }
    return response.sessionId;
  } finally {
    connection?.dispose();
    transport?.dispose();
    await subprocess.shutdown();
  }
}

/** Fork before the next native entry so the selected assistant reply is retained. */
export async function forkOpencodeHttpSession(
  client: Pick<OpencodeHttpClient, 'request'>,
  sourceSessionId: string,
  resumeAt?: string,
): Promise<string> {
  if (!resumeAt) return requestOpencodeFork(client, sourceSessionId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = await readOpencodeHttpMessages(client, sourceSessionId);
    const index = messages.findIndex(message => message.id === resumeAt && message.type === 'assistant');
    if (index === -1) {
      throw new Error('OpenCode fork checkpoint not found. Reload the conversation and try again.');
    }
    const next = messages[index + 1];
    if (next) {
      if (typeof next.id !== 'string' || !next.id.trim()) {
        throw new Error('OpenCode fork boundary has an invalid message ID.');
      }
      return requestOpencodeFork(client, sourceSessionId, next.id);
    }

    const childId = await requestOpencodeFork(client, sourceSessionId);
    try {
      // Another turn can arrive between reading the tip and creating an unbounded fork.
      const inherited = await readOpencodeHttpMessages(client, childId);
      if (inherited.length === index + 1) return childId;
    } catch (error) {
      await removeUnreturnedFork(client, childId);
      throw error;
    }
    await removeUnreturnedFork(client, childId);
  }
  throw new Error('OpenCode fork checkpoint changed while forking. Try again.');
}

async function removeUnreturnedFork(client: Pick<OpencodeHttpClient, 'request'>, childId: string): Promise<void> {
  // This child has not been published to Claudian or received a prompt.
  await client.request(`/api/session/${encodeURIComponent(childId)}`, { method: 'DELETE' });
}

async function requestOpencodeFork(
  client: Pick<OpencodeHttpClient, 'request'>,
  sourceSessionId: string,
  before?: string,
): Promise<string> {
  const response = await client.request<{ data?: { id?: unknown } }>(
    `/api/session/${encodeURIComponent(sourceSessionId)}/fork`,
    { method: 'POST', body: before ? { before } : {} },
  );
  const sessionId = response.data?.id;
  if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId === sourceSessionId) {
    throw new Error('OpenCode fork returned an invalid child session.');
  }
  return sessionId;
}
