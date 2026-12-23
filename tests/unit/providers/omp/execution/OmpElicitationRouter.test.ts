import type { ProviderInteractionPort } from '@/core/execution';
import type { ACPCreateElicitationRequest } from '@/providers/acp';
import { OmpElicitationRouter } from '@/providers/omp/execution/OmpElicitationRouter';

function createPort(): jest.Mocked<ProviderInteractionPort> {
  return {
    askUserQuestion: jest.fn(),
    dismissInteraction: jest.fn(),
    requestApproval: jest.fn(),
    requestExitPlanMode: jest.fn(),
  } as unknown as jest.Mocked<ProviderInteractionPort>;
}

const PLAN_APPROVAL_REQUEST: ACPCreateElicitationRequest = {
  mode: 'form',
  sessionId: 'omp-session-1',
  message: 'Approve plan "Refactor auth" and start implementation?\n\n1. Split token store',
  requestedSchema: {
    type: 'object',
    properties: {
      value: {
        type: 'string',
        enum: ['Approve and execute', 'Refine plan'],
      },
    },
    required: ['value'],
  },
};

describe('OmpElicitationRouter', () => {
  it('accepts an explicit plan approval choice and returns the selected enum value', async () => {
    const port = createPort();
    port.askUserQuestion.mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      answers: { value: 'Approve and execute' },
    }));
    const router = new OmpElicitationRouter(port, 'omp-1', () => 'turn-1');

    const response = await router.handle(PLAN_APPROVAL_REQUEST);

    expect(port.askUserQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'question',
        turnId: 'turn-1',
        input: {
          questions: [
            expect.objectContaining({
              id: 'value',
              question: PLAN_APPROVAL_REQUEST.message,
              multiSelect: false,
              options: [
                { description: '', label: 'Approve and execute', value: 'Approve and execute' },
                { description: '', label: 'Refine plan', value: 'Refine plan' },
              ],
            }),
          ],
        },
      }),
      expect.any(AbortSignal),
    );
    expect(response).toEqual({
      action: 'accept',
      content: { value: 'Approve and execute' },
    });
  });

  it('declines when the user dismisses the plan approval card without answering', async () => {
    const port = createPort();
    port.askUserQuestion.mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      answers: null,
    }));
    const router = new OmpElicitationRouter(port, 'omp-1', () => 'turn-1');

    await expect(router.handle(PLAN_APPROVAL_REQUEST)).resolves.toEqual({ action: 'decline' });
  });

  it('cancels fail-closed when no turn is active or when dismissed while pending', async () => {
    const port = createPort();
    const inactiveRouter = new OmpElicitationRouter(port, 'omp-1', () => null);
    await expect(inactiveRouter.handle(PLAN_APPROVAL_REQUEST)).resolves.toEqual({ action: 'cancel' });
    expect(port.askUserQuestion).not.toHaveBeenCalled();

    let resolvePrompt!: (value: { interactionId: string; answers: Record<string, string> | null }) => void;
    port.askUserQuestion.mockImplementation(() => new Promise(resolve => { resolvePrompt = resolve; }));
    const router = new OmpElicitationRouter(port, 'omp-1', () => 'turn-1');
    const pending = router.handle(PLAN_APPROVAL_REQUEST);
    router.dismissAll('cancelled');
    resolvePrompt({ interactionId: 'omp-1:elicitation:1', answers: { value: 'Approve and execute' } });
    await expect(pending).resolves.toEqual({ action: 'cancel' });
  });

  it('maps boolean confirm and free-text fields cleanly', async () => {
    const port = createPort();
    port.askUserQuestion.mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      answers: { confirm: 'Yes', note: 'keep existing tests' },
    }));
    const router = new OmpElicitationRouter(port, 'omp-1', () => 'turn-1');

    const response = await router.handle({
      mode: 'form',
      sessionId: 'omp-session-1',
      message: 'Confirm action',
      requestedSchema: {
        type: 'object',
        properties: {
          confirm: { type: 'boolean', title: 'Proceed?' },
          note: { type: 'string', title: 'Additional note' },
        },
      },
    });

    expect(response).toEqual({
      action: 'accept',
      content: { confirm: true, note: 'keep existing tests' },
    });
  });
});
