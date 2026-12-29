import { Menu, Notice, setIcon } from 'obsidian';

import type { ChatRewindMode } from '../../../core/execution';
import { type ProviderCapabilities } from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { getOrCreateMessageActionRow } from './MessageActionRow';
import { runRendererAction } from './runRendererAction';

export class MessageActions {
  constructor(
    private readonly getCapabilities: () => ProviderCapabilities,
    private readonly rewindCallback?: (messageId: string, mode?: ChatRewindMode) => Promise<boolean | void>,
    private readonly forkCallback?: (messageId: string) => Promise<void>,
  ) {}

  addUserCopyButton(msgEl: HTMLElement, content: string): void {
    const toolbar = getOrCreateMessageActionRow(msgEl);
    const copyBtn = toolbar.createEl('button', {
      cls: 'claudian-user-msg-copy-btn',
      attr: { type: 'button' },
    });
    setIcon(copyBtn, 'copy');
    copyBtn.setAttribute('aria-label', t('chat.rendering.copyMessage'));

    let feedbackTimeout: { owner: Window; id: number } | null = null;

    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      runRendererAction(async () => {
        const owner = copyBtn.ownerDocument.defaultView ?? window;
        try {
          await owner.navigator.clipboard.writeText(content);
        } catch {
          return;
        }
        if (feedbackTimeout) feedbackTimeout.owner.clearTimeout(feedbackTimeout.id);
        copyBtn.empty();
        copyBtn.setText(t('chat.rendering.copied'));
        copyBtn.setAttribute('aria-label', t('chat.rendering.copied'));
        copyBtn.classList.add('copied');
        feedbackTimeout = { owner, id: owner.setTimeout(() => {
          copyBtn.empty();
          setIcon(copyBtn, 'copy');
          copyBtn.setAttribute('aria-label', t('chat.rendering.copyMessage'));
          copyBtn.classList.remove('copied');
          feedbackTimeout = null;
        }, 1500) };
      });
    });
  }

  addRewindButton(msgEl: HTMLElement, messageId: string): void {
    if (!this.getCapabilities().supportsRewind) return;
    const toolbar = getOrCreateMessageActionRow(msgEl);
    const btn = toolbar.createEl('button', {
      cls: 'claudian-message-rewind-btn',
      attr: { type: 'button' },
    });
    if (toolbar.firstChild !== btn) toolbar.insertBefore(btn, toolbar.firstChild);
    setIcon(btn, 'rotate-ccw');
    btn.setAttribute('aria-label', t('chat.rewind.ariaLabel'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this.getCapabilities().rewindConversationOnly) {
        this.requestRewind(messageId, 'conversation');
      } else {
        this.showRewindMenu(e, messageId, btn);
      }
    });
  }

  private showRewindMenu(
    event: MouseEvent,
    messageId: string,
    anchor: HTMLButtonElement,
  ): void {
    const menu = new Menu();
    this.addRewindMenuItem(menu, messageId, 'conversation');
    this.addRewindMenuItem(menu, messageId, 'code-and-conversation');
    // Keyboard activation has no pointer coordinates; anchor the menu to the
    // button rect instead so the menu is reachable without a mouse.
    if (event.detail > 0) {
      menu.showAtMouseEvent(event);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, anchor.ownerDocument);
  }

  private addRewindMenuItem(menu: Menu, messageId: string, mode: ChatRewindMode): void {
    menu.addItem((item) => {
      item
        .setTitle(
          mode === 'conversation'
            ? t('chat.rewind.menuConversationOnly')
            : t('chat.rewind.menuCodeAndConversation')
        )
        .setIcon(mode === 'conversation' ? 'message-square' : 'rotate-ccw')
        .onClick(() => this.requestRewind(messageId, mode));
    });
  }

  private requestRewind(messageId: string, mode: ChatRewindMode): void {
    runRendererAction(async () => {
      try {
        await this.rewindCallback?.(messageId, mode);
      } catch (err) {
        new Notice(t('chat.rewind.failed', { error: err instanceof Error ? err.message : 'Unknown error' }));
      }
    });
  }

  addForkButton(msgEl: HTMLElement, messageId: string): void {
    if (!this.getCapabilities().supportsFork) return;
    const toolbar = getOrCreateMessageActionRow(msgEl);
    const btn = toolbar.createEl('button', {
      cls: 'claudian-message-fork-btn',
      attr: { type: 'button' },
    });
    if (toolbar.firstChild !== btn) toolbar.insertBefore(btn, toolbar.firstChild);
    setIcon(btn, 'git-fork');
    btn.setAttribute('aria-label', t('chat.fork.ariaLabel'));
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      runRendererAction(async () => {
        try {
          await this.forkCallback?.(messageId);
        } catch (err) {
          new Notice(t('chat.fork.failed', { error: err instanceof Error ? err.message : 'Unknown error' }));
        }
      });
    });
  }
}
