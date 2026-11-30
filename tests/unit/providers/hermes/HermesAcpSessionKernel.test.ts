import { createInterface } from 'node:readline';

import { createMockChildProcess } from '@test/helpers/MockChildProcess';
import spawn from 'cross-spawn';

import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { AcpRequestPermissionRequest } from '@/providers/acp';
import { DefaultHermesAcpSessionKernel } from '@/providers/hermes/execution/HermesAcpSessionKernel';

jest.mock('cross-spawn', () => jest.fn());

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
      plugin: {
        settings: {}, getResolvedProviderCliPath: async () => 'hermes', getActiveEnvironmentVariables: () => '',
      } as unknown as ProviderHost,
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
