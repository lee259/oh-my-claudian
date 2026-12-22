/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import type { FileEditVault } from '@/core/obsidian/FileEditVault';
import type { ChatMessage, StreamChunk, SubagentInfo, ToolCallInfo } from '@/core/types';
import { renderStoredToolCall } from '@/features/chat/rendering/ToolCallRenderer';
import { FileEditUndo } from '@/features/chat/sessions/FileEditUndo';
import { ChangedFilesPanel } from '@/features/chat/ui/ChangedFilesPanel';
import { type ChangedFileUndo } from '@/features/chat/ui/changedFilesSummary';
import { CodexExecutionServerRequestRouter } from '@/providers/codex/execution/CodexExecutionServerRequestRouter';
import { CodexSubagentTracker } from '@/providers/codex/execution/CodexSubagentTracker';
import { mapCodexThreadTranscript } from '@/providers/codex/history/CodexThreadTranscript';
import type { Thread } from '@/providers/codex/runtime/codexAppServerTypes';
import { CodexNotificationRouter } from '@/providers/codex/runtime/CodexNotificationRouter';

describe('Codex tool compatibility and runtime UX end-to-end', () => {
  it('Scenario 1: preserves presentations, collab fields, and replay parity without duplicate blocks', () => {
    const chunks: StreamChunk[] = [];
    const router = new CodexNotificationRouter(chunk => chunks.push(chunk), undefined, '/workspace');
    router.beginTurn({ isPlanTurn: false });

    router.handleNotification('rawResponseItem/completed', {
      threadId: 't1',
      turnId: 'turn-1',
      item: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'raw-read',
        arguments: JSON.stringify({ cmd: 'cat /workspace/AGENTS.md', workdir: '/workspace' }),
      },
    });
    router.handleNotification('item/started', {
      threadId: 't1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'collab-1',
        tool: 'waitAgent',
        status: 'inProgress',
        prompt: 'Inspect AGENTS.md',
        receiverThreadIds: ['child-1'],
      },
    });
    router.handleNotification('item/completed', {
      threadId: 't1',
      turnId: 'turn-1',
      item: {
        type: 'collabAgentToolCall',
        id: 'collab-1',
        tool: 'waitAgent',
        status: 'completed',
        result: 'Checked successfully',
      },
    });

    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'tool_use',
      id: 'raw-read',
      name: 'Bash',
      presentation: { name: 'Read', summary: 'AGENTS.md' },
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'tool_use',
      id: 'collab-1',
      name: 'wait_agent',
      input: { message: 'Inspect AGENTS.md', ids: ['child-1'] },
    }));
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'tool_result',
      id: 'collab-1',
      content: 'Checked successfully',
      isError: false,
    }));

    const replayed = mapCodexThreadTranscript({
      id: 't1',
      preview: '',
      ephemeral: false,
      path: '/tmp/t1.jsonl',
      cwd: '/workspace',
      cliVersion: '0.144.5',
      status: { type: 'idle' },
      turns: [{
        id: 'turn-1',
        status: 'completed',
        error: null,
        items: [
          {
            type: 'fileChange',
            id: 'fc-1',
            status: 'inProgress',
            changes: [{ path: '/workspace/AGENTS.md', kind: 'update', diff: '' }],
          },
          {
            type: 'fileChange',
            id: 'fc-1',
            status: 'completed',
            changes: [{ path: '/workspace/AGENTS.md', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' }],
          },
        ],
      }],
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      name: null,
      modelProvider: 'openai',
      source: 'cli',
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
    } as Thread);

    expect(replayed[0].toolCalls).toHaveLength(1);
    expect(replayed[0].toolCalls?.[0]).toMatchObject({
      id: 'fc-1',
      name: 'apply_patch',
      presentation: { name: 'Edit', summary: 'AGENTS.md' },
      status: 'completed',
    });

    const subagentUpdates: SubagentInfo[] = [];
    const tracker = new CodexSubagentTracker(
      info => subagentUpdates.push(info),
      () => new Promise<Thread>(() => undefined),
      () => '/workspace',
    );
    tracker.activity({
      type: 'subAgentActivity',
      id: 'spawn-1',
      kind: 'started',
      agentThreadId: 'child-1',
      agentPath: '/root/worker',
    }, 'turn-1');
    tracker.turnStarted('child-1', 'child-turn-1');
    tracker.handleNotification('child-1', 'child-turn-1', 'item/completed', {
      threadId: 'child-1',
      turnId: 'child-turn-1',
      item: {
        type: 'commandExecution',
        id: 'child-cmd',
        command: 'cat AGENTS.md',
        cwd: '/workspace',
        processId: 'p1',
        source: 'shell',
        status: 'completed',
        commandActions: [{ type: 'read', command: 'cat AGENTS.md', path: '/workspace/AGENTS.md' }],
        aggregatedOutput: 'ok',
        exitCode: 0,
        durationMs: 3,
      },
    });
    expect(subagentUpdates.at(-1)?.toolCalls[0]).toMatchObject({
      id: 'child-cmd',
      presentation: { name: 'Read', summary: 'AGENTS.md' },
      exitCode: 0,
      status: 'completed',
    });
  });

  it('Scenario 2: renders multi-file apply_patch in ChangedFilesPanel with independent per-file Undo', async () => {
    const files = new Map<string, string>([
      ['_tmp_codex_a.md', 'Line A1\nLine A2'],
      ['_tmp_codex_b.md', 'Line B1\nLine B2'],
    ]);
    const vault: FileEditVault = {
      resolve: raw => raw.replace(/^\/workspace\//, ''),
      read: async path => ({ text: files.get(path)!, version: files.get(path)! }),
      restore: async (path, expected, original, valid) => {
        if (!valid() || files.get(path) !== expected.text) throw new Error('conflict');
        files.set(path, original);
      },
    };
    const fileEditUndo = new FileEditUndo();
    const patchTool: ToolCallInfo = {
      id: 'patch-multi',
      name: 'apply_patch',
      presentation: { name: 'Edit', summary: '_tmp_codex_a.md +1' },
      status: 'running',
      input: {
        changes: [
          { path: '/workspace/_tmp_codex_a.md', kind: 'update', diff: '@@ -1,2 +1,3 @@\n Line A1\n Line A2\n+Updated by Codex' },
          { path: '/workspace/_tmp_codex_b.md', kind: 'update', diff: '@@ -1,2 +1,3 @@\n Line B1\n Line B2\n+Updated by Codex' },
        ],
      },
    };

    fileEditUndo.begin(vault, patchTool);
    files.set('_tmp_codex_a.md', 'Line A1\nLine A2\nUpdated by Codex');
    files.set('_tmp_codex_b.md', 'Line B1\nLine B2\nUpdated by Codex');
    patchTool.status = 'completed';
    await fileEditUndo.finish(vault, patchTool);

    const messages: ChatMessage[] = [{
      id: 'msg-1',
      role: 'assistant',
      content: '',
      timestamp: 1,
      toolCalls: [patchTool],
    }];
    const undoAdapter: ChangedFileUndo = {
      resolve: path => vault.resolve(path),
      lookup: (path, tool) => fileEditUndo.lookup(path, tool),
      reverted: (tool, path) => fileEditUndo.reverted(tool, path),
      restore: async receipt => {
        await fileEditUndo.restore(vault, receipt, () => true);
        return true;
      },
    };

    const host = document.createElement('div');
    const panel = new ChangedFilesPanel({ undo: undoAdapter, onOpenFile: jest.fn() });
    panel.mount(host);
    panel.update(messages, 'conv-1');

    // Expand panel
    host.querySelector<HTMLButtonElement>('.claudian-changed-files-header')?.click();
    const names = Array.from(host.querySelectorAll('.claudian-changed-files-file-name')).map(el => el.textContent);
    expect(names).toEqual(['_tmp_codex_b.md', '_tmp_codex_a.md']);
    expect(names).not.toContain('_tmp_codex_a.md +1');

    // Undo only _tmp_codex_a.md via the real Undo button
    const undoButtons = Array.from(host.querySelectorAll<HTMLButtonElement>('.claudian-changed-files-revert'));
    expect(undoButtons).toHaveLength(2);
    undoButtons[1].click();
    await Promise.resolve();
    await Promise.resolve();

    expect(files.get('_tmp_codex_a.md')).toBe('Line A1\nLine A2');
    expect(files.get('_tmp_codex_b.md')).toBe('Line B1\nLine B2\nUpdated by Codex');
    expect(fileEditUndo.lookup('_tmp_codex_a.md', patchTool)).toBeNull();
    expect(fileEditUndo.lookup('_tmp_codex_b.md', patchTool)).toEqual({ path: '_tmp_codex_b.md', count: 1 });
    panel.destroy();
  });

  it('Scenario 3: enriches Codex fileChange approval with real pending files and diff stats', async () => {
    const notificationRouter = new CodexNotificationRouter(() => undefined, undefined, '/workspace');
    notificationRouter.beginTurn({ isPlanTurn: false });
    notificationRouter.handleNotification('item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'fileChange',
        id: 'fc-approve',
        status: 'inProgress',
        changes: [
          { path: '_tmp_codex_a.md', kind: 'update', diff: '@@ -1,2 +1,3 @@\n Line A1\n Line A2\n+Approved edit test' },
          { path: '_tmp_codex_b.md', kind: 'update', diff: '@@ -1,2 +1,3 @@\n Line B1\n Line B2\n+Approved edit test' },
        ],
      },
    });

    const requestApproval = jest.fn(async (req: { interactionId: string }) => ({
      interactionId: req.interactionId,
      decision: 'allow' as const,
    }));
    const serverRouter = new CodexExecutionServerRequestRouter(
      'session-1',
      {
        requestApproval,
        askUserQuestion: jest.fn(),
        requestPlanDecision: jest.fn(),
        dismissInteraction: jest.fn(),
      },
      () => true,
      () => false,
      itemId => notificationRouter.getFileChangeInput(itemId),
    );
    serverRouter.setActiveTurn({
      localTurnId: 'local-1',
      nativeThreadId: 'thread-1',
      nativeTurnId: 'turn-1',
      toolPolicy: { kind: 'provider-default' },
    });

    const response = await serverRouter.handleServerRequest('req-1', 'item/fileChange/requestApproval', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'fc-approve',
      reason: 'Append test line',
      grantRoot: '/workspace',
    });

    expect(response).toEqual({ decision: 'accept' });
    expect(requestApproval).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'apply_patch',
      decisionReason: 'Append test line',
      blockedPath: '/workspace',
      description: 'update _tmp_codex_a.md (+1)\nupdate _tmp_codex_b.md (+1)',
    }), expect.any(AbortSignal));
  });

  it('Scenario 5: copies complete 30-line Bash output from a truncated command card', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    const fullOutput = Array.from({ length: 30 }, (_, i) => `test-log-${String(i + 1).padStart(2, '0')}`).join('\n');
    const host = document.createElement('div');
    const card = renderStoredToolCall(host, {
      id: 'bash-30',
      name: 'Bash',
      input: { command: 'for i in $(seq -w 1 30); do printf "test-log-%s\\n" "$i"; done' },
      status: 'completed',
      result: fullOutput,
      exitCode: 0,
    }, { initiallyExpanded: true });

    const copyOutputBtn = card.querySelector<HTMLButtonElement>('.claudian-tool-copy-output');
    expect(copyOutputBtn).not.toBeNull();
    copyOutputBtn!.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith(fullOutput);
  });
});
