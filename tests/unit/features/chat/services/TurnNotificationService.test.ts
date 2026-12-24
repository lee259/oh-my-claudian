/** @jest-environment jsdom */

import {
  MIN_COMPLETION_NOTIFICATION_MS,
  notifyUnfocusedTurnEvent,
} from '@/features/chat/services/TurnNotificationService';

describe('TurnNotificationService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(window, 'AudioContext');
    Reflect.deleteProperty(window, 'Notification');
  });

  function mockUnfocused(unfocused: boolean): void {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: unfocused ? 'hidden' : 'visible',
    });
    jest.spyOn(document, 'hasFocus').mockReturnValue(!unfocused);
  }

  it('does nothing when disabled or when the window is focused', () => {
    mockUnfocused(true);
    expect(notifyUnfocusedTurnEvent({
      enabled: false,
      kind: 'attention',
      ownerDocument: document,
    })).toBe(false);

    mockUnfocused(false);
    expect(notifyUnfocusedTurnEvent({
      enabled: true,
      kind: 'attention',
      ownerDocument: document,
    })).toBe(false);
  });

  it('suppresses completion alerts for short turns and fires for long turns while unfocused', () => {
    mockUnfocused(true);
    const NotificationMock = jest.fn(() => ({ close: jest.fn(), onclick: null }));
    Object.defineProperty(NotificationMock, 'permission', { value: 'granted' });
    Object.defineProperty(window, 'Notification', { configurable: true, value: NotificationMock });

    expect(notifyUnfocusedTurnEvent({
      enabled: true,
      kind: 'completed',
      durationMs: MIN_COMPLETION_NOTIFICATION_MS - 1,
      ownerDocument: document,
    })).toBe(false);
    expect(NotificationMock).not.toHaveBeenCalled();

    expect(notifyUnfocusedTurnEvent({
      enabled: true,
      kind: 'completed',
      conversationTitle: 'Refactor plan',
      durationMs: MIN_COMPLETION_NOTIFICATION_MS,
      ownerDocument: document,
    })).toBe(true);
    expect(NotificationMock).toHaveBeenCalledWith(
      'Oh My Claudian · Refactor plan',
      expect.objectContaining({ body: 'Reply ready', silent: true }),
    );
  });

  it('plays a two-note chime and sends an attention notification immediately when unfocused', () => {
    mockUnfocused(true);
    const start = jest.fn();
    const stop = jest.fn();
    const close = jest.fn().mockResolvedValue(undefined);
    const AudioContextMock = jest.fn(() => ({
      currentTime: 0,
      destination: {},
      close,
      createOscillator: () => ({
        type: 'sine',
        frequency: { setValueAtTime: jest.fn() },
        connect: jest.fn(),
        start,
        stop,
      }),
      createGain: () => ({
        gain: {
          setValueAtTime: jest.fn(),
          exponentialRampToValueAtTime: jest.fn(),
        },
        connect: jest.fn(),
      }),
    }));
    Object.defineProperty(window, 'AudioContext', { configurable: true, value: AudioContextMock });

    expect(notifyUnfocusedTurnEvent({
      enabled: true,
      kind: 'attention',
      ownerDocument: document,
    })).toBe(true);
    expect(AudioContextMock).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(2);
  });
});
