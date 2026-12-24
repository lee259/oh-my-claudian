import { t } from '@/i18n/i18n';

export type TurnNotificationKind = 'attention' | 'completed';

export interface TurnNotificationOptions {
  readonly enabled: boolean;
  readonly kind: TurnNotificationKind;
  readonly conversationTitle?: string;
  readonly durationMs?: number;
  readonly ownerDocument: Document;
}

/** Minimum turn duration before emitting a completion chime so quick replies stay quiet. */
export const MIN_COMPLETION_NOTIFICATION_MS = 5_000;

function isDocumentUnfocused(doc: Document): boolean {
  if (doc.visibilityState === 'hidden') return true;
  if (typeof doc.hasFocus === 'function') return !doc.hasFocus();
  return false;
}

function playSoftChime(win: Window, kind: TurnNotificationKind): void {
  const AudioCtx = (win as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  }).AudioContext ?? (win as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (typeof AudioCtx !== 'function') return;

  try {
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = kind === 'attention' ? [587.33, 880] : [523.25];
    notes.forEach((freq, index) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = now + index * 0.11;
      const end = start + 0.18;
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.06, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(end + 0.01);
    });
    const closeDelayMs = notes.length * 120 + 260;
    win.setTimeout(() => { void ctx.close().catch(() => {}); }, closeDelayMs);
  } catch {
    // Ignore audio initialization failures (e.g., autoplay policy or headless host).
  }
}

function showDesktopNotification(win: Window, kind: TurnNotificationKind, conversationTitle?: string): void {
  const NotificationCtor = (win as unknown as { Notification?: typeof Notification }).Notification;
  if (typeof NotificationCtor !== 'function' || NotificationCtor.permission !== 'granted') return;

  try {
    const body = kind === 'attention'
      ? t('chat.notifications.needsInput')
      : t('chat.notifications.replyReady');
    const title = conversationTitle?.trim()
      ? `Oh My Claudian · ${conversationTitle.trim()}`
      : 'Oh My Claudian';
    const notification = new NotificationCtor(title, { body, silent: true });
    notification.onclick = () => {
      win.focus?.();
      notification.close();
    };
  } catch {
    // Ignore desktop notification failures in restricted hosts.
  }
}

/**
 * Emits a subtle chime and optional desktop notification only when Obsidian is unfocused,
 * helping users notice pending approvals or finished long turns without interrupting active work.
 */
export function notifyUnfocusedTurnEvent(options: TurnNotificationOptions): boolean {
  if (!options.enabled) return false;
  if (!isDocumentUnfocused(options.ownerDocument)) return false;
  if (
    options.kind === 'completed'
    && typeof options.durationMs === 'number'
    && options.durationMs < MIN_COMPLETION_NOTIFICATION_MS
  ) {
    return false;
  }

  const win = options.ownerDocument.defaultView;
  if (!win) return false;

  playSoftChime(win, options.kind);
  showDesktopNotification(win, options.kind, options.conversationTitle);
  return true;
}

/** Best-effort request for desktop Notification permission when the user opts into alerts. */
export function requestDesktopNotificationPermission(win: Window | null | undefined): void {
  const NotificationCtor = (win as unknown as { Notification?: typeof Notification } | null | undefined)?.Notification;
  if (typeof NotificationCtor !== 'function' || NotificationCtor.permission !== 'default') return;
  try {
    void NotificationCtor.requestPermission?.();
  } catch {
    // Ignore permission prompt failures.
  }
}
