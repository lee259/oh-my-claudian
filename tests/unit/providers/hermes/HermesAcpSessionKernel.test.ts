import { createInterface } from 'node:readline';

import { createMockChildProcess } from '@test/helpers/MockChildProcess';
import spawn from 'cross-spawn';

import { createProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { AcpRequestPermissionRequest } from '@/providers/acp';
import { DefaultHermesAcpSessionKernel } from '@/providers/hermes/execution/HermesAcpSessionKernel';

jest.mock('cross-spawn', () => jest.fn());

describe('Hermes ACP session loading', () => {
  const sessionId = 'original-session';
  const models = { availableModels: [{ modelId: 'custom:example', name: 'example' }], currentModelId: 'custom:example' };

  it.each([
    ['an ACP load without a returned ID', { models }, true],
    ['an ACP load with matching provenance', { _meta: { hermes: { sessionProvenance: { acpSessionId: sessionId } } }, models }, true],
    ['a null response', null, false],
    ['an empty Hermes response', {}, false],
    ['a different session ID', { models, sessionId: 'replacement-session' }, false],
    ['a different provenance ID', { _meta: { hermes: { sessionProvenance: { acpSessionId: 'replacement-session' } } }, models, sessionId }, false],
  ] as const)('handles %s without asking Hermes to create a replacement', async (_case, result, restored) => {
    const subprocess = createMockChildProcess();
    jest.mocked(spawn).mockReturnValueOnce(subprocess);
    const reader = createInterface({ input: subprocess.stdin });
    const outgoing = reader[Symbol.asyncIterator]();
    const kernel = new DefaultHermesAcpSessionKernel({
      config: {
        lifecycle: 'persistent',
        nativePersistence: 'provider-default',
        vaultWorkingDirectory: '/vault',
        interactionPort: {
          askUserQuestion: jest.fn(),
          dismissInteraction: jest.fn(),
          requestApproval: jest.fn(),
          requestPlanDecision: jest.fn(),
        },
      },
      getActiveTurnId: () => null,
      onClosed: jest.fn(),
      onNotification: jest.fn(),
      plugin: createProviderWorkerHost({
        settings: {}, getResolvedProviderCliPath: async () => 'hermes', getActiveEnvironmentVariables: () => '',
      } as unknown as ProviderHost, 'hermes', 'execution'),
      sessionInstanceId: 'instance',
    });
    const receive = async () => JSON.parse((await outgoing.next()).value as string) as { id: string; method: string };
    const reply = (id: string, result: unknown) => subprocess.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);

    try {
      const connecting = kernel.connect();
      reply((await receive()).id, { agentInfo: { name: 'hermes-agent', version: '1' }, protocolVersion: 1 });
      await connecting;
      const loading = Promise.allSettled([kernel.openSession(sessionId)]);
      const restoreError = expect.stringContaining('Hermes could not restore the original session');
      const expected = restored
        ? { status: 'fulfilled', value: { models, sessionId } }
        : { status: 'rejected', reason: { message: restoreError } };
      const request = await receive();
      reply(request.id, result);
      expect(await loading).toMatchObject([expected]);
      expect(request).toMatchObject({ method: 'session/load', params: { cwd: '/vault', mcpServers: [], sessionId } });
    } finally {
      reader.close();
      subprocess.exitCode = 0;
      subprocess.emit('exit', 0, null);
      await kernel.dispose();
    }
  });
});

describe('Hermes ACP edit approval', () => {
  it.each([
    ['allow', 'approve', true, false, false],
    ['allow-always', 'approve-always', true, true, false],
    ['deny', 'reject', false, false, false],
    ['cancel', null, false, false, false],
    ['allow', 'approve', false, false, true],
  ] as const)('reports approved previews for %s without changing the ACP outcome', async (decision, optionId, approved, throwFromObserver, advanceTurn) => {
    const subprocess = createMockChildProcess();
    jest.mocked(spawn).mockReturnValueOnce(subprocess);
    const reader = createInterface({ input: subprocess.stdin });
    const outgoing = reader[Symbol.asyncIterator]();
    const onApprovedEditPreview = jest.fn(() => {
      if (throwFromObserver) throw new Error('Preview observer failed');
    });
    const onNotification = jest.fn();
    let activeTurnId = 'turn';
    const kernel = new DefaultHermesAcpSessionKernel({
      config: {
        lifecycle: 'persistent',
        nativePersistence: 'provider-default',
        vaultWorkingDirectory: '/vault',
        interactionPort: {
          askUserQuestion: jest.fn(),
          dismissInteraction: () => {
            if (advanceTurn) activeTurnId = 'next-turn';
          },
          requestApproval: async ({ interactionId }) => ({ decision, interactionId }),
          requestPlanDecision: jest.fn(),
        },
      },
      getActiveTurnId: () => activeTurnId,
      onApprovedEditPreview,
      onClosed: jest.fn(),
      onNotification,
      plugin: createProviderWorkerHost({
        settings: {}, getResolvedProviderCliPath: async () => 'hermes', getActiveEnvironmentVariables: () => '',
      } as unknown as ProviderHost, 'hermes', 'execution'),
      sessionInstanceId: 'instance',
    });
    const request: AcpRequestPermissionRequest = {
      options: [
        { kind: 'allow_once', name: 'Approve once', optionId: 'approve' },
        { kind: 'allow_always', name: 'Approve always', optionId: 'approve-always' },
        { kind: 'reject_once', name: 'Reject', optionId: 'reject' },
      ],
      sessionId: 'session',
      toolCall: {
        toolCallId: 'edit-approval-1',
        kind: 'edit',
        content: [{ type: 'diff', path: 'note.md', oldText: 'before', newText: 'after' }],
      },
    };
    const sendInbound = (message: object) => subprocess.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

    try {
      const connecting = kernel.connect();
      const initialize = JSON.parse((await outgoing.next()).value as string) as { id: string };
      sendInbound({ id: initialize.id, result: { agentInfo: { name: 'hermes-agent', version: '1' }, protocolVersion: 1 } });
      await connecting;
      sendInbound({ id: 'permission', method: 'session/request_permission', params: request });
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      expect(JSON.parse((await outgoing.next()).value as string)).toEqual({ jsonrpc: '2.0', id: 'permission', result: { outcome } });
      expect(onApprovedEditPreview.mock.calls).toEqual(approved ? [[request]] : []);
      expect(onNotification).not.toHaveBeenCalled();
    } finally {
      reader.close();
      subprocess.exitCode = 0;
      subprocess.emit('exit', 0, null);
      await kernel.dispose();
    }
  });
});
