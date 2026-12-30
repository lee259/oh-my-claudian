import { type Component, Notice } from 'obsidian';

import { isCanonicalUserMessage } from '@/core/types';
import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';
import { t } from '@/i18n/i18n';

import type { ChatRewindMode } from '../../../core/execution';
import type { ProviderCapabilities } from '../../../core/providers/types';
import { isWriteEditTool } from '../../../core/tools/toolNames';
import { BrowserSelectionController } from '../controllers/BrowserSelectionController';
import { CanvasSelectionController } from '../controllers/CanvasSelectionController';
import { SelectionController } from '../controllers/SelectionController';
import { canEditAtCheckpoint, PromptVersions } from '../PromptVersions';
import { MessageRenderer } from '../rendering/MessageRenderer';
import { promptText } from '../rendering/PromptEditor';
import { findRewindContext } from '../rewind';
import { startPromptEdit } from './PromptEdit';
import { sendEditedPrompt } from './TabForkActions';
import type { TabData, TabManagerViewHost } from './types';

export interface TabPresentationControllerOptions {
  plugin: ChatFeatureHost;
  component: Component;
  getCapabilities: () => ProviderCapabilities;
  onRewind: (messageId: string, mode?: ChatRewindMode) => Promise<boolean | void>;
  onForkRequest?: (messageId: string) => Promise<void>;
  onCommitProvisional: () => void;
  onSaveReply: (markdown: string) => void;
  handoffActions?: {
    onHandoff: () => void;
    canHandoff?: () => boolean;
  };
}

/**
 * Installs the renderer and selection controllers that form the tab's
 * presentation layer. Execution controllers are intentionally initialized by
 * the tab orchestration flow after this layer exists.
 */
export function initializeTabPresentationControllers(
  tab: TabData,
  options: TabPresentationControllerOptions,
): void {
  const { dom, ui } = tab;
  const viewHost = options.component as Partial<TabManagerViewHost>;
  const focusScopeEls = viewHost.getSharedSelectionFocusScopeEls?.() ?? [];

  // A synchronous transcript render may mount hundreds of messages.
  let projection: PromptVersions | undefined;
  let projectedId: string | undefined;
  tab.renderer = new MessageRenderer(
    options.plugin,
    options.component,
    dom.messagesEl,
    options.onRewind,
    options.onForkRequest
      ? options.onForkRequest
      : undefined,
    options.getCapabilities,
    () => viewHost.getWelcomeHomeOptions?.(),
    {
      navigate: (messageId, branchMessageId) => tab.controllers.conversationController!
        .navigateBranch(messageId, branchMessageId),
      isBusy: () => tab.state.isStreaming || tab.state.isRewinding || tab.state.isSwitchingConversation,
    },
    () => tab.state.autoScrollEnabled,
    state => tab.controllers.streamController?.bindSubagentPresentation(state),
    options.onSaveReply,
    note => tab.state.addDiffNote(note),
    message => {
      const current = tab.conversationId;
      if (!current || !isCanonicalUserMessage(message)) return null;
      const caps = options.getCapabilities();
      const plugin = options.plugin;
      if (!projection || current !== projectedId) {
        projectedId = current;
        projection = new PromptVersions(plugin.getConversationList(), current);
        queueMicrotask(() => { projection = undefined; });
      }
      const point = projection.controls(tab.state.messages, message.id, canEditAtCheckpoint(caps));
      if (!point) return null;
      const { versions, editable } = point;
      return {
        current, versions, editable,
        preview: async id => {
          const item = (await plugin.getConversationById(id))?.messages.filter(isCanonicalUserMessage)[point.turn - 1];
          return item && promptText(item);
        },
        navigate: id => {
          if (tab.conversationId !== current || !versions.includes(id) || current === id) return;
          void tab.session.presentation?.hooks?.openConversation?.(id).catch(() => new Notice(t('chat.errors.recoverBranch')));
        },
        edit: text => {
          const messages = tab.state.messages;
          const msgIdx = messages.findIndex(item => item.id === message.id);
          const canRewindConversation = Boolean(
            caps.supportsRewind
            && message.userMessageId
            && msgIdx >= 0
            && findRewindContext(messages, msgIdx).hasResponse
            && !(projection ?? new PromptVersions(plugin.getConversationList(), current)).protectsPrefix(messages, msgIdx),
          );
          const canRewindCode = canRewindConversation && !caps.rewindConversationOnly;
          const hasFileEditsAfter = msgIdx >= 0 && messages.slice(msgIdx + 1).some(
            item => item.role === 'assistant' && item.toolCalls?.some(tc => isWriteEditTool(tc.name)),
          );
          startPromptEdit(
            tab,
            message,
            text,
            async request => {
              if (tab.conversationId !== current) return false;
              try {
                const files = tab.ui.fileContextManager;
                const missing = request.contextFiles?.find(path => !files?.canSendPromptFile(path))
                  ?? [request.editorSelection?.notePath, request.canvasSelection?.canvasPath]
                    .find(path => path && files?.resolveRestorableFile(path) !== path);
                if (missing) {
                  new Notice(t('chat.saveNote.missingNote') + ' ' + missing);
                  return false;
                }
                return await sendEditedPrompt(tab, plugin, message.id, request);
              } catch (error) {
                new Notice(t('chat.fork.failed', { error: error instanceof Error ? error.message : String(error) }));
                return false;
              }
            },
            canRewindConversation
              ? {
                canRewindConversation,
                canRewindCode,
                hasFileEditsAfter,
                onRewind: mode => tab.controllers.conversationController!.rewind(message.id, mode),
                onSendAfterRewind: request => new Promise<boolean>((resolve) => {
                  let settled = false;
                  const done = (accepted: boolean) => {
                    if (settled) return;
                    settled = true;
                    resolve(accepted);
                  };
                  void tab.controllers.inputController?.sendMessage({
                    content: request.text,
                    images: request.images,
                    turnRequestOverride: request,
                    onDelivery: done,
                  }).then(() => done(true), () => done(false));
                }),
              }
              : undefined,
          );
        },
      };
    },
    options.handoffActions,
  );

  dom.eventCleanups.push(tab.session.messagePresentation.attach(tab.renderer, dom.messagesEl));
  dom.eventCleanups.push(tab.session.composer.attach(dom.inputEl));

  tab.controllers.selectionController = new SelectionController(
    options.plugin.app,
    ui.contextTray!,
    dom.inputEl,
    undefined,
    [dom.contentEl, dom.inputComposerEl, ...focusScopeEls],
    options.onCommitProvisional,
    viewHost.leaf,
  );

  tab.controllers.browserSelectionController = new BrowserSelectionController(
    options.plugin.app,
    ui.contextTray!,
    dom.inputEl,
    undefined,
    options.onCommitProvisional,
  );

  tab.controllers.canvasSelectionController = new CanvasSelectionController(
    options.plugin.app,
    ui.contextTray!,
    dom.inputEl,
    undefined,
    options.onCommitProvisional,
  );
}
