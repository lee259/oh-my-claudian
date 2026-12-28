import { Notice } from 'obsidian';

import { t } from '../../../i18n/i18n';
import { unmountWelcomeElement } from '../rendering/WelcomeRenderer';
import { detachBackgroundTurnPresentations } from './TabBackgroundTurns';
import { TabRuntimeCleanup } from './TabRuntimeCleanup';
import type { TabData } from './types';

/**
 * Activates a tab (shows it and starts services).
 */
export function activateTab(tab: TabData): void {
  tab.dom.contentEl.removeClass('claudian-hidden');
  tab.controllers.streamController?.setTabActive(true);
  tab.controllers.selectionController?.start();
  tab.controllers.browserSelectionController?.start();
  tab.controllers.canvasSelectionController?.start();
  // Refresh navigation sidebar visibility (dimensions now available after display)
  tab.ui.navigationSidebar?.updateVisibility();
}

/**
 * Deactivates a tab (hides it and stops services).
 */
export function deactivateTab(tab: TabData): void {
  tab.ui.mcpServerSelector?.closeModal();
  tab.controllers.streamController?.setTabActive(false);
  tab.dom.contentEl.addClass('claudian-hidden');
  tab.controllers.selectionController?.stop();
  tab.controllers.browserSelectionController?.stop();
  tab.controllers.canvasSelectionController?.stop();
}

/** Detaches UI only; execution, cursor, pending requests and persistence remain owned by the runtime. */
export async function detachTabPresentation(tab: TabData): Promise<void> {
  const runtime = tab.session;
  const presentation = runtime.presentation;
  if (!presentation) return;
  if (tab.presentationEpoch && presentation.epoch !== tab.presentationEpoch) return;
  const { dom, ui, controllers, renderer } = presentation;
  ui.promptEdit?.dispose();
  runtime.captureMetadataContext();
  runtime.retainedImages = [...(ui.imageContextManager?.getAttachedImages() ?? [])];
  runtime.retainedQuotes = ui.quotedMessages.map(quote => ({ ...quote }));
  if (ui.fileContextManager) runtime.retainedFileContext = {
    files: [...ui.fileContextManager.getAttachedFiles()],
    manualFiles: ui.fileContextManager.getManualFiles(),
    currentNoteSent: !ui.fileContextManager.shouldSendCurrentNote(),
    sessionStarted: ui.fileContextManager.isSessionStarted(),
  };
  runtime.controllers.inputController?.detachInteractionPresentation();
  runtime.controllers.inputController?.destroyResumeDropdown();
  runtime.controllers.conversationController?.detachPresentation();
  runtime.controllers.streamController?.detachPresentation();
  detachBackgroundTurnPresentations(runtime);
  // Exact port/callback release happens synchronously before another pane can attach.
  for (const eventCleanup of dom.eventCleanups.splice(0)) eventCleanup();
  runtime.presentation = null;
  runtime.state.queueIndicatorEl = null;
  const cleanup = new TabRuntimeCleanup();
  cleanup.register('tab welcome view', () => unmountWelcomeElement(dom.welcomeEl));
  cleanup.register('tab conversation header', () => dom.conversationHeaderRoot.unmount());
  cleanup.register('tab DOM root', () => dom.contentEl.remove());

  cleanup.register('tab message renderer', () => renderer?.dispose());
  cleanup.register('tab navigation sidebar', () => {
    dom.setHeaderDirectoryHandler?.(null);
    ui.navigationSidebar?.destroy();
    ui.navigationSidebar = null;
  });
  cleanup.register('tab status panel', () => {
    ui.statusPanel?.destroy();
    ui.statusPanel = null;
  });
  cleanup.register('tab changed files panel', () => {
    ui.changedFilesPanel?.destroy();
    ui.changedFilesPanel = null;
  });
  cleanup.register('tab quotes panel', () => {
    ui.quotesPanel?.dispose();
    ui.quotesPanel = null;
  });
  cleanup.register('tab prompt suggestion', () => {
    ui.promptSuggestion?.destroy();
    ui.promptSuggestion = null;
  });

  cleanup.register('tab bang-bash mode', () => {
    ui.bangBashModeManager?.destroy();
    ui.bangBashModeManager = null;
  });
  cleanup.register('tab instruction mode', () => {
    ui.instructionModeManager?.destroy();
    ui.instructionModeManager = null;
  });
  cleanup.register('tab slash command dropdown', () => {
    ui.slashCommandDropdown?.destroy();
    ui.slashCommandDropdown = null;
  });
  cleanup.register('tab composer context tray', () => {
    ui.contextTray?.destroy();
    ui.contextTray = null;
  });
  cleanup.register('tab scope preview', () => {
    ui.scopePreview?.destroy();
    ui.scopePreview = null;
  });
  cleanup.register('tab image context manager', () => ui.imageContextManager?.destroy());
  cleanup.register('tab file context manager', () => ui.fileContextManager?.destroy());

  cleanup.register('tab navigation controller', () => controllers.navigationController?.dispose());
  cleanup.register('tab canvas selection controller', () => {
    controllers.canvasSelectionController?.stop();
    controllers.canvasSelectionController?.clear();
  });
  cleanup.register('tab browser selection controller', () => {
    controllers.browserSelectionController?.stop();
    controllers.browserSelectionController?.clear();
  });
  cleanup.register('tab selection controller', () => {
    controllers.selectionController?.stop();
    controllers.selectionController?.clear();
  });

  const failures = await cleanup.dispose();
  for (const failure of failures) {
    new Notice(t('chat.errors.tabCleanup', { resource: failure.resource }));
  }
}
