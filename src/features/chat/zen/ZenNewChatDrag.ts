import { type Keymap, Scope, setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';

const DRAGGING_CLASS = 'claudian-zen--new-chat-drag';
const CARD_CLASS = 'claudian-zen-new-chat-card';
const DROP_CLASS = 'claudian-zen-new-chat-drop';
const CARD_X_PROPERTY = '--claudian-zen-card-x';
const CARD_Y_PROPERTY = '--claudian-zen-card-y';
// Shorter travel is a click on the line.
const LIFT_DISTANCE = 5;
// The composer sits directly below the line, so a drop counts only after deliberate travel.
const ARM_DISTANCE = 20;

interface Press {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
}

interface Drag extends Press {
  readonly phase: 'dragging';
  readonly cardEl: HTMLElement;
  /** Covers the composer and names the action for the whole drag. */
  readonly dropEl: HTMLElement;
  readonly composerFrameEl: HTMLElement;
  readonly scope: Scope;
  armed: boolean;
  overComposer: boolean;
}

export interface ZenNewChatDragElements {
  readonly rootEl: HTMLElement;
  /** The preview disclosure line: a click opens the transcript, a drag lifts it. */
  readonly lineEl: HTMLElement;
  getPreviewText(): string;
  /** Holds the composer capsule, which takes the drop. */
  getComposerFrame(): HTMLElement | null;
}

export interface ZenNewChatDragOptions {
  readonly keymap: Pick<Keymap, 'pushScope' | 'popScope'> | null;
  readonly parentScope: Scope;
  canDrag(): boolean;
  onDrop(): void;
}

/**
 * Dragging the Zen preview line lifts it as a card, and dropping it into the composer starts a new conversation.
 * It is a pointer shortcut; keyboard users keep `/new` and the command palette.
 */
export class ZenNewChatDrag {
  #state:
    | { readonly phase: 'idle' | 'destroyed' }
    /** A drag ended; the click the browser may send for its release must not toggle the transcript. */
    | { readonly phase: 'released' }
    | ({ readonly phase: 'pressed' } & Press)
    | Drag = { phase: 'idle' };

  constructor(
    private readonly elements: ZenNewChatDragElements,
    private readonly options: ZenNewChatDragOptions,
  ) {
    const { lineEl } = elements;
    lineEl.addEventListener('pointerdown', this.#handlePointerDown);
    lineEl.addEventListener('click', this.#handleClick, true);
  }

  /** Puts the line back without starting a conversation. Returns true if a drag was active. */
  cancel(): boolean {
    const { phase } = this.#state;
    if (phase === 'pressed' || phase === 'dragging') {
      this.#end();
      return phase === 'dragging';
    }
    return false;
  }

  destroy(): void {
    this.cancel();
    this.#state = { phase: 'destroyed' };
    const { lineEl } = this.elements;
    lineEl.removeEventListener('pointerdown', this.#handlePointerDown);
    lineEl.removeEventListener('click', this.#handleClick, true);
  }

  readonly #handlePointerDown = (event: PointerEvent): void => {
    if (event.button !== 0 || (this.#state.phase !== 'idle' && this.#state.phase !== 'released')) return;
    if (!this.options.canDrag()) return;
    this.#state = {
      phase: 'pressed',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
    const doc = this.elements.lineEl.ownerDocument;
    doc.addEventListener('pointermove', this.#handlePointerMove);
    doc.addEventListener('pointerup', this.#handlePointerUp);
    doc.addEventListener('pointercancel', this.#handlePointerCancel);
  };

  readonly #handlePointerMove = (event: PointerEvent): void => {
    if (this.#state.phase !== 'pressed' && this.#state.phase !== 'dragging') return;
    if (event.pointerId !== this.#state.pointerId) return;
    if (this.#state.phase === 'pressed') {
      if (travel(this.#state, event) < LIFT_DISTANCE) return;
      if (!this.#lift(this.#state)) {
        this.#end();
        return;
      }
    }
    if (this.#state.phase === 'dragging') this.#follow(this.#state, event);
  };

  readonly #handlePointerUp = (event: PointerEvent): void => {
    const state = this.#state;
    if ((state.phase !== 'pressed' && state.phase !== 'dragging') || event.pointerId !== state.pointerId) return;
    // The composer can resize under a still pointer, such as when a queued follow-up starts.
    if (state.phase === 'dragging') this.#follow(state, event);
    this.#end();
    if (state.phase === 'dragging' && state.overComposer) this.options.onDrop();
  };

  readonly #handlePointerCancel = (event: PointerEvent): void => {
    if ('pointerId' in this.#state && event.pointerId === this.#state.pointerId) this.cancel();
  };

  readonly #handleClick = (event: MouseEvent): void => {
    if (this.#state.phase !== 'released') return;
    this.#state = { phase: 'idle' };
    // Keyboard activation reports no click count and is never a drag's release.
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  #lift({ pointerId, startX, startY }: Press): boolean {
    const { rootEl, lineEl } = this.elements;
    const composerFrameEl = this.elements.getComposerFrame();
    if (!composerFrameEl) return false;
    // Keep receiving moves and the release when the pointer crosses an embedded frame.
    if (typeof lineEl.setPointerCapture === 'function') {
      try {
        lineEl.setPointerCapture(pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active pointer id.
      }
    }
    const cardEl = rootEl.createDiv({ cls: CARD_CLASS, attr: { 'aria-hidden': 'true' } });
    cardEl.createSpan({ cls: `${CARD_CLASS}-text`, text: this.elements.getPreviewText() });
    const dropEl = composerFrameEl.createDiv({ cls: DROP_CLASS, attr: { 'aria-hidden': 'true' } });
    setIcon(dropEl.createSpan({ cls: `${DROP_CLASS}-icon` }), 'square-pen');
    dropEl.createSpan({ text: t('chat.home.newConversation') });
    rootEl.classList.add(DRAGGING_CLASS);
    // The view's Escape would stop a running turn; capture Escape to cancel the drag instead.
    const scope = new Scope(this.options.parentScope);
    scope.register([], 'Escape', () => {
      this.cancel();
      return false;
    });
    this.options.keymap?.pushScope(scope);
    this.#state = {
      phase: 'dragging',
      pointerId,
      startX,
      startY,
      cardEl,
      dropEl,
      composerFrameEl,
      scope,
      armed: false,
      overComposer: false,
    };
    return true;
  }

  #follow(drag: Drag, event: PointerEvent): void {
    const { cardEl, dropEl, composerFrameEl } = drag;
    const rootRect = this.elements.rootEl.getBoundingClientRect();
    cardEl.style.setProperty(CARD_X_PROPERTY, `${Math.round(event.clientX - rootRect.left)}px`);
    cardEl.style.setProperty(CARD_Y_PROPERTY, `${Math.round(event.clientY - rootRect.top)}px`);
    drag.armed ||= travel(drag, event) >= ARM_DISTANCE;
    const rect = composerFrameEl.getBoundingClientRect();
    drag.overComposer = drag.armed
      && event.clientX >= rect.left && event.clientX <= rect.right
      && event.clientY >= rect.top && event.clientY <= rect.bottom;
    cardEl.classList.toggle(`${CARD_CLASS}--over`, drag.overComposer);
    dropEl.classList.toggle(`${DROP_CLASS}--active`, drag.overComposer);
  }

  #end(): void {
    const state = this.#state;
    const doc = this.elements.lineEl.ownerDocument;
    doc.removeEventListener('pointermove', this.#handlePointerMove);
    doc.removeEventListener('pointerup', this.#handlePointerUp);
    doc.removeEventListener('pointercancel', this.#handlePointerCancel);
    this.#state = { phase: state.phase === 'dragging' ? 'released' : 'idle' };
    if (state.phase !== 'dragging') return;
    this.options.keymap?.popScope(state.scope);
    state.cardEl.remove();
    state.dropEl.remove();
    this.elements.rootEl.classList.remove(DRAGGING_CLASS);
  }
}

function travel(press: Press, event: PointerEvent): number {
  return Math.hypot(event.clientX - press.startX, event.clientY - press.startY);
}
