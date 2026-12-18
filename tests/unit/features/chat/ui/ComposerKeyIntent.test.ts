import { Platform } from 'obsidian';

import { composerSteerShortcut, resolveComposerKeyIntent } from '@/features/chat/ui/ComposerKeyIntent';

function enter(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { isComposing: false, key: 'Enter', shiftKey: false, ...overrides } as KeyboardEvent;
}

describe('resolveComposerKeyIntent', () => {
  beforeEach(() => { (Platform as { isMacOS: boolean }).isMacOS = true; });

  it('sends on Enter and steers on the platform chord when Enter sends', () => {
    const settings = { requireCommandOrControlEnterToSend: false };

    expect(resolveComposerKeyIntent(enter(), settings)).toBe('send');
    expect(resolveComposerKeyIntent(enter({ metaKey: true }), settings)).toBe('steer');
    expect(resolveComposerKeyIntent(enter({ shiftKey: true }), settings)).toBeNull();
    expect(resolveComposerKeyIntent(enter({ altKey: true }), settings)).toBeNull();
    expect(resolveComposerKeyIntent(enter({ ctrlKey: true }), settings)).toBeNull();
    expect(resolveComposerKeyIntent(enter({ metaKey: true, shiftKey: true }), settings)).toBeNull();
  });

  it('sends on the platform chord and steers with Shift held when the chord is required to send', () => {
    const settings = { requireCommandOrControlEnterToSend: true };

    expect(resolveComposerKeyIntent(enter(), settings)).toBeNull();
    expect(resolveComposerKeyIntent(enter({ metaKey: true }), settings)).toBe('send');
    expect(resolveComposerKeyIntent(enter({ metaKey: true, shiftKey: true }), settings)).toBe('steer');
  });

  it('leaves a composition or another key to the editor', () => {
    const settings = { requireCommandOrControlEnterToSend: false };

    expect(resolveComposerKeyIntent(enter({ isComposing: true }), settings)).toBeNull();
    expect(resolveComposerKeyIntent(enter({ key: 'Tab' }), settings)).toBeNull();
  });
});

describe('composerSteerShortcut', () => {
  it('names the chord for the active send-key mode on macOS', () => {
    (Platform as { isMacOS: boolean }).isMacOS = true;

    expect(composerSteerShortcut({ requireCommandOrControlEnterToSend: false }))
      .toEqual({ ariaKeyShortcuts: 'Meta+Enter', label: '⌘↵' });
    expect(composerSteerShortcut({ requireCommandOrControlEnterToSend: true }))
      .toEqual({ ariaKeyShortcuts: 'Meta+Shift+Enter', label: '⇧⌘↵' });
  });

  it('names the chord for the active send-key mode elsewhere', () => {
    (Platform as { isMacOS: boolean }).isMacOS = false;

    expect(composerSteerShortcut({ requireCommandOrControlEnterToSend: false }))
      .toEqual({ ariaKeyShortcuts: 'Control+Enter', label: 'Ctrl+Enter' });
    expect(composerSteerShortcut({ requireCommandOrControlEnterToSend: true }))
      .toEqual({ ariaKeyShortcuts: 'Control+Shift+Enter', label: 'Ctrl+Shift+Enter' });
  });
});
