import { Notice, setIcon } from 'obsidian';

import type { ChatMessage } from '@/core/types';
import { t } from '@/i18n/i18n';
import { formatDiffNote } from '@/utils/diffNotes';

import { formatQuotedMessage } from '../controllers/MessageQuoteController';
import type { ChatTurnRequest } from '../state/types';
import { dispatchComposerInputEvent } from '../ui/ComposerInputEvents';
import type { ForkContext } from './TabForkActions';
import type { TabData } from './types';

export function startPromptEdit(
  tab: TabData, message: ChatMessage, text: string, submit: (request: ChatTurnRequest) => Promise<boolean>,
): void {
  const { ui, dom, state, session } = tab;
  const { inputEl, inputWrapper } = dom;
  if (ui.promptEdit || session.hasWork || state.isSwitchingConversation || state.isRewinding
    || tab.controllers.conversationController?.hasBranchPreview || ui.bangBashModeManager?.isActive()
    || ui.instructionModeManager?.isActive()) {
    new Notice(t('chat.branching.busy'));
    return;
  }

  session.captureMetadataContext();
  const context = message.executionInput?.context;
  const note = context?.currentNote?.path;
  const files = new Set(context?.contextFiles);
  if (note) files.add(note);
  const originalImages = ui.imageContextManager?.getAttachedImages() ?? [];
  const quotes = ui.quotedMessages;
  const notes = state.diffNotes;
  const restoreDraft = session.composer.beginPromptEdit(text);
  const restoreFiles = ui.fileContextManager?.beginPromptEdit([...files]);
  ui.imageContextManager?.setImages([...(message.images ?? [])]);
  ui.quotedMessages = [];
  ui.quotesPanel?.setQuotes([]);
  state.clearDiffNotes();

  const bar = inputWrapper.createDiv({ cls: 'claudian-prompt-edit-bar' });
  inputWrapper.prepend(bar);
  setIcon(bar.createSpan(), 'pencil');
  bar.createSpan({ text: t('chat.branching.editing'), attr: { role: 'status' } });
  const selection: Partial<ChatTurnRequest> = {};
  function removable(label: string, remove: () => void) {
    const chip = bar.createEl('button', { text: label + ' ×', attr: { type: 'button', title: label } });
    chip.addEventListener('click', () => { remove(); chip.remove(); });
  }
  if (context?.editorSelection) {
    selection.editorSelection = context.editorSelection;
    removable(context.editorSelection.notePath, () => delete selection.editorSelection);
  }
  if (context?.browserSelection) {
    selection.browserSelection = context.browserSelection;
    removable(context.browserSelection.title || context.browserSelection.source, () => delete selection.browserSelection);
  }
  if (context?.canvasSelection) {
    selection.canvasSelection = context.canvasSelection;
    removable(context.canvasSelection.canvasPath, () => delete selection.canvasSelection);
  }
  const cancel = bar.createEl('button', {
    cls: 'clickable-icon', attr: { type: 'button', 'aria-label': t('common.cancel'), 'data-tooltip-position': 'top' },
  });
  setIcon(cancel, 'x');
  let pending = false;
  function finish(focus: boolean) {
    if (ui.promptEdit !== edit) return;
    delete ui.promptEdit;
    bar.remove();
    inputWrapper.inert = false;
    restoreFiles?.();
    ui.imageContextManager?.setImages(originalImages);
    ui.quotedMessages = quotes;
    ui.quotesPanel?.setQuotes(quotes);
    state.clearDiffNotes();
    notes.forEach(item => state.addDiffNote(item));
    restoreDraft();
    if (ui.fileContextManager) session.composer.setAttachedFiles(ui.fileContextManager.getManualFiles());
    dispatchComposerInputEvent(inputEl);
    if (focus) inputEl.focus();
  }
  const edit = {
    cancel: () => { if (!pending) finish(true); },
    dispose: () => finish(false),
    async send() {
      if (pending || ui.promptEdit !== edit) return false;
      const text = [...ui.quotedMessages.map(formatQuotedMessage), ...state.diffNotes.map(formatDiffNote),
        inputEl.value.trim()].filter(Boolean).join('\n\n');
      const images = ui.imageContextManager?.getAttachedImages() ?? [];
      if (!text && !images.length) return false;
      const contextFiles = [...(ui.fileContextManager?.getAttachedFiles() ?? [])];
      pending = true;
      inputWrapper.inert = true;
      try {
        const accepted = await submit({
          text, images, contextFiles, ...selection,
          currentNotePath: note && contextFiles.includes(note) ? note : undefined,
        });
        if (accepted) finish(false);
        return accepted;
      } finally {
        pending = false;
        if (ui.promptEdit === edit) inputWrapper.inert = false;
      }
    },
  };
  ui.promptEdit = edit;
  cancel.addEventListener('click', edit.cancel);
  dispatchComposerInputEvent(inputEl);
  inputEl.focus();
  inputEl.setSelectionRange(text.length, text.length);
}

/** Only the untouched copy of a failed send can be discarded. */
export function isUnchangedEditDraft(tab: TabData, edit: NonNullable<ForkContext['edit']>): boolean {
  const { session, ui, state } = tab;
  if (session.hasWork || ui.promptEdit || ui.quotedMessages?.length || state.diffNotes?.length
    || session.composer.snapshot?.pickedSkills.length
    || session.composer.value !== (edit.displayContent ?? edit.request.text)) return false;
  const images = ui.imageContextManager?.getAttachedImages() ?? [];
  if (images.some(image => !edit.request.images?.some(original => original.id === image.id))) return false;
  const files = ui.fileContextManager;
  if (!files) return true;
  const focused = files.getCurrentNotePath();
  const manual = files.getManualFiles();
  return [...files.getAttachedFiles()].every(file =>
    edit.request.contextFiles?.includes(file) || (file === focused && !manual.includes(file)));
}
