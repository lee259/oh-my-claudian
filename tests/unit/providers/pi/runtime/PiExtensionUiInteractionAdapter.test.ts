import type { ProviderInteractionPort } from '@/core/execution';
import {
  PiExtensionUiInteractionAdapter,
  type PiExtensionUiRenderer,
} from '@/providers/pi/runtime/PiExtensionUiInteractionAdapter';

function createInteractionPort(): jest.Mocked<ProviderInteractionPort> {
  return {
    askUserQuestion: jest.fn(),
    dismissInteraction: jest.fn(),
    requestApproval: jest.fn(),
    requestPlanDecision: jest.fn(),
  };
}

function createFallback(): jest.Mocked<PiExtensionUiRenderer> {
  return {
    confirm: jest.fn(),
    editor: jest.fn(),
    input: jest.fn(),
    notify: jest.fn(),
    select: jest.fn(),
    setEditorText: jest.fn(),
    setStatus: jest.fn(),
    setTitle: jest.fn(),
    setWidget: jest.fn(),
  };
}

describe('PiExtensionUiInteractionAdapter', () => {
  it('adapts a Pi select request to the shared question presentation', async () => {
    const interactionPort = createInteractionPort();
    interactionPort.askUserQuestion.mockResolvedValue({
      answers: { 'pi-extension-ui-42': 'choice-b' },
      interactionId: 'pi-extension:session-1:42',
    });
    const adapter = new PiExtensionUiInteractionAdapter(createFallback(), {
      interactionPort,
      sessionInstanceId: 'session-1',
      getTurnId: () => 'turn-1',
    });

    await expect(adapter.select({
      id: '42',
      message: 'Choose a deployment target.',
      options: [
        { label: 'Preview', value: 'preview' },
        { label: 'Production', value: 'choice-b' },
      ],
      title: 'Deploy',
      type: 'extension_ui_request',
    }, new AbortController().signal)).resolves.toEqual({ value: 'choice-b' });

    expect(interactionPort.askUserQuestion).toHaveBeenCalledWith({
      interactionId: 'pi-extension:session-1:42',
      input: {
        questions: [{
          header: 'Deploy',
          id: 'pi-extension-ui-42',
          isOther: false,
          multiSelect: false,
          options: [
            { description: '', label: 'Preview', value: 'preview' },
            { description: '', label: 'Production', value: 'choice-b' },
          ],
          question: 'Choose a deployment target.',
        }],
      },
      kind: 'question',
      nativeContext: { extensionRequestId: '42' },
      sessionInstanceId: 'session-1',
      turnId: 'turn-1',
    }, expect.any(AbortSignal));
  });

  it('keeps native whitespace on option values in shared questions', async () => {
    const interactionPort = createInteractionPort();
    interactionPort.askUserQuestion.mockResolvedValue({ answers: null, interactionId: 'select' });
    const adapter = new PiExtensionUiInteractionAdapter(createFallback(), {
      interactionPort, sessionInstanceId: 'session', getTurnId: () => 'turn',
    });
    await adapter.select({ id: 'select', options: ['  item  '] }, new AbortController().signal);
    expect(interactionPort.askUserQuestion.mock.calls[0][0]).toMatchObject({
      input: { questions: [{ options: [{ label: 'item', value: '  item  ', description: '' }] }] },
    });
  });

  it('preserves cancellation when the shared question is dismissed', async () => {
    const interactionPort = createInteractionPort();
    interactionPort.askUserQuestion.mockResolvedValue({
      answers: null,
      interactionId: 'pi-extension:session-1:42',
    });
    const adapter = new PiExtensionUiInteractionAdapter(createFallback(), {
      interactionPort,
      sessionInstanceId: 'session-1',
      getTurnId: () => 'turn-1',
    });

    await expect(adapter.select({
      id: '42',
      options: ['Preview'],
      type: 'extension_ui_request',
    }, new AbortController().signal)).resolves.toEqual({ cancelled: true });
  });

  it('keeps a custom answer in the shared question until Pi requests its input', async () => {
    const interactionPort = createInteractionPort();
    interactionPort.askUserQuestion.mockResolvedValue({
      answers: { 'pi-extension-ui-42': 'Write release notes' },
      interactionId: 'pi-extension:session-1:42',
    });
    const fallback = createFallback();
    const adapter = new PiExtensionUiInteractionAdapter(fallback, {
      interactionPort,
      sessionInstanceId: 'session-1',
      getTurnId: () => 'turn-1',
    });

    await expect(adapter.select({
      id: '42',
      options: [
        { label: 'Modify files', value: 'modify' },
        { label: 'Type something.', value: 'Type something.' },
      ],
      type: 'extension_ui_request',
    }, new AbortController().signal)).resolves.toEqual({ value: 'Type something.' });

    expect(interactionPort.askUserQuestion).toHaveBeenCalledWith(expect.objectContaining({
      input: {
        questions: [expect.objectContaining({
          isOther: true,
          options: [{ description: '', label: 'Modify files', value: 'modify' }],
        })],
      },
    }), expect.any(AbortSignal));

    await expect(adapter.input({
      id: '43',
      type: 'extension_ui_request',
    }, new AbortController().signal)).resolves.toEqual({ value: 'Write release notes' });
    expect(fallback.input).not.toHaveBeenCalled();
  });

  it('keeps unsupported and out-of-turn requests on the native renderer', async () => {
    const interactionPort = createInteractionPort();
    const fallback = createFallback();
    fallback.select.mockResolvedValue({ value: 'native-choice' });
    fallback.confirm.mockResolvedValue({ confirmed: true });
    const adapter = new PiExtensionUiInteractionAdapter(fallback, {
      interactionPort,
      sessionInstanceId: 'session-1',
      getTurnId: () => null,
    });

    await expect(adapter.select({
      id: '42',
      options: ['Preview'],
      type: 'extension_ui_request',
    }, new AbortController().signal)).resolves.toEqual({ cancelled: true });
    await expect(adapter.confirm({
      id: '43',
      type: 'extension_ui_request',
    }, new AbortController().signal)).resolves.toEqual({ confirmed: true });

    expect(interactionPort.askUserQuestion).not.toHaveBeenCalled();
    expect(fallback.select).not.toHaveBeenCalled();
    expect(fallback.confirm).toHaveBeenCalled();
  });
});
