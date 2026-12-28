import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import type { ProviderCapabilities, ProviderId } from '../../../core/providers/types';
import { type ChatMessage, type ExecutionInputSnapshot, isCanonicalUserMessage } from '../../../core/types';
import type { BrowserSelectionContext } from '../../../utils/browser';
import type { CanvasSelectionContext } from '../../../utils/canvas';
import type { EditorSelectionContext } from '../../../utils/editor';
import type { ChatTurnSubmission } from '../execution/ChatExecutionCoordinator';
import type { ChatState } from '../state/ChatState';
import type { ChatTurnRequest } from '../state/types';
import type { FileContextManager } from '../ui/FileContext';
import type { McpServerSelector } from '../ui/InputToolbar';
import type { BrowserSelectionController } from './BrowserSelectionController';
import type { CanvasSelectionController } from './CanvasSelectionController';
import type { SelectionController } from './SelectionController';

export interface TurnSubmissionBuilderDeps {
  plugin: ChatFeatureHost;
  state: ChatState;
  selectionController: Pick<SelectionController, 'getContext'>;
  browserSelectionController?: Pick<BrowserSelectionController, 'getContext'>;
  canvasSelectionController: Pick<CanvasSelectionController, 'getContext'>;
  getFileContextManager: () => FileContextManager | null;
  getMcpServerSelector: () => McpServerSelector | null;
  getExternalContextSelector: () => { getExternalContexts: () => string[] } | null;
  getProviderId: () => ProviderId;
  getProviderSettings?: () => Record<string, unknown>;
  getProviderCapabilities: () => ProviderCapabilities;
  getAuxiliaryModel: () => string | null;
  generateId: () => string;
}

export interface BuildTurnRequestOptions {
  content: string;
  images?: ChatMessage['images'];
  editorContextOverride?: EditorSelectionContext | null;
  browserContextOverride?: BrowserSelectionContext | null;
  canvasContextOverride?: CanvasSelectionContext | null;
}

export function snapshotTurnInput(request: ChatTurnRequest): ExecutionInputSnapshot {
  return {
    schemaVersion: 1,
    canonicalText: request.text,
    context: {
      ...(request.currentNotePath ? { currentNote: { path: request.currentNotePath } } : {}),
      ...(request.editorSelection ? { editorSelection: {
        ...request.editorSelection,
        ...(request.editorSelection.cursorContext ? { cursorContext: { ...request.editorSelection.cursorContext } } : {}),
      } } : {}),
      ...(request.browserSelection ? { browserSelection: { ...request.browserSelection } } : {}),
      ...(request.canvasSelection ? { canvasSelection: { ...request.canvasSelection, nodeIds: [...request.canvasSelection.nodeIds] } } : {}),
      ...(request.contextFiles ? { contextFiles: [...request.contextFiles] } : {}),
      ...(request.externalContextPaths?.length ? { externalContextPaths: [...request.externalContextPaths] } : {}),
    },
  };
}

/** Builds provider-neutral turn requests from the current composer state. */
export class TurnSubmissionBuilder {
  constructor(private readonly deps: TurnSubmissionBuilderDeps) {}

  buildEditedPrompt(draft: ChatTurnRequest) {
    return this.buildRequest({
      content: draft.text, images: draft.images,
      editorContextOverride: draft.editorSelection ?? null,
      browserContextOverride: draft.browserSelection ?? null,
      canvasContextOverride: draft.canvasSelection ?? null,
    }, { note: draft.currentNotePath });
  }

  buildRequest(options: BuildTurnRequestOptions, edit?: { note?: string }): {
    displayContent: string;
    turnRequest: ChatTurnRequest;
  } {
    const fileContextManager = this.deps.getFileContextManager();
    const editorSelection = options.editorContextOverride !== undefined
      ? options.editorContextOverride : this.deps.selectionController.getContext();
    const browserSelection = options.browserContextOverride !== undefined
      ? options.browserContextOverride : (this.deps.browserSelectionController?.getContext() ?? null);
    const canvasSelection = options.canvasContextOverride !== undefined
      ? options.canvasContextOverride : this.deps.canvasSelectionController.getContext();
    const externalContextPaths = this.deps.getExternalContextSelector()?.getExternalContexts();
    const isCompact = /^\/compact(\s|$)/i.test(options.content);
    const transformedText = !isCompact && fileContextManager
      ? fileContextManager.transformContextMentions(options.content)
      : options.content;
    const enabledMcpServers = this.deps.getMcpServerSelector()?.getEnabledServers();
    if (!isCompact && !edit) fileContextManager?.refreshFocusedNote();
    const currentNotePath = edit ? edit.note : fileContextManager?.getCurrentNotePath();
    const contextFiles = fileContextManager?.getAttachedFiles?.();
    const selectionPath = editorSelection?.notePath ?? canvasSelection?.canvasPath;
    const unrelated = selectionPath ? selectionPath !== currentNotePath : Boolean(browserSelection);
    if (!edit && unrelated && currentNotePath && contextFiles?.has(currentNotePath)
      && !fileContextManager?.getManualFiles().includes(currentNotePath)) {
      contextFiles.delete(currentNotePath);
    }
    const shouldSendCurrentNote = edit
      ? currentNotePath && contextFiles?.has(currentNotePath)
      : !unrelated && !isCompact && fileContextManager?.shouldSendCurrentNote(currentNotePath);

    return {
      displayContent: options.content,
      turnRequest: {
        text: transformedText,
        images: options.images,
        currentNotePath: shouldSendCurrentNote && currentNotePath ? currentNotePath : undefined,
        editorSelection,
        browserSelection,
        canvasSelection,
        externalContextPaths: externalContextPaths?.length ? externalContextPaths : undefined,
        contextFiles: contextFiles?.size ? [...contextFiles] : undefined,
        enabledMcpServers: enabledMcpServers?.size ? enabledMcpServers : undefined,
      },
    };
  }

  buildExecutionSubmission(
    displayContent: string,
    request: ChatTurnRequest,
    user?: ChatMessage,
    assistant?: ChatMessage,
  ): ChatTurnSubmission {
    const providerId = this.deps.getProviderId();
    const settings = this.deps.getProviderSettings?.()
      ?? ProviderSettingsCoordinator.getProviderSettingsSnapshot(
        this.deps.plugin.settings,
        providerId,
      );
    const permissionMode = typeof settings.permissionMode === 'string'
      ? settings.permissionMode
      : undefined;
    const reasoning = typeof settings.effortLevel === 'string'
      ? settings.effortLevel
      : typeof settings.thinkingBudget === 'string' ? settings.thinkingBudget : undefined;
    const serviceTier = typeof settings.serviceTier === 'string' ? settings.serviceTier : undefined;
    const mode = permissionMode === 'plan' && this.deps.getProviderCapabilities().supportsPlanMode
      ? permissionMode
      : undefined;
    const systemPrompt = typeof this.deps.plugin.settings.systemPrompt === 'string'
      ? this.deps.plugin.settings.systemPrompt.trim()
      : '';
    const existingUserTurns = this.deps.state.messages.filter(isCanonicalUserMessage).length;
    const systemInstructions = this.deps.plugin.settings.useClaudianSystemPrompt === true
      ? { kind: 'provider-default' as const }
      : systemPrompt
        ? { kind: 'explicit' as const, instructions: systemPrompt }
        : { kind: 'none' as const };
    const conversationHistory = user && assistant
      ? this.deps.state.messages.slice(0, -2)
      : [...this.deps.state.messages];
    const toolPolicy = { kind: 'provider-default' as const };

    return {
      canonicalText: request.text,
      configuration: {
        ...(request.enabledMcpServers ? { enabledMcpServers: [...request.enabledMcpServers] } : {}),
        ...(request.externalContextPaths ? { externalWorkspaceRoots: [...request.externalContextPaths] } : {}),
        ...(this.deps.getAuxiliaryModel() ? { model: this.deps.getAuxiliaryModel() ?? undefined } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        ...(mode ? { mode } : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        systemInstructions,
      },
      context: {
        ...(request.browserSelection ? { browserSelection: request.browserSelection } : {}),
        ...(request.canvasSelection ? { canvasSelection: request.canvasSelection } : {}),
        ...(request.currentNotePath ? { currentNote: { path: request.currentNotePath } } : {}),
        ...(request.editorSelection ? { editorSelection: request.editorSelection } : {}),
        ...(request.externalContextPaths ? { externalContextPaths: [...request.externalContextPaths] } : {}),
        ...(request.contextFiles ? { contextFiles: [...request.contextFiles] } : {}),
      },
      conversationHistory,
      images: [...(request.images ?? [])],
      inputRecordId: this.deps.generateId(),
      ...(user ? { localMessageId: user.id } : {}),
      ...(user && assistant ? { messages: { assistant, user } } : {}),
      rawDisplayText: displayContent,
      timestamp: user?.timestamp ?? Date.now(),
      toolPolicy,
      userTurnOrdinal: user ? existingUserTurns : existingUserTurns + 1,
    };
  }
}
