import type { Editor, Plugin } from 'obsidian';
import { MarkdownView, Notice } from 'obsidian';

import { StartupProfiler } from '../core/performance/StartupProfiler';
import { t } from '../i18n/i18n';
import { buildCursorContext } from '../utils/editor';
import type { ClaudianView } from './chat/ClaudianView';
import { createChatFocusCommand } from './chat/controllers/ChatFocusCommand';
import { captureNoteSelection } from './chat/controllers/NoteSelection';
import { dispatchComposerInputEvent } from './chat/ui/ComposerInputEvents';
import type { ZenModeController } from './chat/zen/ZenModeController';
import type { FeatureHost } from './FeatureHost';
import { type InlineEditChatHandoff, type InlineEditContext, InlineEditModal } from './inline-edit/ui/InlineEditModal';

interface CommandHost extends FeatureHost {
  getView(): ClaudianView | null;
  getAllViews(): ClaudianView[];
  activateView(): Promise<void>;
  openProviderDiagnosticLogDirectory(): Promise<void>;
  readonly zenMode: Pick<ZenModeController, 'createCommands'>;
}

async function handoffInlineDraft(host: CommandHost, handoff: InlineEditChatHandoff): Promise<void> {
  await host.activateView();
  const tab = host.getView()?.getActiveTab();
  if (!tab) {
    new Notice(t('chat.errors.openConversation'));
    return;
  }

  // Keep the chat's existing file context and picked skill ranges intact.
  const quote = handoff.selectedText?.split(/\r?\n/).map(line => '> ' + line).join('\n');
  const addition = [quote, handoff.instruction].filter(Boolean).join('\n\n');
  const { composer } = tab.session;
  if (addition) {
    const draft = composer.snapshot;
    composer.snapshot = { ...draft, text: draft.text ? draft.text + '\n\n' + addition : addition };
    dispatchComposerInputEvent(composer);
  }
  composer.focus();
  if (addition) {
    await tab.session.flushComposerDraft().catch(() => new Notice(t('chat.errors.draftPersistence')));
  }
}

export function registerPluginCommands(host: Plugin & CommandHost, tabs: {
  canCreateNewTab(): boolean;
  openNewTab(): Promise<void>;
}): void {
  host.addRibbonIcon('bot', t('commands.openPlugin'), () => {
    void host.activateView();
  });

  host.addCommand({
    id: 'open-view',
    name: t('commands.openChat'),
    callback: () => {
      void host.activateView();
    },
  });

  host.addCommand(createChatFocusCommand({
    getInputs: () => host.getAllViews().flatMap(view => {
      const input = view.getActiveTab()?.dom.inputEl;
      return input ? [input] : [];
    }),
    getActiveDocument: () => typeof activeDocument === 'undefined' ? null : activeDocument,
    getPreferredInput: () => host.getView()?.getActiveTab()?.dom.inputEl ?? null,
  }));
  for (const command of host.zenMode.createCommands()) host.addCommand(command);

  host.addCommand({
    id: 'quote-selection',
    name: t('commands.quoteSelection'),
    checkCallback: (checking: boolean) => {
      const view = host.app.workspace.getActiveViewOfType(MarkdownView);
      const quote = view && captureNoteSelection(view);
      if (!quote) return false;
      if (!checking) {
        void host.activateView().then(() => {
          const tab = host.getView()?.getActiveTab();
          if (!tab?.ui.quoteNoteSelection) throw new Error('Chat unavailable');
          tab.ui.quoteNoteSelection(quote);
          tab.session.composer.focus();
        }).catch(() => new Notice(t('chat.errors.openConversation')));
      }
      return true;
    },
  });

  host.addCommand({
    id: 'inline-edit',
    name: t('commands.inlineEdit'),
    editorCallback: async (editor: Editor, ctx) => {
      const view = ctx instanceof MarkdownView
        ? ctx
        : host.app.workspace.getActiveViewOfType(MarkdownView);
      if (!view) {
        new Notice(t('inlineEdit.viewUnavailable'));
        return;
      }

      const selectedText = editor.getSelection();
      const notePath = view.file?.path || 'unknown';

      let editContext: InlineEditContext;
      if (selectedText.trim()) {
        editContext = { mode: 'selection', selectedText };
      } else {
        const cursor = editor.getCursor();
        const cursorContext = buildCursorContext(
          (line) => editor.getLine(line),
          editor.lineCount(),
          cursor.line,
          cursor.ch
        );
        editContext = { mode: 'cursor', cursorContext };
      }

      const modal = new InlineEditModal(
        host.app,
        host,
        editor,
        view,
        editContext,
        notePath,
        () => host.getView()?.getActiveTab()?.ui.externalContextSelector?.getExternalContexts() ?? []
      );
      const result = await modal.openAndWait();

      if (result.decision === 'accept' && result.editedText !== undefined) {
        new Notice(editContext.mode === 'cursor' ? 'Inserted' : 'Edit applied');
      } else if (result.decision === 'chat' && result.chatHandoff) {
        await handoffInlineDraft(host, result.chatHandoff).catch(() => new Notice(t('chat.errors.openConversation')));
      }
    },
  });

  host.addCommand({
    id: 'find-in-conversation',
    name: t('chat.find.label'),
    checkCallback: (checking: boolean) => {
      const view = host.getView();
      const tab = view?.getActiveTab();
      if (!view || !tab?.state.messages.length || !tab.dom.messagesEl.isShown()) return false;
      return checking || view.openFind();
    },
  });

  host.addCommand({
    id: 'new-tab',
    name: t('commands.new'),
    checkCallback: (checking: boolean) => {
      if (!tabs.canCreateNewTab()) return false;

      if (!checking) {
        void tabs.openNewTab();
      }
      return true;
    },
  });

  host.addCommand({
    id: 'new-session',
    name: t('commands.replace'),
    checkCallback: (checking: boolean) => {
      const view = host.getView();
      if (!view) return false;

      const tabManager = view.getTabManager();
      if (!tabManager) return false;

      const activeTab = tabManager.getActiveTab();
      if (!activeTab) return false;

      if (activeTab.state.isStreaming) return false;

      if (!checking) {
        void tabManager.createNewConversation();
      }
      return true;
    },
  });

  host.addCommand({
    id: 'close-current-tab',
    name: t('commands.closeTab'),
    checkCallback: (checking: boolean) => {
      const tabManager = host.getView()?.getTabManager();
      if (!tabManager) return false;

      if (!checking) {
        void tabManager.closeActiveTab().catch((error: unknown) => {
          new Notice(error instanceof Error ? error.message : t('commands.closeTab'));
        });
      }
      return true;
    },
  });

  host.addCommand({
    id: 'reopen-closed-tab',
    name: t('commands.reopenTab'),
    checkCallback: (checking: boolean) => {
      const tabManager = host.getView()?.getTabManager();
      if (!tabManager?.canReopenClosedTab()) return false;

      if (!checking) {
        void tabManager.reopenClosedTab().catch((error: unknown) => {
          new Notice(error instanceof Error ? error.message : t('chat.status.loadFailed'));
        });
      }
      return true;
    },
  });

  host.addCommand({
    id: 'copy-startup-diagnostics',
    name: t('commands.copyDiagnostics'),
    callback: async () => {
      const copied = await StartupProfiler.copyToClipboard();
      new Notice(copied ? 'Startup diagnostics copied to clipboard.' : 'Failed to copy startup diagnostics.');
    },
  });

  host.addCommand({
    id: 'open-provider-diagnostic-logs',
    name: t('settings.diagnostics.openCommandName'),
    callback: () => {
      void host.openProviderDiagnosticLogDirectory().catch(() => {
        new Notice(t('settings.diagnostics.openFolder.error'));
      });
    },
  });
}
