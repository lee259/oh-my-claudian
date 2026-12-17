import type { App } from 'obsidian';

import { type ProviderCapabilities, type ProviderSubagentLifecycleAdapter } from '../../../core/providers/types';
import { isWriteEditTool, TOOL_APPLY_PATCH, TOOL_BASH, TOOL_WRITE_STDIN } from '../../../core/tools/toolNames';
import { extractToolResultContent } from '../../../core/tools/toolResultContent';
import type { ChatMessage, SubagentInfo, ToolCallInfo } from '../../../core/types';
import type { DiffNote } from '../../../utils/diffNotes';
import type { FileReference } from '../../../utils/FileReference';
import { openVaultFile } from '../../../utils/obsidianCompat';
import { runRendererAction } from './runRendererAction';
import { resolveSubagentAdapter } from './subagentAdapterResolution';
import {
  type AsyncSubagentState,
  renderStoredAsyncSubagent,
  renderStoredSubagent,
  type SubagentState,
} from './SubagentRenderer';
import { renderStoredToolCall } from './ToolCallRenderer';
import { renderStoredWriteEdit } from './WriteEditRenderer';

export function isFailedToolStatus(status?: string): boolean {
  const normalized = status?.toLowerCase();
  return normalized === 'error'
    || normalized === 'blocked'
    || normalized === 'cancelled'
    || normalized === 'canceled';
}

export class StoredToolRenderer {
  constructor(
    private readonly app: App,
    private readonly getCapabilities: () => ProviderCapabilities,
    private readonly shouldExpandFileEditsByDefault: () => boolean,
    private readonly showRenderedImage: (image: HTMLImageElement) => void,
    private readonly onSubagent: (el: HTMLElement, state: SubagentState | AsyncSubagentState) => void,
    private readonly onAddDiffNote?: (note: DiffNote) => void,
  ) {}

  getSubagentAdapter(toolName?: string) {
    return resolveSubagentAdapter(this.getCapabilities().providerId, toolName);
  }

  /**
   * Renders a tool call with special handling for Write/Edit, Agent (subagent),
   * and Codex collab agent lifecycle tools.
   */
  renderToolCall(contentEl: HTMLElement, toolCall: ToolCallInfo, msg?: ChatMessage): void {
    if (!this.shouldRenderToolCall(toolCall, msg)) return;
    const subagentAdapter = this.getSubagentAdapter(toolCall.name);

    if (isWriteEditTool(toolCall.name) && toolCall.status !== 'unknown') {
      renderStoredWriteEdit(contentEl, toolCall, {
        initiallyExpanded: this.shouldExpandFileEditsByDefault(),
        onAddDiffNote: this.onAddDiffNote,
        onOpenFile: (fileReference: FileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
    } else if (
      (!subagentAdapter && toolCall.subagent?.status === 'completed')
      || (subagentAdapter?.protocol === 'managed-agent' && subagentAdapter.isSpawnTool(toolCall.name))
    ) {
      this.renderTaskSubagent(contentEl, toolCall);
    } else if (
      subagentAdapter?.protocol === 'lifecycle'
      && subagentAdapter.isSpawnTool(toolCall.name)
      && msg
    ) {
      this.renderProviderLifecycleSubagent(contentEl, toolCall, msg);
    } else {
      renderStoredToolCall(contentEl, toolCall, {
        initiallyExpanded: toolCall.name === TOOL_APPLY_PATCH && this.shouldExpandFileEditsByDefault(),
        onPreviewImage: (image) => this.showRenderedImage(image),
        onOpenFile: (fileReference: FileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
    }
  }

  shouldRenderToolCall(toolCall: ToolCallInfo, msg?: ChatMessage): boolean {
    if (toolCall.name === TOOL_WRITE_STDIN && this.isSilentWriteStdinTool(toolCall)) return false;
    if (toolCall.name === 'custom_tool_call_output') return false;
    if (this.isEmptyShellCall(toolCall)) return false;

    const subagentAdapter = this.getSubagentAdapter(toolCall.name);
    if (
      subagentAdapter?.protocol === 'managed-agent'
      && subagentAdapter.isOutputTool(toolCall.name)
    ) return false;
    if (
      subagentAdapter?.protocol === 'lifecycle'
      && subagentAdapter.isHiddenTool(toolCall.name)
      && msg
      && this.isFullyOwnedProviderSubagentTool(toolCall, msg, subagentAdapter)
    ) return false;

    return true;
  }

  /**
   * Some providers persist a completion for a shell call that carries no command, output, or exploration.
   * Rendering it leaves a bare "Bash" row that reads as part of the neighbouring card.
   */
  private isEmptyShellCall(toolCall: ToolCallInfo): boolean {
    if (toolCall.name !== TOOL_BASH && toolCall.name !== 'exec_command') return false;
    if (toolCall.status !== 'completed') return false;
    // Only a shell call that names a command field and left it blank is malformed; a missing field may
    // describe a different provider shape we should keep rendering.
    if (!('command' in toolCall.input)) return false;
    const command = toolCall.input.command;
    if (typeof command !== 'string' || command.trim()) return false;
    if (toolCall.result?.trim()) return false;
    if (toolCall.resultImages?.length) return false;
    if (toolCall.exploration?.actions?.length) return false;
    if (toolCall.continuesInBackground) return false;
    if (toolCall.subagent) return false;
    return true;
  }

  private isFullyOwnedProviderSubagentTool(
    toolCall: ToolCallInfo,
    msg: ChatMessage,
    adapter: ProviderSubagentLifecycleAdapter,
  ): boolean {
    const agentIdToSpawnId = new Map<string, string>();
    for (const sibling of msg.toolCalls ?? []) {
      if (!adapter.isSpawnTool(sibling.name)) continue;
      const spawnResult = adapter.extractSpawnResult(sibling.result, sibling);
      const agentId = spawnResult.agentId
        ?? adapter.buildSubagentInfo(sibling, msg.toolCalls ?? []).agentId;
      if (agentId) agentIdToSpawnId.set(agentId, sibling.id);
    }
    return adapter.isToolCallFullyOwned(toolCall, agentIdToSpawnId);
  }

  private isSilentWriteStdinTool(toolCall: ToolCallInfo): boolean {
    return typeof toolCall.input.chars !== 'string' || toolCall.input.chars.length === 0;
  }

  renderTaskSubagent(
    contentEl: HTMLElement,
    toolCall: ToolCallInfo,
    modeHint?: 'sync' | 'async'
  ): void {
    const subagentInfo = this.resolveTaskSubagent(toolCall, modeHint);
    if (subagentInfo.mode === 'async') {
      renderStoredAsyncSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          this.onSubagent(contentEl, state);
        },
        onOpenFile: (fileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
      return;
    }
    renderStoredSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          this.onSubagent(contentEl, state);
        },
      onOpenFile: (fileReference) => runRendererAction(async () => {
        await openVaultFile(this.app, fileReference);
      }),
    });
  }

  /**
   * Consolidates provider lifecycle tools (spawn + wait/close)
   * into a single subagent block with prompt and result.
   */
  private renderProviderLifecycleSubagent(
    contentEl: HTMLElement,
    spawnToolCall: ToolCallInfo,
    msg: ChatMessage,
  ): void {
    const subagentAdapter = this.getSubagentAdapter(spawnToolCall.name);
    if (!subagentAdapter || subagentAdapter.protocol !== 'lifecycle') {
      renderStoredToolCall(contentEl, spawnToolCall);
      return;
    }

    const subagentInfo = subagentAdapter.buildSubagentInfo(
      spawnToolCall,
      msg.toolCalls ?? [],
    );
    if (subagentInfo.mode === 'async') {
      renderStoredAsyncSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          this.onSubagent(contentEl, state);
        },
        onOpenFile: (fileReference) => runRendererAction(async () => {
          await openVaultFile(this.app, fileReference);
        }),
      });
      return;
    }
    renderStoredSubagent(contentEl, subagentInfo, {
        onStateCreated: state => {
          this.onSubagent(contentEl, state);
        },
      onOpenFile: (fileReference) => runRendererAction(async () => {
        await openVaultFile(this.app, fileReference);
      }),
    });
  }

  private resolveTaskSubagent(toolCall: ToolCallInfo, modeHint?: 'sync' | 'async'): SubagentInfo {
    if (toolCall.subagent) {
      if (!modeHint || toolCall.subagent.mode === modeHint) {
        return toolCall.subagent;
      }
      return {
        ...toolCall.subagent,
        mode: modeHint,
      };
    }

    const description = (toolCall.input?.description as string) || 'Subagent task';
    const prompt = (toolCall.input?.prompt as string) || '';
    const mode = modeHint ?? (toolCall.input?.run_in_background === true ? 'async' : 'sync');

    if (mode !== 'async') {
      return {
        id: toolCall.id,
        description,
        prompt,
        status: this.mapToolStatusToSubagentStatus(toolCall.status),
        toolCalls: [],
        isExpanded: false,
        result: toolCall.result,
      };
    }

    const asyncStatus = this.inferAsyncStatusFromTaskTool(toolCall);
    return {
      id: toolCall.id,
      description,
      prompt,
      mode: 'async',
      status: asyncStatus,
      asyncStatus,
      toolCalls: [],
      isExpanded: false,
      result: toolCall.result,
    };
  }

  private mapToolStatusToSubagentStatus(
    status: ToolCallInfo['status']
  ): 'completed' | 'error' | 'running' {
    if (isFailedToolStatus(status)) return 'error';
    return status === 'completed' ? 'completed' : 'running';
  }

  private inferAsyncStatusFromTaskTool(toolCall: ToolCallInfo): 'running' | 'completed' | 'error' {
    if (toolCall.status === 'error' || toolCall.status === 'blocked' || toolCall.status === 'cancelled') return 'error';
    if (toolCall.status === 'running') return 'running';

    const lowerResult = extractToolResultContent(toolCall.result, { fallbackIndent: 2 }).toLowerCase();
    if (
      lowerResult.includes('not_ready') ||
      lowerResult.includes('not ready') ||
      lowerResult.includes('"status":"running"') ||
      lowerResult.includes('"status":"pending"') ||
      lowerResult.includes('"retrieval_status":"running"') ||
      lowerResult.includes('"retrieval_status":"not_ready"')
    ) {
      return 'running';
    }

    return 'completed';
  }

}
