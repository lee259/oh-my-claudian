import { Menu } from 'obsidian';

import type { ChatFeatureHost } from '@/features/chat/ChatFeatureHost';

import { type ClaudianSettings } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { clearPromptScroll } from '../rendering/promptScroll';
import { isNestedScrollEvent } from '../rendering/ScrollFollowController';
import { type ComposerKeyIntent, isPlatformModifierChord, resolveComposerKeyIntent } from '../ui/ComposerKeyIntent';
import { InputHistoryController } from './InputHistoryController';
import { commitProvisionalTab,getLiveTabCapabilities, updateSendButton } from './TabProviderControls';
import { getTabCapabilities } from './TabProviderSettings';
import type { TabData } from './types';

function isTabInputFocused(tab: TabData): boolean {
  return tab.dom.inputEl.contains(tab.dom.inputEl.ownerDocument.activeElement);
}

function sendTabInputMessage(
  tab: TabData,
  e: KeyboardEvent,
  intent: ComposerKeyIntent,
  options?: { requireInputFocus?: boolean },
): boolean {
  if (options?.requireInputFocus && !isTabInputFocused(tab)) {
    return false;
  }

  const inputController = tab.controllers.inputController;
  if (!inputController) {
    return false;
  }

  e.preventDefault();
  // A steer handed in by key is delivered as a steer even when the follow-up mode is queue.
  const deliveryMode = intent === 'steer' ? 'steer' : tab.state.followUpMode;
  void inputController.sendMessage(tab.state.isStreaming || intent === 'steer' ? { deliveryMode } : undefined);
  return true;
}

export function sendTabInputMessageFromExplicitEnterShortcut(
  tab: TabData,
  settings: Pick<ClaudianSettings, 'requireCommandOrControlEnterToSend'>,
  e: KeyboardEvent,
  options?: { requireInputFocus?: boolean },
): boolean {
  if (!isPlatformModifierChord(e)) return false;
  const intent = resolveComposerKeyIntent(e, settings);
  return intent !== null && sendTabInputMessage(tab, e, intent, options);
}

function sendTabInputMessageFromEnterKey(
  tab: TabData,
  settings: Pick<ClaudianSettings, 'requireCommandOrControlEnterToSend'>,
  e: KeyboardEvent,
): boolean {
  const intent = resolveComposerKeyIntent(e, settings);
  return intent !== null && sendTabInputMessage(tab, e, intent);
}

/**
 * Wires up input event handlers for a tab.
 * Call this after controllers are initialized.
 * Stores cleanup functions in dom.eventCleanups for proper memory management.
 */
export function wireTabInputEvents(tab: TabData, plugin: ChatFeatureHost): void {
  const { dom, ui, state, controllers } = tab;
  const inputHistoryController = new InputHistoryController({
    getMessages: () => state.messages,
    getConversationId: () => state.currentConversationId,
  });

  let wasBangBashActive = ui.bangBashModeManager?.isActive() ?? false;
  const syncBangBashSuppression = (): void => {
    const isActive = ui.bangBashModeManager?.isActive() ?? false;
    if (isActive === wasBangBashActive) return;
    wasBangBashActive = isActive;

    ui.slashCommandDropdown?.setEnabled(!isActive);
    if (isActive) {
      ui.fileContextManager?.hideMentionDropdown();
    }
  };

  const keydownHandler = (e: KeyboardEvent) => {
    if (ui.promptEdit) {
      if (ui.fileContextManager?.handleMentionKeydown(e)) return;
      if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        ui.promptEdit.cancel();
        return;
      }
      sendTabInputMessageFromEnterKey(tab, plugin.settings, e);
      return;
    }
    if (ui.bangBashModeManager?.isActive()) {
      ui.bangBashModeManager.handleKeydown(e);
      syncBangBashSuppression();
      return;
    }

    if (ui.promptSuggestion?.handleKeydown(e)) {
      return;
    }

    if (getTabCapabilities(tab, plugin).supportsInstructionMode && ui.instructionModeManager?.handleTriggerKey(e)) {
      return;
    }

    if (ui.bangBashModeManager?.handleTriggerKey(e)) {
      syncBangBashSuppression();
      return;
    }

    if (getTabCapabilities(tab, plugin).supportsInstructionMode && ui.instructionModeManager?.handleKeydown(e)) {
      return;
    }

    if (sendTabInputMessageFromExplicitEnterShortcut(tab, plugin.settings, e)) {
      return;
    }

    if (e.key === 'Escape' && !e.isComposing && tab.controllers.conversationController?.hasBranchPreview) {
      e.preventDefault();
      tab.controllers.conversationController.cancelBranchPreview();
      return;
    }

    if (controllers.inputController?.handleResumeKeydown(e)) {
      return;
    }

    if (ui.slashCommandDropdown?.handleKeydown(e)) {
      return;
    }

    if (ui.fileContextManager?.handleMentionKeydown(e)) {
      return;
    }

    if (inputHistoryController.handleKeydown(e, dom.inputEl)) {
      return;
    }

    // Check !e.isComposing for IME support (Chinese, Japanese, Korean, etc.)
    if (e.key === 'Escape' && !e.isComposing && state.isStreaming) {
      e.preventDefault();
      controllers.inputController?.cancelStreaming({ withdrawUnansweredPrompt: true });
      return;
    }

    if (sendTabInputMessageFromEnterKey(tab, plugin.settings, e)) {
      return;
    }
  };
  const sendButtonHandler = (): void => {
    if (dom.sendButtonEl.disabled || dom.sendButtonEl.getAttribute('aria-disabled') === 'true') return;
    void controllers.inputController?.sendMessage(state.isStreaming ? { deliveryMode: state.followUpMode } : undefined);
  };
  const stopButtonHandler = (): void => {
    controllers.inputController?.cancelStreaming({ withdrawUnansweredPrompt: true });
    updateSendButton(tab);
  };
  const modeHandler = (event: Event): void => {
    if (!state.isStreaming) return;
    event.preventDefault();
    event.stopPropagation();
    const menu = new Menu();
    const supportsSteer = getLiveTabCapabilities(tab).supportsTurnSteer === true;
    for (const mode of ['queue', 'steer'] as const) {
      menu.addItem(item => item.setTitle(t(mode === 'queue' ? 'chat.followUp.queueMode' : 'chat.followUp.steerMode'))
        .setIcon(mode === 'queue' ? 'list-end' : 'corner-down-right')
        .setChecked(state.followUpMode === mode).setDisabled(mode === 'steer' && !supportsSteer)
        .onClick(() => { state.followUpMode = mode; updateSendButton(tab); }));
    }
    const rect = dom.sendButtonEl.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, dom.sendButtonEl.ownerDocument);
  };
  const modeKeyHandler = (event: KeyboardEvent): void => {
    if (!event.isComposing && (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey))) {
      modeHandler(event);
    }
  };
  dom.stopButtonEl.addEventListener('click', stopButtonHandler);
  dom.sendButtonEl.addEventListener('contextmenu', modeHandler);
  dom.sendButtonEl.addEventListener('keydown', modeKeyHandler);
  dom.eventCleanups.push(() => {
    dom.stopButtonEl.removeEventListener('click', stopButtonHandler);
    dom.sendButtonEl.removeEventListener('contextmenu', modeHandler);
    dom.sendButtonEl.removeEventListener('keydown', modeKeyHandler);
  });
  dom.sendButtonEl.addEventListener('click', sendButtonHandler);
  dom.eventCleanups.push(() => dom.sendButtonEl.removeEventListener('click', sendButtonHandler));
  dom.inputEl.addEventListener('keydown', keydownHandler);
  dom.eventCleanups.push(() => dom.inputEl.removeEventListener('keydown', keydownHandler));

  const inputHandler = () => {
    inputHistoryController.handleInput();
    ui.promptSuggestion?.clear();
    commitProvisionalTab(tab);
    if (!ui.bangBashModeManager?.isActive()) {
      ui.fileContextManager?.handleInputChange();
    }
    ui.instructionModeManager?.handleInputChange();
    ui.bangBashModeManager?.handleInputChange();
    syncBangBashSuppression();
    updateSendButton(tab);
  };
  dom.inputEl.addEventListener('input', inputHandler);
  dom.eventCleanups.push(() => dom.inputEl.removeEventListener('input', inputHandler));
  updateSendButton(tab);

  // Scroll listener for auto-scroll control (tracks position always, not just during streaming)
  const SCROLL_THRESHOLD = 20; // pixels from bottom to consider "at bottom"
  let isPointerHeld = false;
  let lastScrollTop = dom.messagesEl.scrollTop;

  const isAutoScrollAllowed = (): boolean => plugin.settings.enableAutoScroll ?? true;

  const isScrollbarPress = (event: PointerEvent): boolean => {
    if (event.target !== dom.messagesEl) return false;
    const scrollbarWidth = dom.messagesEl.offsetWidth - dom.messagesEl.clientWidth;
    if (!Number.isFinite(scrollbarWidth)
      || scrollbarWidth <= 0
      || dom.messagesEl.scrollHeight <= dom.messagesEl.clientHeight) return false;
    const bounds = dom.messagesEl.getBoundingClientRect();
    const pointerX = event.clientX - bounds.left;
    const direction = dom.messagesEl.ownerDocument.defaultView
      ?.getComputedStyle?.(dom.messagesEl).direction;
    return direction === 'rtl'
      ? pointerX <= scrollbarWidth
      : pointerX >= bounds.width - scrollbarWidth;
  };

  const scrollHandler = () => {
    if (!isAutoScrollAllowed()) {
      state.autoScrollEnabled = false;
      state.navigationScrollIntent = null;
      return;
    }

    if (state.navigationScrollIntent !== null) return;

    const { scrollTop, scrollHeight, clientHeight } = dom.messagesEl;
    const isAtBottom = scrollHeight - scrollTop - clientHeight <= SCROLL_THRESHOLD;
    const movedDown = scrollTop > lastScrollTop;
    lastScrollTop = scrollTop;

    if (!isAtBottom) {
      // Layout changes also emit scroll events; only active pointer selection scrolls pause following.
      if (isPointerHeld) {
        state.autoScrollEnabled = false;
      }
    } else if (!state.autoScrollEnabled && movedDown && !isPointerHeld) {
      clearPromptScroll(dom.messagesEl);
      // Resume before the next stream update can move the bottom again.
      state.autoScrollEnabled = true;
    }
  };
  const userScrollIntentHandler = (event: Event): void => {
    // Keep independently scrolling regions separate, but honor input that
    // reaches the transcript when a nested region is already at its boundary.
    if (isNestedScrollEvent(event, dom.messagesEl)) return;
    if (event.type === 'pointerdown') {
      const pointerEvent = event as PointerEvent;
      // Scrollbar presses and middle-button autoscroll scroll without further input events.
      if (pointerEvent.button !== 1 && !isScrollbarPress(pointerEvent)) {
        // A held press can drag-select past the edge, which also scrolls the transcript.
        isPointerHeld = true;
        return;
      }
    }
    if (event.type === 'keydown') {
      const keyboardEvent = event as KeyboardEvent;
      const settings = plugin.settings.keyboardNavigation;
      const key = keyboardEvent.key.toLowerCase();
      const hasControlModifier = keyboardEvent.ctrlKey || keyboardEvent.metaKey;
      const isConfiguredScrollKey = !hasControlModifier
        && !keyboardEvent.altKey
        && !keyboardEvent.shiftKey && (
        key === settings.scrollUpKey.toLowerCase()
        || key === settings.scrollDownKey.toLowerCase()
      );
      const target = keyboardEvent.target as HTMLElement | null;
      const targetTag = target?.tagName;
      const isTextEntryTarget = targetTag === 'INPUT'
        || targetTag === 'SELECT'
        || targetTag === 'TEXTAREA'
        || target?.isContentEditable === true;
      const isActivatableTarget = targetTag === 'A'
        || targetTag === 'BUTTON'
        || targetTag === 'SUMMARY'
        || target?.getAttribute?.('role') === 'button';
      const isNativeBoundaryScrollKey = !keyboardEvent.altKey
        && !keyboardEvent.shiftKey
        && (key === 'end' || key === 'home')
        && !isTextEntryTarget;
      const isNativePageScrollKey = !hasControlModifier
        && !keyboardEvent.altKey
        && !keyboardEvent.shiftKey
        && (key === 'pagedown' || key === 'pageup')
        && !isTextEntryTarget;
      const isNativeArrowScrollKey = !keyboardEvent.altKey
        && !keyboardEvent.shiftKey
        && (key === 'arrowdown' || key === 'arrowup')
        && !isTextEntryTarget
        && !isActivatableTarget;
      const isNativeSpaceScrollKey = key === ' '
        && !hasControlModifier
        && !keyboardEvent.altKey
        && !isTextEntryTarget
        && !isActivatableTarget;
      if (
        !isConfiguredScrollKey
        && !isNativeBoundaryScrollKey
        && !isNativePageScrollKey
        && !isNativeArrowScrollKey
        && !isNativeSpaceScrollKey
      ) {
        return;
      }
    }
    state.navigationScrollIntent = null;
    lastScrollTop = dom.messagesEl.scrollTop;
    state.autoScrollEnabled = false;
  };
  const userScrollIntentEvents = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
  for (const eventName of userScrollIntentEvents) {
    dom.messagesEl.addEventListener(eventName, userScrollIntentHandler, { passive: true });
  }
  const pointerDocument = dom.messagesEl.ownerDocument;
  const pointerReleaseEvents = ['pointerup', 'pointercancel'] as const;
  const pointerReleaseHandler = (): void => {
    isPointerHeld = false;
  };
  for (const eventName of pointerReleaseEvents) {
    pointerDocument.addEventListener(eventName, pointerReleaseHandler, { capture: true, passive: true });
  }
  dom.messagesEl.addEventListener('scroll', scrollHandler, { passive: true });
  dom.eventCleanups.push(() => {
    dom.messagesEl.removeEventListener('scroll', scrollHandler);
    for (const eventName of userScrollIntentEvents) {
      dom.messagesEl.removeEventListener(eventName, userScrollIntentHandler);
    }
    for (const eventName of pointerReleaseEvents) {
      pointerDocument.removeEventListener(eventName, pointerReleaseHandler, { capture: true });
    }
  });
}
