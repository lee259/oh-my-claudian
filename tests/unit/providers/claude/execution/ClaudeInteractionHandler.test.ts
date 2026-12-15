import type { CanUseTool } from '@anthropic-ai/claude-agent-sdk';

import type { ProviderInteractionPort } from '@/core/execution';
import { ClaudeInteractionHandler, createClaudeExecutionCanUseTool } from '@/providers/claude/execution/ClaudeInteractionHandler';

function createPort(): jest.Mocked<ProviderInteractionPort> {
  return {
    requestApproval: jest.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      decision: 'allow-always',
    })),
    askUserQuestion: jest.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      answers: { answer: 'yes' },
    })),
    requestPlanDecision: jest.fn().mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      decision: { type: 'feedback', text: 'Revise it' },
    })),
    dismissInteraction: jest.fn(),
  };
}

function createHandler(
  port: jest.Mocked<ProviderInteractionPort>,
  onToolBlocked: jest.Mock = jest.fn(),
  workspaceRoot?: string,
  permissionMode: 'normal' | 'yolo' = 'normal',
): CanUseTool {
  return createClaudeExecutionCanUseTool({
    interactionPort: port,
    sessionInstanceId: 'session-local',
    getTurnId: () => 'turn-local',
    isToolAllowed: () => true,
    getPermissionMode: () => permissionMode,
    resolveSdkPermissionMode: () => 'default',
    onToolBlocked,
    workspaceRoot,
  });
}

const nativeOptions = {
  signal: new AbortController().signal,
  toolUseID: 'native-tool-1',
  requestId: 'native-request-1',
};

describe('createClaudeExecutionCanUseTool', () => {
  it('keeps launch restrictions and never persists a background grant in a later bypass turn', async () => {
    const port = createPort();
    const handler = new ClaudeInteractionHandler({
      interactionPort: port, sessionInstanceId: 'session',
      getTurnId: () => 'foreground', isToolAllowed: () => true,
      getPermissionMode: () => 'yolo', resolveSdkPermissionMode: () => 'default', onToolBlocked: jest.fn(),
      getBackgroundApproval: () => ({
        id: 'background', description: 'Review', allowedTools: new Set(['Read']), bypass: false,
      }),
    });
    const options = { ...nativeOptions, agentID: 'agent' };
    await expect(handler.canUseTool('Edit', {}, options)).resolves.toMatchObject({ behavior: 'deny' });
    await expect(handler.canUseTool('Read', {}, options)).resolves.toEqual({ behavior: 'allow', updatedInput: {} });
    expect(port.requestApproval).toHaveBeenCalledTimes(1);
    expect(port.requestApproval.mock.calls[0][0].decisionOptions?.map(option => option.decision)).toEqual(['deny', 'allow']);
  });

  it('keeps a pending agent approval across foreground cancellation but expires it on replacement', async () => {
    const port = createPort();
    let owner = 'agent-run-1';
    const handler = new ClaudeInteractionHandler({
      interactionPort: port, sessionInstanceId: 'session',
      getTurnId: () => 'foreground', isToolAllowed: () => true,
      getPermissionMode: () => 'normal', resolveSdkPermissionMode: () => 'default', onToolBlocked: jest.fn(),
      getBackgroundApproval: () => ({ id: owner, description: 'Review', allowedTools: null, bypass: false }),
    });
    const pending = handler.canUseTool('Read', {}, { ...nativeOptions, agentID: 'agent' });
    const signal = port.requestApproval.mock.calls[0][1];
    handler.dismissForeground();
    expect(port.dismissInteraction).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
    owner = 'agent-run-2';
    handler.dismissExpiredAgents();
    expect(signal.aborted).toBe(true);
    await expect(pending).resolves.toMatchObject({ behavior: 'deny', interrupt: false });
  });

  it('routes approvals with stable native/local identity and dismisses the exact interaction', async () => {
    const port = createPort();
    const handler = createHandler(port);

    const result = await handler(
      'Edit',
      { file_path: 'note.md' },
      nativeOptions,
    );

    expect(port.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        interactionId: 'claude:session-local:native-tool-1',
        sessionInstanceId: 'session-local',
        turnId: 'turn-local',
        toolName: 'Edit',
        nativeContext: expect.objectContaining({
          toolUseId: 'native-tool-1',
        }),
      }),
      nativeOptions.signal,
    );
    expect(port.requestApproval.mock.calls[0][0].decisionOptions?.map(option => option.decision))
      .toEqual(['deny', 'allow', 'allow-always']);
    expect(result?.behavior).toBe('allow');
    expect(result && 'updatedPermissions' in result).toBe(true);
    expect(port.dismissInteraction).toHaveBeenCalledWith(
      'claude:session-local:native-tool-1',
      'resolved',
    );
  });

  it('reports a denied approval against its native tool identity', async () => {
    const port = createPort();
    port.requestApproval.mockImplementation(async (request) => ({
      interactionId: request.interactionId,
      decision: 'deny',
    }));
    const onToolBlocked = jest.fn();
    const handler = createHandler(port, onToolBlocked);

    const result = await handler('Bash', { command: 'rm -rf /' }, nativeOptions);

    expect(result).toEqual({
      behavior: 'deny',
      message: 'User denied this action.',
      interrupt: false,
    });
    expect(onToolBlocked).toHaveBeenCalledWith('native-tool-1');
  });

  it('keeps allow-once approvals scoped to the current invocation', async () => {
    const port = createPort();
    port.requestApproval.mockResolvedValue({
      interactionId: 'claude:session-local:native-tool-1',
      decision: 'allow',
    });
    const handler = createHandler(port);

    await expect(handler('Bash', { command: 'git status' }, nativeOptions))
      .resolves.toEqual({
        behavior: 'allow',
        updatedInput: { command: 'git status' },
      });
  });

  it('limits suppressed persistent approvals to the current invocation', async () => {
    const port = createPort();
    const handler = createHandler(port);
    const input = { command: 'git status' };
    const options = {
      ...nativeOptions,
      suggestions: [{
        type: 'addRules' as const,
        behavior: 'allow' as const,
        rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
        destination: 'session' as const,
      }],
    };
    Object.defineProperty(options, 'suppressAlwaysAllowRule', { value: true });

    const result = await handler('Bash', input, options);

    expect(port.requestApproval.mock.calls[0][0].decisionOptions?.map(option => option.decision))
      .toEqual(['deny', 'allow']);
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: input,
    });
  });

  it('does not open an approval flow for Bash in YOLO mode', async () => {
    const port = createPort();
    const handler = createHandler(port, jest.fn(), undefined, 'yolo');

    await expect(handler('Bash', { command: 'git status' }, nativeOptions))
      .resolves.toEqual({
        behavior: 'allow',
        updatedInput: { command: 'git status' },
      });

    expect(port.requestApproval).not.toHaveBeenCalled();
  });

  it('does not persist provider suggestions for an allow-once decision', async () => {
    const port = createPort();
    port.requestApproval.mockResolvedValue({
      interactionId: 'claude:session-local:native-tool-1',
      decision: 'allow',
    });
    const handler = createHandler(port);
    const input = { command: 'ls /external/path' };
    const suggestions = [{
      type: 'addRules' as const,
      behavior: 'allow' as const,
      rules: [{ toolName: 'Bash', ruleContent: 'ls *' }],
      destination: 'session' as const,
    }];

    const result = await handler('Bash', input, {
      ...nativeOptions,
      suggestions,
    });

    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: input,
    });
    expect(result && 'updatedPermissions' in result).toBe(false);
  });

  it('routes direct edits outside the vault through the approval flow', async () => {
    const port = createPort();
    const handler = createHandler(port, jest.fn(), '/vault');

    const result = await handler(
      'Edit',
      { file_path: '/Users/lee/Downloads/report.md' },
      nativeOptions,
    );

    expect(result?.behavior).toBe('allow');
    expect(port.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'Edit',
        input: { file_path: '/Users/lee/Downloads/report.md' },
      }),
      nativeOptions.signal,
    );
  });

  it('keeps external writes behind the local-file boundary in YOLO mode', async () => {
    const port = createPort();
    const handler = createHandler(port, jest.fn(), '/vault', 'yolo');

    await handler(
      'Edit',
      { file_path: '/Users/lee/Downloads/report.md' },
      nativeOptions,
    );

    expect(port.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ toolName: 'Edit' }),
      nativeOptions.signal,
    );
  });

  it('routes questions and injects Claude Code compatible custom-answer support', async () => {
    const port = createPort();
    const handler = createHandler(port);
    const input = {
      questions: [{
        question: 'Continue?',
        header: 'Choice',
        options: [],
        multiSelect: false,
      }],
    };

    const result = await handler('AskUserQuestion', input, nativeOptions);

    expect(port.askUserQuestion).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'question',
        input: expect.objectContaining({
          questions: [expect.objectContaining({ isOther: true })],
        }),
      }),
      nativeOptions.signal,
    );
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: expect.objectContaining({
        answers: { answer: 'yes' },
      }),
    });
  });

  it('routes plan feedback without resolving it as approval', async () => {
    const port = createPort();
    const handler = createHandler(port);

    const result = await handler('ExitPlanMode', {}, nativeOptions);

    expect(port.requestPlanDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'plan-decision',
        interactionId: 'claude:session-local:native-tool-1',
      }),
      nativeOptions.signal,
    );
    expect(result).toEqual({
      behavior: 'deny',
      message: 'Revise it',
      interrupt: false,
    });
  });

  it('fails closed for disallowed tools before opening an interaction', async () => {
    const port = createPort();
    const handler = createClaudeExecutionCanUseTool({
      interactionPort: port,
      sessionInstanceId: 'session-local',
      getTurnId: () => 'turn-local',
      isToolAllowed: (toolName) => toolName === 'Read',
      getPermissionMode: () => 'normal',
      resolveSdkPermissionMode: () => 'default',
      onToolBlocked: jest.fn(),
    });

    const result = await handler('Edit', {}, nativeOptions);

    expect(result).toEqual(expect.objectContaining({
      behavior: 'deny',
      message: expect.stringContaining('not allowed'),
    }));
    expect(port.requestApproval).not.toHaveBeenCalled();
  });

  it('rejects stale response identities and duplicate pending native interactions', async () => {
    const port = createPort();
    let resolveApproval!: (
      response: Awaited<ReturnType<ProviderInteractionPort['requestApproval']>>,
    ) => void;
    port.requestApproval.mockReturnValue(new Promise((resolve) => {
      resolveApproval = resolve;
    }));
    const handler = createHandler(port);

    const first = handler('Edit', {}, nativeOptions);
    const duplicate = await handler('Edit', {}, nativeOptions);
    resolveApproval({
      interactionId: 'wrong-interaction',
      decision: 'allow',
    });

    expect(duplicate).toEqual(expect.objectContaining({
      behavior: 'deny',
      message: expect.stringContaining('already pending'),
    }));
    await expect(first).resolves.toEqual(expect.objectContaining({
      behavior: 'deny',
      message: expect.stringContaining('Stale interaction response'),
    }));
  });
});
