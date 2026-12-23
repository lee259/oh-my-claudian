/**
 * @jest-environment jsdom
 */
import { Scope } from 'obsidian';

import { ZenNewChatDrag } from '@/features/chat/zen/ZenNewChatDrag';

function installObsidianDomHelpers(): void {
  const proto = HTMLElement.prototype as HTMLElement & {
    createDiv?: (opts?: { cls?: string; attr?: Record<string, string> }) => HTMLDivElement;
    createSpan?: (opts?: { cls?: string; text?: string }) => HTMLSpanElement;
  };
  if (!proto.createDiv) {
    proto.createDiv = function (opts?: { cls?: string; attr?: Record<string, string> }) {
      const div = this.ownerDocument.createElement('div');
      if (opts?.cls) div.className = opts.cls;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) div.setAttribute(k, v);
      }
      this.appendChild(div);
      return div;
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (opts?: { cls?: string; text?: string }) {
      const span = this.ownerDocument.createElement('span');
      if (opts?.cls) span.className = opts.cls;
      if (opts?.text !== undefined) span.textContent = opts.text;
      this.appendChild(span);
      return span;
    };
  }
}

function pointerEvent(type: string, init: { pointerId?: number; button?: number; clientX?: number; clientY?: number } = {}): PointerEvent {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  }) as PointerEvent;
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  return event;
}

describe('ZenNewChatDrag', () => {
  beforeAll(() => {
    installObsidianDomHelpers();
  });

  afterEach(() => {
    document.body.replaceChildren();
  });

  function setup(options: { canDrag?: () => boolean } = {}) {
    const rootEl = document.createElement('div');
    const lineEl = document.createElement('button');
    const composerFrameEl = document.createElement('div');
    rootEl.append(lineEl, composerFrameEl);
    document.body.appendChild(rootEl);

    rootEl.getBoundingClientRect = () => ({
      left: 100, top: 200, right: 500, bottom: 320, width: 400, height: 120, x: 100, y: 200, toJSON: () => ({}),
    });
    composerFrameEl.getBoundingClientRect = () => ({
      left: 100, top: 250, right: 500, bottom: 310, width: 400, height: 60, x: 100, y: 250, toJSON: () => ({}),
    });

    const onDrop = jest.fn();
    const keymap = { pushScope: jest.fn(), popScope: jest.fn() };
    const drag = new ZenNewChatDrag(
      {
        rootEl,
        lineEl,
        getPreviewText: () => 'Latest assistant reply',
        getComposerFrame: () => composerFrameEl,
      },
      {
        keymap,
        parentScope: new Scope(),
        canDrag: options.canDrag ?? (() => true),
        onDrop,
      },
    );
    return { rootEl, lineEl, composerFrameEl, onDrop, keymap, drag };
  }

  it('starts a new conversation when dragged far enough into the composer and suppresses the release click', () => {
    const { rootEl, lineEl, composerFrameEl, onDrop, keymap, drag } = setup();
    const clickSpy = jest.fn();
    lineEl.addEventListener('click', clickSpy);

    lineEl.dispatchEvent(pointerEvent('pointerdown', { clientX: 200, clientY: 220 }));
    document.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 228 }));
    expect(rootEl.classList.contains('claudian-zen--new-chat-drag')).toBe(true);
    expect(rootEl.querySelector('.claudian-zen-new-chat-card-text')?.textContent).toBe('Latest assistant reply');
    expect(composerFrameEl.querySelector('.claudian-zen-new-chat-drop')).not.toBeNull();
    expect(keymap.pushScope).toHaveBeenCalledTimes(1);

    document.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 270 }));
    expect(composerFrameEl.querySelector('.claudian-zen-new-chat-drop--active')).not.toBeNull();

    document.dispatchEvent(pointerEvent('pointerup', { clientX: 200, clientY: 270 }));
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(keymap.popScope).toHaveBeenCalledTimes(1);
    expect(rootEl.classList.contains('claudian-zen--new-chat-drag')).toBe(false);
    expect(composerFrameEl.querySelector('.claudian-zen-new-chat-drop')).toBeNull();

    // Browser click synthesized after pointerup must not toggle the history drawer.
    lineEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    expect(clickSpy).not.toHaveBeenCalled();

    // Subsequent ordinary click works normally.
    lineEl.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
    expect(clickSpy).toHaveBeenCalledTimes(1);

    drag.destroy();
  });

  it('does not start a new conversation when released outside the composer or before arming', () => {
    const { lineEl, onDrop, drag } = setup();

    lineEl.dispatchEvent(pointerEvent('pointerdown', { clientX: 200, clientY: 245 }));
    document.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 255 }));
    document.dispatchEvent(pointerEvent('pointerup', { clientX: 200, clientY: 255 }));
    expect(onDrop).not.toHaveBeenCalled();

    lineEl.dispatchEvent(pointerEvent('pointerdown', { clientX: 200, clientY: 220 }));
    document.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 160 }));
    document.dispatchEvent(pointerEvent('pointerup', { clientX: 200, clientY: 160 }));
    expect(onDrop).not.toHaveBeenCalled();

    drag.destroy();
  });

  it('ignores pointer drags when canDrag returns false and cancels cleanly on Escape', () => {
    let allowed = false;
    const { rootEl, lineEl, onDrop, drag } = setup({ canDrag: () => allowed });

    lineEl.dispatchEvent(pointerEvent('pointerdown', { clientX: 200, clientY: 220 }));
    document.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 270 }));
    expect(rootEl.classList.contains('claudian-zen--new-chat-drag')).toBe(false);

    allowed = true;
    lineEl.dispatchEvent(pointerEvent('pointerdown', { clientX: 200, clientY: 220 }));
    document.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 270 }));
    expect(rootEl.classList.contains('claudian-zen--new-chat-drag')).toBe(true);

    expect(drag.cancel()).toBe(true);
    expect(rootEl.classList.contains('claudian-zen--new-chat-drag')).toBe(false);
    document.dispatchEvent(pointerEvent('pointerup', { clientX: 200, clientY: 270 }));
    expect(onDrop).not.toHaveBeenCalled();

    drag.destroy();
  });
});
