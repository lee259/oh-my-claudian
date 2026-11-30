import { AcpClientConnection, AcpJsonRpcTransport, AcpSubprocess } from '@/providers/acp';
import { forkHermesSession } from '@/providers/hermes/history/HermesSessionFork';

jest.mock('@/providers/acp', () => ({
  AcpSubprocess: jest.fn(), AcpJsonRpcTransport: jest.fn(), AcpClientConnection: jest.fn(),
}));

it('forks through the configured Hermes ACP process and always disposes it', async () => {
  const subprocess = { start: jest.fn(), shutdown: jest.fn(), onClose: jest.fn(), stdout: {}, stdin: {} };
  const transport = { start: jest.fn(), dispose: jest.fn() };
  const connection = { initialize: jest.fn().mockResolvedValue({ agentInfo: { name: 'hermes-agent' }, agentCapabilities: { sessionCapabilities: { fork: {} } } }),
    forkSession: jest.fn().mockResolvedValue({ sessionId: 'child' }), dispose: jest.fn() };
  jest.mocked(AcpSubprocess).mockImplementation(() => subprocess as never);
  jest.mocked(AcpJsonRpcTransport).mockImplementation(() => transport as never);
  jest.mocked(AcpClientConnection).mockImplementation(() => connection as never);
  const options = { cliPath: '/custom/hermes', cwd: '/vault', environment: { HERMES_HOME: '/profile' }, additionalArguments: ['--example'], sourceSessionId: 'source' };
  await expect(forkHermesSession(options)).resolves.toBe('child');
  expect(AcpSubprocess).toHaveBeenCalledWith(expect.objectContaining({ command: '/custom/hermes', args: ['acp', '--example'], cwd: '/vault' }));
  expect(connection.forkSession).toHaveBeenCalledWith({ cwd: '/vault', mcpServers: [], sessionId: 'source' });
  expect(subprocess.shutdown).toHaveBeenCalled();
  connection.forkSession.mockResolvedValueOnce({ sessionId: 'source' });
  await expect(forkHermesSession(options)).rejects.toThrow('invalid forked session');
  expect(subprocess.shutdown).toHaveBeenCalledTimes(2);
});
