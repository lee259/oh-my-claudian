/** @jest-environment jsdom */
import { getByRole } from '@testing-library/dom';
import type { App, WorkspaceLeaf } from 'obsidian';
import { act } from 'preact/test-utils';

import { BackgroundTasksControl } from '@/features/chat/ui/BackgroundTasksControl';
import { ZenModeController, type ZenModeSource } from '@/features/chat/zen/ZenModeController';

function fixture() {
  const workspaceEl = document.body.appendChild(document.createElement('div'));
  const center = workspaceEl.appendChild(document.createElement('div'));
  center.className = 'workspace-split mod-root';
  const sidebar = { collapsed: false };
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const leaf = { getRoot: () => sidebar } as unknown as WorkspaceLeaf;
  const app = {
    workspace: {
      containerEl: workspaceEl,
      rightSplit: sidebar,
      leftSplit: {},
      getLeavesOfType: () => [leaf],
      onLayoutReady: (fn: () => void) => fn(),
      on: (event: string, fn: (...args: unknown[]) => void) => { listeners.set(event, fn); return { event }; },
      offref: jest.fn(),
    },
    keymap: { pushScope: jest.fn(), popScope: jest.fn() },
  } as unknown as App;
  const parent = document.body.appendChild(document.createElement('div'));
  const surface = parent.appendChild(document.createElement('div'));
  const input = surface.appendChild(document.createElement('textarea'));
  input.value = 'Keep my draft';
  const picker = surface.appendChild(document.createElement('div'));
  const source: ZenModeSource = {
    leaf, surface,
    conversationPicker: {
      element: picker,
      toggle: () => { picker.classList.toggle('visible'); },
      close: () => { picker.classList.remove('visible'); },
    },
    focusInput: () => input.focus(),
    getPreview: () => ({ text: 'Working', hasMessages: true, working: true, requiresAction: false }),
  };
  let enabled = true;
  const saveHeight = jest.fn();
  const controller = new ZenModeController({ app, getHeight: () => 200, saveHeight, isEnabled: () => enabled, getPosition: () => null, savePosition: jest.fn() });
  controller.start();
  const release = controller.register(source);
  return { controller, saveHeight, release, source, parent, input, picker, center, sidebar, app, listeners, disable: () => { enabled = false; controller.refresh(); } };
}

afterEach(() => { document.body.replaceChildren(); });

it('moves the same live surface on sidebar collapse and restores its draft when reopened', () => {
  const f = fixture();
  expect(f.source.surface.parentElement).toBe(f.parent);
  f.sidebar.collapsed = true;
  f.controller.refresh();
  expect(f.center.contains(f.input)).toBe(true);
  expect(f.input.value).toBe('Keep my draft');
  f.sidebar.collapsed = false;
  f.controller.refresh();
  expect(f.source.surface.parentElement).toBe(f.parent);
  expect(f.parent.querySelector('textarea')).toBe(f.input);
  expect(f.center.querySelector('.claudian-zen')).toBeNull();
  f.controller.dispose();
});

it('shows bounded live activity and expands for an interaction without replacing the input', () => {
  const f = fixture();
  let requiresAction = false;
  f.source.getPreview = () => ({ text: requiresAction ? 'Approval needed' : 'Reading note', hasMessages: true, working: true, requiresAction });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const toggle = f.center.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!;
  expect(getByRole(f.center, 'button', { name: /reading note.*switch conversation/i })).toBeDefined();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  toggle.click();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  toggle.click();
  requiresAction = true;
  f.controller.refresh();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(f.center.querySelector('textarea')).toBe(f.input);
  f.disable();
  expect(f.source.surface.parentElement).toBe(f.parent);
  f.controller.dispose();
});

it('restores on disable and unregister, disconnects observers and releases its focus scope', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  f.input.focus();
  expect(f.app.keymap.pushScope).toHaveBeenCalledTimes(1);
  f.release();
  expect(f.app.keymap.popScope).toHaveBeenCalledTimes(1);
  expect(f.parent.contains(f.input)).toBe(true);
  expect(f.center.querySelector('.claudian-zen')).toBeNull();
  f.controller.dispose();
  f.controller.dispose();
  expect(f.app.workspace.offref).toHaveBeenCalledTimes(3);
});

it('never floats a main-area or popout chat', () => {
  const f = fixture();
  f.source.leaf.getRoot = () => ({ collapsed: true }) as never;
  f.controller.refresh();
  expect(f.source.surface.parentElement).toBe(f.parent);
  expect(f.center.querySelector('.claudian-zen')).toBeNull();
  f.controller.dispose();
});

it('loads a deferred collapsed-sidebar chat once without revealing or creating a leaf', async () => {
  const f = fixture();
  f.release();
  const loadIfDeferred = jest.fn().mockRejectedValue(new Error('Unavailable'));
  Object.assign(f.source.leaf, { isDeferred: true, loadIfDeferred });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  f.controller.refresh();
  await Promise.resolve();
  expect(loadIfDeferred).toHaveBeenCalledTimes(1);
  f.controller.dispose();
});

it('uses the most recently focused eligible sidebar and retains only one floating surface', () => {
  const f = fixture();
  const left = (f.app.workspace.leftSplit as unknown as { collapsed: boolean });
  left.collapsed = true;
  const otherParent = document.body.appendChild(document.createElement('div'));
  const surface = otherParent.appendChild(document.createElement('div'));
  const otherLeaf = { getRoot: () => left } as unknown as WorkspaceLeaf;
  const other = { ...f.source, surface, leaf: otherLeaf };
  const release = f.controller.register(other);
  f.sidebar.collapsed = true;
  f.listeners.get('active-leaf-change')?.(f.source.leaf);
  expect(f.center.contains(f.input)).toBe(true);
  f.listeners.get('active-leaf-change')?.(otherLeaf);
  expect(f.center.contains(surface)).toBe(true);
  expect(f.parent.contains(f.input)).toBe(true);
  expect(f.center.querySelectorAll('.claudian-zen')).toHaveLength(1);
  release();
  f.controller.dispose();
});

it('keeps the reading position chosen in the expanded transcript when returning to the sidebar', () => {
  const f = fixture();
  const messages = f.source.surface.appendChild(document.createElement('div'));
  messages.className = 'claudian-messages';
  messages.scrollTop = 40;
  f.sidebar.collapsed = true;
  f.controller.refresh();
  f.center.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!.click();
  messages.scrollTop = 120;
  f.sidebar.collapsed = false;
  f.controller.refresh();
  expect(messages.scrollTop).toBe(120);
  f.controller.dispose();
});

it('refreshes streamed preview text from the existing presentation without another execution', async () => {
  const f = fixture();
  let text = 'Reading';
  f.source.getPreview = () => ({ text, hasMessages: true, working: true, requiresAction: false });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  text = 'Reading the next note';
  f.source.surface.appendChild(document.createTextNode('streamed output'));
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  expect(f.center.querySelector('.claudian-zen-preview')?.textContent).toBe('Reading the next note');
  f.controller.dispose();
});

it('reattaches to a replaced central workspace without duplicating the editor', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const nextHost = document.createElement('div');
  nextHost.className = 'workspace-split mod-root';
  f.center.replaceWith(nextHost);
  f.controller.refresh();
  expect(nextHost.contains(f.input)).toBe(true);
  expect(nextHost.querySelectorAll('.claudian-zen')).toHaveLength(1);
  f.controller.dispose();
});

it('retains controls, editor selection and native handlers across preview updates and remounts', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const disclosure = f.center.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!;
  const grip = f.center.querySelector<HTMLButtonElement>('.claudian-zen-grip')!;
  const onInput = jest.fn();
  f.input.addEventListener('input', onInput);
  f.input.focus();
  f.input.setSelectionRange(2, 6);
  for (const text of ['Reading', 'Editing', 'Done']) {
    f.source.getPreview = () => ({ text, hasMessages: true, working: text !== 'Done', requiresAction: false });
    f.controller.refresh();
    expect(f.center.querySelector('.claudian-zen-disclosure')).toBe(disclosure);
    expect(f.center.querySelector('.claudian-zen-grip')).toBe(grip);
    expect(document.activeElement).toBe(f.input);
    expect([f.input.selectionStart, f.input.selectionEnd]).toEqual([2, 6]);
  }
  disclosure.click();
  expect(disclosure.getAttribute('aria-expanded')).toBe('true');
  disclosure.click();
  expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  f.sidebar.collapsed = false;
  f.controller.refresh();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  expect(f.center.querySelector('textarea')).toBe(f.input);
  f.input.dispatchEvent(new Event('input'));
  expect(onInput).toHaveBeenCalledTimes(1);
  f.controller.dispose();
  expect(f.parent.querySelector('textarea')).toBe(f.input);
});

it('offers history only after the first message and hides it again when the conversation clears', () => {
  const f = fixture();
  let hasMessages = false;
  f.source.getPreview = () => ({ text: 'Chat', hasMessages, working: false, requiresAction: false });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const root = f.center.querySelector('.claudian-zen')!;
  const toggle = root.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!;
  expect(toggle.hidden).toBe(true);
  expect(root.classList.contains('has-history')).toBe(false);
  hasMessages = true;
  f.controller.refresh();
  expect(toggle.hidden).toBe(false);
  toggle.click();
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  hasMessages = false;
  f.controller.refresh();
  expect(toggle.hidden).toBe(true);
  expect(root.classList.contains('has-history')).toBe(false);
  expect(f.input.value).toBe('Keep my draft');
  f.controller.dispose();
});

it('keeps a pending interaction accessible even before a message is rendered', () => {
  const f = fixture();
  f.source.getPreview = () => ({ text: 'Approval needed', hasMessages: false, working: false, requiresAction: true });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const root = f.center.querySelector('.claudian-zen')!;
  expect(root.classList.contains('has-history')).toBe(true);
  expect(root.querySelector('.claudian-zen-disclosure')?.getAttribute('aria-expanded')).toBe('true');
  f.controller.dispose();
});

it('temporarily hides and restores the same composer through commands without changing the sidebar preference', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const command = f.controller.createCommands().find(command => command.id === 'toggle-zen-mode')!;
  const toggle = command.checkCallback!;
  expect(toggle(true)).toBe(true);
  expect(f.center.contains(f.input)).toBe(true);
  toggle(false);
  expect(f.center.querySelector('.claudian-zen')).toBeNull();
  expect(f.parent.contains(f.input)).toBe(true);
  f.controller.refresh();
  expect(f.center.querySelector('.claudian-zen')).toBeNull();
  toggle(false);
  expect(f.center.contains(f.input)).toBe(true);
  expect(document.activeElement).toBe(f.input);
  expect(f.input.value).toBe('Keep my draft');
  expect(f.sidebar.collapsed).toBe(true);
  toggle(false);
  f.sidebar.collapsed = false;
  f.controller.refresh();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  expect(f.center.contains(f.input)).toBe(true);
  f.release();
  expect(toggle(true)).toBe(false);
  f.controller.dispose();
});

it('minimizes to a restore button and reopens the same composer and expanded conversation', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  getByRole(f.center, 'button', { name: 'Show conversation' }).click();
  const minimize = getByRole(f.center, 'button', { name: 'Minimize Zen panel' });
  minimize.click();

  const restore = getByRole(f.center, 'button', { name: 'Restore Zen panel, Working…' });
  expect(document.activeElement).toBe(restore);
  expect(restore.getAttribute('aria-expanded')).toBe('false');
  expect(f.center.contains(f.input)).toBe(true);
  expect(f.input.closest('[hidden]')).not.toBeNull();
  expect(f.sidebar.collapsed).toBe(true);

  restore.click();
  expect(getByRole(f.center, 'textbox')).toBe(f.input);
  expect(document.activeElement).toBe(f.input);
  expect(f.input.value).toBe('Keep my draft');
  expect(getByRole(f.center, 'button', { name: 'Collapse conversation' }).getAttribute('aria-expanded')).toBe('true');
  f.controller.dispose();
});

it('updates the restore button when a running turn needs input while minimized', async () => {
  const f = fixture();
  let activity = f.source.getPreview();
  f.source.getPreview = () => activity;
  f.sidebar.collapsed = true;
  f.controller.refresh();
  getByRole(f.center, 'button', { name: 'Minimize Zen panel' }).click();
  const command = f.controller.createCommands().find(command => command.id === 'toggle-zen-mode-history')!;
  expect(command.checkCallback!(true)).toBe(false);

  activity = { ...activity, text: 'Approval needed', requiresAction: true };
  f.source.surface.appendChild(document.createTextNode('new activity'));
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
  const restore = getByRole(f.center, 'button', { name: 'Restore Zen panel, Needs your input' });
  expect(f.input.closest('[hidden]')).not.toBeNull();
  restore.click();
  expect(getByRole(f.center, 'button', { name: 'Collapse conversation' }).getAttribute('aria-expanded')).toBe('true');
  f.controller.dispose();
});

it('returns to the compact composer if an input request ended while minimized', () => {
  const f = fixture();
  try {
    let requiresAction = false;
    f.source.getPreview = () => ({
      text: 'Release notes', hasMessages: true, requiresAction, working: false,
    });
    f.sidebar.collapsed = true;
    f.controller.refresh();
    getByRole(f.center, 'button', { name: 'Minimize Zen panel' }).click();

    requiresAction = true;
    f.controller.refresh();
    expect(getByRole(f.center, 'button', { name: 'Restore Zen panel, Needs your input' })).toBeDefined();
    requiresAction = false;
    f.controller.refresh();

    getByRole(f.center, 'button', { name: 'Restore Zen panel' }).click();
    expect(getByRole(f.center, 'button', { name: 'Show conversation' }).getAttribute('aria-expanded')).toBe('false');
    expect(getByRole(f.center, 'textbox')).toBe(f.input);
  } finally {
    f.controller.dispose();
  }
});

it('keeps a titled composer with elapsed work visible when conversation history is collapsed', () => {
  jest.useFakeTimers();
  const f = fixture();
  try {
    let activity = {
      ...f.source.getPreview(), title: 'Draft release notes', text: 'Reading changes', startedAt: 0,
    };
    f.source.getPreview = () => activity;
    f.sidebar.collapsed = true;
    f.controller.refresh();

    const disclosure = getByRole(f.center, 'button', { name: /show conversation/i });
    expect(getByRole(f.center, 'button', { name: /draft release notes.*switch conversation/i })).toBeDefined();
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(getByRole(f.center, 'textbox')).toBe(f.input);
    expect(getByRole(f.center, 'timer').textContent).toBe('Working · 0s');
    act(() => { jest.advanceTimersByTime(2000); });
    expect(getByRole(f.center, 'timer').textContent).toBe('Working · 2s');
    act(() => { jest.advanceTimersByTime(128_000); });
    expect(getByRole(f.center, 'timer').textContent).toBe('Working · 2m 10s');

    getByRole(f.center, 'timer').click();
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(f.center.querySelector('[role="timer"]')).toBeNull();
    getByRole(f.center, 'img', { name: 'Working…' }).click();
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    disclosure.click();

    disclosure.click();
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    expect(f.center.querySelector('[role="timer"]')).toBeNull();
    disclosure.click();
    getByRole(f.center, 'button', { name: 'Minimize Zen panel' }).click();
    getByRole(f.center, 'button', { name: 'Restore Zen panel, Working…' }).click();
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(getByRole(f.center, 'textbox')).toBe(f.input);

    activity = { ...activity, working: false };
    f.controller.refresh();
    expect(f.center.querySelector('[role="timer"]')).toBeNull();
  } finally {
    f.controller.dispose();
    jest.useRealTimers();
  }
});

it('keeps the conversation title and working indicator visible when opening the transcript', () => {
  const f = fixture();
  try {
    let text = 'Reading changes';
    f.source.getPreview = () => ({
      title: 'Draft release notes', text, hasMessages: true, working: true, requiresAction: false,
    });
    f.sidebar.collapsed = true;
    f.controller.refresh();
    getByRole(f.center, 'button', { name: /show conversation/i }).click();

    text = 'Updating the draft';
    f.controller.refresh();
    expect(getByRole(f.center, 'button', { name: /draft release notes.*switch conversation/i })).toBeDefined();
    expect(getByRole(f.center, 'img', { name: 'Working…' })).toBeDefined();
  } finally {
    f.controller.dispose();
  }
});

it('opens the conversation picker independently of the transcript and switches the title from a picker selection', async () => {
  const f = fixture();
  try {
    let title = 'Draft release notes';
    const preview = f.source.getPreview();
    f.source.getPreview = () => ({ ...preview, title });
    const { picker } = f;
    const choice = picker.appendChild(document.createElement('button'));
    choice.textContent = 'Review checklist';
    choice.onclick = () => {
      title = 'Review checklist';
      picker.classList.remove('visible');
    };
    f.sidebar.collapsed = true;
    f.controller.refresh();

    const titleButton = getByRole(f.center, 'button', { name: /draft release notes.*switch conversation/i });
    const transcriptButton = getByRole(f.center, 'button', { name: 'Show conversation' });
    titleButton.click();
    expect(titleButton.getAttribute('aria-controls')).toBe(picker.id);
    expect(titleButton.getAttribute('aria-expanded')).toBe('true');
    expect(transcriptButton.getAttribute('aria-expanded')).toBe('false');

    choice.click();
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(titleButton.getAttribute('aria-label')).toContain('Review checklist');
    expect(titleButton.getAttribute('aria-expanded')).toBe('false');

    transcriptButton.click();
    expect(transcriptButton.getAttribute('aria-expanded')).toBe('true');
    expect(titleButton.getAttribute('aria-expanded')).toBe('false');
    titleButton.click();
    getByRole(f.center, 'button', { name: 'Minimize Zen panel' }).click();
    expect(picker.classList.contains('visible')).toBe(false);
  } finally {
    f.controller.dispose();
  }
});

it('collapses the transcript without stealing focus when the user returns to the note', () => {
  const f = fixture();
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    const disclosure = getByRole(f.center, 'button', { name: 'Show conversation' });
    disclosure.click();
    f.input.focus();

    for (const className of ['lightbox', 'claudian-image-modal-overlay', 'menu']) {
      const overlay = document.body.appendChild(document.createElement('div'));
      overlay.className = className;
      overlay.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      overlay.remove();
      expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    }

    const note = f.center.appendChild(document.createElement('textarea'));
    note.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    note.focus();

    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(note);
    expect(f.app.keymap.popScope).toHaveBeenCalledTimes(1);
  } finally {
    f.controller.dispose();
  }
});

it('toggles history without losing composer focus and remembers expansion across presentation changes', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const command = f.controller.createCommands().find(command => command.id === 'toggle-zen-mode-history')!;
  const toggle = command.checkCallback!;
  f.input.focus();
  expect(toggle(true)).toBe(true);
  expect(f.center.querySelector('.claudian-zen-disclosure')?.getAttribute('aria-expanded')).toBe('false');
  toggle(false);
  expect(f.center.querySelector('.claudian-zen-disclosure')?.getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(f.input);
  f.sidebar.collapsed = false;
  f.controller.refresh();
  expect(toggle(true)).toBe(false);
  f.sidebar.collapsed = true;
  f.controller.refresh();
  expect(f.center.querySelector('.claudian-zen-disclosure')?.getAttribute('aria-expanded')).toBe('true');
  toggle(false);
  expect(f.center.querySelector('.claudian-zen-disclosure')?.getAttribute('aria-expanded')).toBe('false');
  f.source.getPreview = () => ({ text: 'Chat', hasMessages: false, working: false, requiresAction: false });
  f.controller.refresh();
  expect(toggle(true)).toBe(false);
  f.controller.dispose();
});

it('returns focus to the disclosure before the history command hides a focused transcript', () => {
  const f = fixture();
  const history = f.source.surface.appendChild(document.createElement('div'));
  history.className = 'claudian-tab-content-container';
  const action = history.appendChild(document.createElement('button'));
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const toggle = f.controller.createCommands().find(command => command.id === 'toggle-zen-mode-history')!.checkCallback!;
  toggle(false);
  action.focus();
  toggle(false);
  expect(document.activeElement).toBe(f.center.querySelector('.claudian-zen-disclosure'));
  f.controller.dispose();
});


it('keeps the background task disclosure anchored in the composer surface instead of relocating it to the Zen header', () => {
  const f = fixture();
  const control = new BackgroundTasksControl(f.source.surface, () => f.input.focus(), undefined, () => f.controller.refresh());
  let tasks = [{ id: 'one', description: 'Read existing notes' }, { id: 'two', description: 'Summarize findings' }];
  let notifyTasks = () => {};
  let activity = f.source.getPreview();
  const dispose = f.controller.register({
    ...f.source,
    backgroundTasks: {
      getDisclosure: () => control.getDisclosure(),
      toggle: trigger => control.toggle(trigger),
    },
    getPreview: () => activity,
  });
  f.release();
  control.setSource({
    getBackgroundTasks: () => tasks,
    subscribeBackgroundTasks: listener => { notifyTasks = listener; return () => {}; },
    stopBackgroundTask: async () => true,
  });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  expect(f.center.querySelector('.claudian-zen-background-tasks')).toBeNull();

  activity = { ...activity, working: false };
  f.controller.refresh();
  expect(f.center.querySelector('.claudian-zen-background-tasks')).toBeNull();
  const button = getByRole(f.source.surface, 'button', { name: 'Running tasks (2)', expanded: false });
  const list = document.getElementById(button.getAttribute('aria-controls')!);
  expect(list?.hidden).toBe(true);
  button.focus();
  button.click();
  expect(list?.hidden).toBe(false);
  expect(button.getAttribute('aria-expanded')).toBe('true');
  expect(list?.textContent).toContain('Read existing notes');
  expect(control.close(true)).toBe(true);
  expect(button.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(button);

  activity = { ...activity, requiresAction: true };
  f.controller.refresh();
  expect(f.center.querySelector('.claudian-zen-background-tasks')).toBeNull();
  expect(f.center.querySelector('.claudian-zen-status')?.getAttribute('aria-label')).toBe('Needs your input');

  activity = { ...activity, requiresAction: false };
  tasks = [];
  notifyTasks();
  f.controller.refresh();
  expect(f.center.querySelector('.claudian-zen-background-tasks')).toBeNull();
  expect(list?.hidden).toBe(true);
  dispose();
  f.controller.dispose();
});

it('expands collapsed Zen history when opening a subagent transcript and stays minimized otherwise', () => {
  const f = fixture();
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    const zen = f.center.querySelector('.claudian-zen')!;
    expect(zen.classList.contains('is-expanded')).toBe(false);

    f.controller.expandHistory();
    expect(zen.classList.contains('is-expanded')).toBe(true);

    getByRole(f.center, 'button', { name: 'Collapse conversation' }).click();
    expect(zen.classList.contains('is-expanded')).toBe(false);

    getByRole(f.center, 'button', { name: 'Minimize Zen panel' }).click();
    f.controller.expandHistory();
    expect(zen.classList.contains('is-expanded')).toBe(false);
  } finally { f.controller.dispose(); }
});

it.each(['focusin', 'pointerdown'])('dismisses Zen history on outside %s but respects its overlays', event => {
  const f = fixture();
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    const trigger = getByRole(f.center, 'button', { name: /switch conversation/i });
    const search = f.picker.appendChild(document.createElement('input'));
    const overlay = f.parent.appendChild(document.createElement('div'));
    overlay.className = 'modal-container';
    const dispatch = (target: Element) => target.dispatchEvent(new Event(event, { bubbles: true }));
    trigger.click();
    dispatch(search);
    dispatch(overlay);
    dispatch(trigger);
    expect(f.picker.classList.contains('visible')).toBe(true);
    f.input.addEventListener(event, e => e.stopPropagation());
    dispatch(f.input);
    expect(f.picker.classList.contains('visible')).toBe(false);
    expect(f.input.value).toBe('Keep my draft');
    f.sidebar.collapsed = false;
    f.controller.refresh();
    f.picker.classList.add('visible');
    dispatch(f.input);
    expect(f.picker.classList.contains('visible')).toBe(true);
  } finally { f.controller.dispose(); }
});

it('uncovers a new action request without preventing a deliberate return to history', () => {
  const f = fixture();
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    const trigger = getByRole(f.center, 'button', { name: /switch conversation/i });
    trigger.click();
    const preview = f.source.getPreview();
    f.source.getPreview = () => ({ ...preview, requiresAction: true });
    f.controller.refresh();
    expect(f.picker.classList.contains('visible')).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    trigger.click();
    f.controller.refresh();
    expect(f.picker.classList.contains('visible')).toBe(true);
  } finally { f.controller.dispose(); }
});

it.each(['iframe', 'webview'])('collapses the transcript and picker on focus entering an outside %s', tag => {
  const f = fixture();
  const frame = document.createElement(tag);
  const overlay = f.parent.appendChild(document.createElement('div'));
  overlay.className = 'modal-container';
  const blur = () => window.dispatchEvent(new Event('blur'));
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    getByRole(f.center, 'button', { name: 'Show conversation' }).click();
    const trigger = getByRole(f.center, 'button', { name: /switch conversation/i });
    trigger.focus();
    trigger.click();
    blur();
    expect(f.picker.classList.contains('visible')).toBe(true);

    // Frame entry reports a window blur without focusin in the parent document.
    const active = jest.spyOn(document, 'activeElement', 'get').mockReturnValue(frame);
    try {
      for (const parent of [overlay, f.picker]) {
        parent.appendChild(frame);
        blur();
        expect(f.picker.classList.contains('visible')).toBe(true);
      }
      f.parent.appendChild(frame);
      blur();
      expect(f.picker.classList.contains('visible')).toBe(false);
      expect(f.center.querySelector('.claudian-zen')?.classList.contains('is-expanded')).toBe(false);
      f.sidebar.collapsed = false;
      f.controller.refresh();
      f.picker.classList.add('visible');
      blur();
      expect(f.picker.classList.contains('visible')).toBe(true);
    } finally { active.mockRestore(); }
  } finally { f.controller.dispose(); }
});

it('resizes only expanded history, retains the input and saves only completed changes', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const toggle = f.center.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!;
  toggle.click();
  const handle = f.center.querySelector<HTMLElement>('.claudian-zen-resizer')!;
  expect(handle.hidden).toBe(false);
  handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
  expect(f.saveHeight).toHaveBeenCalledWith(216);
  toggle.click();
  expect(handle.hidden).toBe(true);
  toggle.click();
  expect(f.center.contains(f.input)).toBe(true);
  expect(f.input.value).toBe('Keep my draft');
  handle.dispatchEvent(new MouseEvent('dblclick'));
  expect(f.saveHeight).toHaveBeenLastCalledWith(null);
  f.controller.dispose();
});

it('consumes Escape in the Zen scope only while resizing, before chat can cancel the active turn', () => {
  const f = fixture();
  f.sidebar.collapsed = true;
  f.controller.refresh();
  f.center.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!.click();
  const grip = f.center.querySelector<HTMLButtonElement>('.claudian-zen-resizer')!;
  grip.setPointerCapture = jest.fn();
  grip.focus();
  const scope = (f.app.keymap.pushScope as jest.Mock).mock.calls.at(-1)![0] as {
    handlers: { key: string; func: (event: KeyboardEvent) => unknown }[];
  };
  const escape = scope.handlers.find(handler => handler.key === 'Escape')!;
  grip.dispatchEvent(new MouseEvent('pointerdown', { clientY: 180 }));
  grip.dispatchEvent(new MouseEvent('pointermove', { clientY: 100 }));
  expect(escape.func(new KeyboardEvent('keydown', { key: 'Escape' }))).toBe(false);
  expect(escape.func(new KeyboardEvent('keydown', { key: 'Escape' }))).toBeUndefined();
  expect(f.saveHeight).not.toHaveBeenCalled();
  f.controller.dispose();
});

it('uses the live preview as a disclosure even when the conversation has a stable title', () => {
  const f = fixture();
  let text = 'Searching notes';
  f.source.getPreview = () => ({ title: 'My notes', text, hasMessages: true, working: true, requiresAction: false });
  f.sidebar.collapsed = true;
  f.controller.refresh();
  const button = f.center.querySelector<HTMLButtonElement>('.claudian-zen-disclosure')!;
  expect(button.textContent).toContain(text);
  text = 'Reading results';
  f.controller.refresh();
  expect(button.textContent).toContain(text);
  button.click();
  const overlay = f.center.appendChild(document.createElement('div'));
  overlay.className = 'suggestion-container';
  overlay.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(button.getAttribute('aria-expanded')).toBe('true');
  f.source.getPreview = () => ({ text, hasMessages: true, working: true, requiresAction: true });
  f.controller.refresh();
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(button.getAttribute('aria-expanded')).toBe('true');
  f.controller.dispose();
});

it('reveals composer actions on demand and follows attachment state without reading chips', () => {
  const f = fixture();
  const toolbar = document.createElement('div');
  let attached = false;
  f.source.getComposer = () => ({ editor: f.input, wrapper: f.source.surface, toolbar, attached });
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    const more = getByRole(f.center, 'button', { name: 'More actions' });
    const slot = f.center.querySelector('.claudian-zen-surface-slot')!;
    expect(more.getAttribute('aria-expanded')).toBe('false');
    more.click();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(slot.getAttribute('data-tools')).toBe('true');
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    expect(more.getAttribute('aria-expanded')).toBe('false');
    attached = true;
    f.controller.refresh();
    expect(slot.getAttribute('data-attached')).toBe('true');
    expect(slot.contains(f.input)).toBe(true);
    expect(f.input.value).toBe('Keep my draft');
  } finally { f.controller.dispose(); }
});

it('keeps runtime controls available and dismisses tools on approval or editor change', () => {
  const f = fixture();
  const toolbar = document.createElement('div');
  let editor = f.input;
  f.source.getComposer = () => ({ editor, toolbar, wrapper: f.source.surface, attached: false });
  const preview = f.source.getPreview();
  f.source.getPreview = () => ({ ...preview, working: true });
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    const slot = f.center.querySelector('.claudian-zen-surface-slot')!;
    expect(slot.getAttribute('data-working')).toBe('true');
    const more = getByRole(f.center, 'button', { name: 'More actions' });
    more.click();
    editor = document.createElement('textarea');
    f.controller.refresh();
    expect(slot.getAttribute('data-tools')).toBe('false');
    more.click();
    f.source.getPreview = () => ({ ...preview, requiresAction: true });
    f.controller.refresh();
    expect(slot.getAttribute('data-tools')).toBe('false');
    expect(f.center.contains(more)).toBe(false);
  } finally { f.controller.dispose(); }
});

it('shows a quick New conversation button in the Zen header only when history is present', () => {
  const f = fixture();
  const startNewConversation = jest.fn();
  f.source.startNewConversation = startNewConversation;
  let hasMessages = false;
  let requiresAction = false;
  const basePreview = f.source.getPreview();
  f.source.getPreview = () => ({ ...basePreview, hasMessages, requiresAction });
  try {
    f.sidebar.collapsed = true;
    f.controller.refresh();
    expect(f.center.querySelector('.claudian-zen-new-chat')).toBeNull();

    hasMessages = true;
    f.controller.refresh();
    const newChatBtn = getByRole(f.center, 'button', { name: 'New conversation' });
    newChatBtn.click();
    expect(startNewConversation).toHaveBeenCalledTimes(1);

    requiresAction = true;
    f.controller.refresh();
    expect(f.center.querySelector('.claudian-zen-new-chat')).toBeNull();
  } finally { f.controller.dispose(); }
});
