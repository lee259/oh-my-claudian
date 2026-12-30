/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { fireEvent, within } from '@testing-library/dom';
import { axe } from 'jest-axe';

import type { ChatMessage } from '@/core/types';
import { ChangedFilesPanel } from '@/features/chat/ui/ChangedFilesPanel';

jest.mock('obsidian', () => ({
  ...jest.requireActual('obsidian'),
  setIcon: jest.fn((el: HTMLElement, name: string) => {
    el.setAttribute('data-icon', name);
  }),
}));

function makeMessages(): ChatMessage[] {
  return [
    {
      id: 'a1',
      role: 'assistant',
      content: 'Done',
      timestamp: 0,
      toolCalls: [
        {
          id: 'e1',
          name: 'Edit',
          input: { file_path: 'notes/2026-review.md' },
          status: 'completed',
          diffData: {
            filePath: 'notes/2026-review.md',
            diffLines: [
              { type: 'delete', text: 'old line', oldLineNum: 1 },
              { type: 'insert', text: 'new line', newLineNum: 1 },
            ],
            stats: { added: 5, removed: 1 },
          },
        },
        {
          id: 'e2',
          name: 'Edit',
          input: { file_path: 'notes/2026-review.md' },
          status: 'completed',
          diffData: { filePath: 'notes/2026-review.md', diffLines: [], stats: { added: 1, removed: 2 } },
        },
      ],
    },
  ];
}

describe('ChangedFilesPanel', () => {
  let host: HTMLElement;
  let panel: ChangedFilesPanel;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    panel?.destroy();
    host.remove();
  });

  it('only offers undo for a complete live chain and drops it on history replay', async () => {
    const messages = makeMessages();
    const receipt = { path: 'notes/2026-review.md', count: 2 };
    const restore = jest.fn(async () => false);
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn(), undo: {
      resolve: path => path.replace('/vault/', ''),
      lookup: (_, tool) => tool === messages[0].toolCalls![1] ? receipt : null,
      reverted: () => false, restore,
    } });
    panel.mount(host);
    panel.update(messages);
    fireEvent.click(within(host).getByRole('button', { name: /Edited 1 file/i }));
    const button = within(host).getByRole('button', { name: /Undo edits.*2026-review/ });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(restore).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    messages[0].toolCalls!.unshift({ id: 'w', name: 'Write', status: 'completed', input: { file_path: '/vault/' + receipt.path } });
    panel.update(messages);
    expect(host.contains(button)).toBe(false);
    panel.update(makeMessages());
    expect(within(host).queryByRole('button', { name: /Undo edits/ })).toBeNull();
  });

  it('defers collapsed rows and opens the latest edit even when totals stay the same', () => {
    const onJumpToMessage = jest.fn();
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn(), onJumpToMessage });
    panel.mount(host);
    panel.update(makeMessages(), 'first');
    const view = within(host);
    const header = view.getByRole('button', { name: /Edited 1 file/i });
    expect(header.textContent).toContain('+6');
    expect(host.querySelector('.claudian-changed-files-entry')).toBeNull();

    const next = makeMessages();
    next[0].id = 'a2';
    next[0].toolCalls![1].id = 'latest';
    panel.update(next, 'first');
    fireEvent.click(header);
    fireEvent.click(view.getByRole('button', { name: 'Jump to source' }));
    expect(onJumpToMessage).toHaveBeenCalledWith('a2', 'latest');

    fireEvent.click(view.getByRole('button', { name: 'notes/2026-review.md' }));
    fireEvent.click(header);
    next[0].toolCalls![0].diffData!.diffLines[1].text = 'revised';
    panel.update(next, 'first');
    expect(host.textContent).not.toContain('revised');
    fireEvent.click(header);
    expect(host.textContent).toContain('revised');
  });

  it('clears pending files before the first expansion', () => {
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn() });
    panel.mount(host);
    panel.update(makeMessages());
    panel.clear();
    expect(host.querySelector('.claudian-changed-files')?.classList.contains('claudian-hidden')).toBe(true);
    panel.update(makeMessages());
    fireEvent.click(within(host).getByRole('button', { name: /Edited 1 file/i }));
    expect(host.querySelectorAll('.claudian-changed-files-entry')).toHaveLength(1);
  });

  it('reads individual diff lines only when opening a preview and uses the latest chunks', () => {
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn() });
    panel.mount(host);
    const messages = makeMessages();
    const calls = messages[0].toolCalls!;
    const readLine = jest.fn(() => ({ type: 'insert', text: 'second edit', newLineNum: 2 }));
    const lines = calls[1].diffData!.diffLines;
    Object.defineProperty(lines, 0, { get: readLine });
    panel.update(messages);
    const view = within(host);
    fireEvent.click(view.getByRole('button', { name: /Edited 1 file/i }));
    calls[0].diffData!.diffLines = [{ type: 'insert', text: 'updated first edit', newLineNum: 1 }];
    panel.update(messages);
    expect(readLine).not.toHaveBeenCalled();

    fireEvent.click(view.getByRole('button', { name: 'notes/2026-review.md' }));
    expect(readLine).toHaveBeenCalledTimes(1);
    const preview = host.querySelector('.claudian-changed-files-diff')!;
    expect(preview.textContent).toMatch(/updated first edit.*second edit/);
    expect(preview.textContent).not.toContain('old line');
  });

  it('switches between opening a note and previewing its diff as lines arrive and disappear', () => {
    const onOpenFile = jest.fn();
    panel = new ChangedFilesPanel({ onOpenFile });
    panel.mount(host);
    const messages = makeMessages();
    const lines = messages[0].toolCalls![0].diffData!.diffLines;
    lines.length = 0;
    panel.update(messages);
    const view = within(host);
    fireEvent.click(view.getByRole('button', { name: /Edited 1 file/i }));
    const file = () => view.getByRole('button', { name: 'notes/2026-review.md' });
    expect(file().hasAttribute('aria-expanded')).toBe(false);

    lines.push({ type: 'insert', text: 'late line', newLineNum: 1 });
    panel.update(messages);
    fireEvent.click(file());
    expect(host.textContent).toContain('late line');
    expect(onOpenFile).not.toHaveBeenCalled();

    lines.length = 0;
    panel.update(messages);
    expect(host.textContent).not.toContain('late line');
    fireEvent.click(file());
    expect(onOpenFile).toHaveBeenCalledWith('notes/2026-review.md');
  });

  it('keeps an expanded preview and focus when another file is edited', () => {
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn() });
    panel.mount(host);
    const messages = makeMessages();
    panel.update(messages);
    const view = within(host);
    fireEvent.click(view.getByRole('button', { name: /Edited 1 file/i }));
    const file = view.getByRole('button', { name: 'notes/2026-review.md' });
    fireEvent.click(file);
    file.focus();
    const preview = host.querySelector('.claudian-changed-files-diff')!;
    messages[0].toolCalls!.push({
      id: 'e3', name: 'Edit', status: 'completed', input: { file_path: 'other.md' },
    });
    panel.update(messages);
    expect(view.getByRole('button', { name: 'notes/2026-review.md' })).toBe(file);
    expect(document.activeElement).toBe(file);
    expect(host.contains(preview)).toBe(true);
    expect(file.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('.claudian-changed-files-file')?.textContent).toContain('other.md');
  });

  it('refreshes equal-length changes without losing revealed lines and resets on conversation switch', () => {
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn() });
    panel.mount(host);
    const messages = makeMessages();
    const lines = messages[0].toolCalls![0].diffData!.diffLines;
    lines.splice(0, lines.length, ...Array.from({ length: 30 }, (_, i) => ({
      type: 'insert' as const, text: 'line ' + i, newLineNum: i + 1,
    })));
    panel.update(messages, 'first');
    const view = within(host);
    fireEvent.click(view.getByRole('button', { name: /Edited 1 file/i }));
    const fileButton = () => view.getByRole('button', { name: 'notes/2026-review.md' });
    fireEvent.click(fileButton());
    fireEvent.click(view.getByRole('button', { name: /Show 10 more lines/i }));
    expect(host.textContent).toContain('line 29');
    lines[29].text = 'revised';
    panel.update(messages, 'first');
    expect(host.textContent).toContain('revised');
    expect(host.textContent).not.toContain('line 29');
    expect(fileButton().getAttribute('aria-expanded')).toBe('true');
    panel.update(messages, 'second');
    const header = view.getByRole('button', { name: /Edited 1 file/i });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(header);
    expect(fileButton().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(fileButton());
    expect(host.querySelectorAll('.claudian-diff-line')).toHaveLength(20);
  });

  it('stays hidden when there are no edited files and expands accessibly when edits exist', async () => {
    const onOpenFile = jest.fn();
    const onJumpToMessage = jest.fn();
    panel = new ChangedFilesPanel({ onOpenFile, onJumpToMessage });
    panel.mount(host);

    const root = host.querySelector('.claudian-changed-files')!;
    expect(root.classList.contains('claudian-hidden')).toBe(true);

    panel.update(makeMessages());
    expect(root.classList.contains('claudian-hidden')).toBe(false);

    const view = within(host);
    const header = view.getByRole('button', { name: /Edited 1 file/i });
    expect(header.getAttribute('aria-expanded')).toBe('false');
    expect(header.textContent).toContain('+6');
    expect(header.textContent).toContain('-3');

    fireEvent.click(header);
    expect(header.getAttribute('aria-expanded')).toBe('true');
    expect((await axe(host)).violations).toEqual([]);

    const fileBtn = view.getByRole('button', { name: 'notes/2026-review.md' });
    expect(fileBtn.textContent).toContain('2026-review.md');
    expect(fileBtn.textContent).toContain('×2');
    expect(fileBtn.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(fileBtn);
    expect(fileBtn.getAttribute('aria-expanded')).toBe('true');
    const diffEl = host.querySelector('.claudian-changed-files-diff') as HTMLElement;
    expect(diffEl.hidden).toBe(false);
    expect(diffEl.textContent).toContain('old line');
    expect(diffEl.textContent).toContain('new line');

    const openAction = host.querySelector<HTMLButtonElement>('.claudian-changed-files-action:not(.claudian-changed-files-jump)')!;
    expect(openAction).not.toBeNull();
    fireEvent.click(openAction);
    expect(onOpenFile).toHaveBeenCalledWith('notes/2026-review.md');

    const jumpBtn = view.getByRole('button', { name: 'Jump to source' });
    fireEvent.click(jumpBtn);
    expect(onJumpToMessage).toHaveBeenCalledWith('a1', 'e2');

    panel.clear();
    expect(root.classList.contains('claudian-hidden')).toBe(true);
  });

  it('preserves an expanded file diff across subsequent edits and disambiguates duplicate basenames', () => {
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn() });
    panel.mount(host);

    const initial = makeMessages();
    panel.update(initial);
    const view = within(host);
    fireEvent.click(view.getByRole('button', { name: /Edited 1 file/i }));
    fireEvent.click(view.getByRole('button', { name: 'notes/2026-review.md' }));

    const nextMessages: ChatMessage[] = [
      ...initial,
      {
        id: 'a2',
        role: 'assistant',
        content: 'Updated archive copy',
        timestamp: 1,
        toolCalls: [
          {
            id: 'e3',
            name: 'Edit',
            input: { file_path: 'archive/2026-review.md' },
            status: 'completed',
            diffData: {
              filePath: 'archive/2026-review.md',
              diffLines: [{ type: 'insert', text: 'archived', newLineNum: 1 }],
              stats: { added: 1, removed: 0 },
            },
          },
        ],
      },
    ];
    panel.update(nextMessages);

    const notesBtn = view.getByRole('button', { name: 'notes/2026-review.md' });
    const archiveBtn = view.getByRole('button', { name: 'archive/2026-review.md' });
    expect(notesBtn.getAttribute('aria-expanded')).toBe('true');
    expect(notesBtn.textContent).toContain('notes');
    expect(archiveBtn.textContent).toContain('archive');
    expect(archiveBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('shows an Undo all button when multiple files are reversible and restores them in one batch', async () => {
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: 'Updated two notes',
        timestamp: 0,
        toolCalls: [
          { id: 'e1', name: 'Edit', input: { file_path: 'notes/a.md' }, status: 'completed' },
          { id: 'e2', name: 'Write', input: { file_path: 'notes/b.md' }, status: 'completed' },
        ],
      },
    ];
    const receiptA = { path: 'notes/a.md', count: 1 };
    const receiptB = { path: 'notes/b.md', count: 1 };
    let receipts = new Map([['notes/a.md', receiptA], ['notes/b.md', receiptB]]);
    const restoreAll = jest.fn(async (batch) => {
      receipts = new Map();
      return batch;
    });
    panel = new ChangedFilesPanel({
      onOpenFile: jest.fn(),
      undo: {
        resolve: path => path,
        lookup: path => receipts.get(path) ?? null,
        reverted: () => false,
        restore: jest.fn(async () => false),
        restoreAll,
      },
    });
    panel.mount(host);
    panel.update(messages);

    const view = within(host);
    const undoAllBtn = view.getByRole('button', { name: /Undo all/i });
    expect((await axe(host)).violations).toEqual([]);

    fireEvent.click(undoAllBtn);
    fireEvent.click(undoAllBtn);
    expect(restoreAll).toHaveBeenCalledTimes(1);
    expect(restoreAll).toHaveBeenCalledWith([receiptB, receiptA]);
    await Promise.resolve();
    await Promise.resolve();
    expect(view.queryByRole('button', { name: /Undo all/i })).toBeNull();
  });

  it('tracks per-file reviewed state, auto-collapses reviewed diffs, and resets when a file is edited again', async () => {
    const messages: ChatMessage[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: 'Updated two notes',
        timestamp: 0,
        toolCalls: [
          {
            id: 'e1',
            name: 'Edit',
            input: { file_path: 'notes/a.md' },
            status: 'completed',
            diffData: {
              filePath: 'notes/a.md',
              diffLines: [{ type: 'insert', text: 'line a', newLineNum: 1 }],
              stats: { added: 1, removed: 0 },
            },
          },
          {
            id: 'e2',
            name: 'Edit',
            input: { file_path: 'notes/b.md' },
            status: 'completed',
            diffData: {
              filePath: 'notes/b.md',
              diffLines: [{ type: 'insert', text: 'line b', newLineNum: 1 }],
              stats: { added: 1, removed: 0 },
            },
          },
        ],
      },
    ];

    panel = new ChangedFilesPanel({ onOpenFile: jest.fn() });
    panel.mount(host);
    panel.update(messages, 'conv-1');

    const view = within(host);
    fireEvent.click(view.getByRole('button', { name: /Edited 2 files/i }));

    // Expand file A diff, then mark it reviewed -> auto-collapses and shows 1/2 reviewed
    const fileABtn = view.getByRole('button', { name: 'notes/a.md' });
    fireEvent.click(fileABtn);
    expect(fileABtn.getAttribute('aria-expanded')).toBe('true');

    const reviewABtn = view.getByRole('button', { name: /Mark notes\/a\.md as reviewed/i });
    fireEvent.click(reviewABtn);

    expect(fileABtn.getAttribute('aria-expanded')).toBe('false');
    expect(reviewABtn.getAttribute('aria-pressed')).toBe('true');
    const progress = host.querySelector('.claudian-changed-files-progress');
    expect(progress?.textContent).toBe('1/2 reviewed');
    expect(progress?.classList.contains('is-complete')).toBe(false);

    // Mark file B reviewed -> 2/2 reviewed and complete
    const reviewBBtn = view.getByRole('button', { name: /Mark notes\/b\.md as reviewed/i });
    fireEvent.click(reviewBBtn);
    expect(progress?.textContent).toBe('2/2 reviewed');
    expect(progress?.classList.contains('is-complete')).toBe(true);
    expect((await axe(host)).violations).toEqual([]);

    // A new edit to file A invalidates its reviewed state
    const updatedMessages: ChatMessage[] = [
      ...messages,
      {
        id: 'a2',
        role: 'assistant',
        content: 'Follow-up edit',
        timestamp: 1,
        toolCalls: [
          {
            id: 'e3',
            name: 'Edit',
            input: { file_path: 'notes/a.md' },
            status: 'completed',
            diffData: {
              filePath: 'notes/a.md',
              diffLines: [{ type: 'insert', text: 'line a2', newLineNum: 2 }],
              stats: { added: 1, removed: 0 },
            },
          },
        ],
      },
    ];
    panel.update(updatedMessages, 'conv-1');

    expect(progress?.textContent).toBe('1/2 reviewed');
    expect(progress?.classList.contains('is-complete')).toBe(false);
    expect(view.getByRole('button', { name: /Mark notes\/a\.md as reviewed/i }).getAttribute('aria-pressed')).toBe('false');
  });

  it('allows adding inline diff review notes directly from expanded file previews', () => {
    const proto = HTMLElement.prototype as HTMLElement & { setCssProps?: (props: Record<string, string>) => void };
    const hadSetCssProps = typeof proto.setCssProps === 'function';
    if (!hadSetCssProps) {
      proto.setCssProps = function (props: Record<string, string>) {
        for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
      };
    }
    try {
      const onAddDiffNote = jest.fn();
      panel = new ChangedFilesPanel({ onOpenFile: jest.fn(), onAddDiffNote });
      panel.mount(host);
      panel.update(makeMessages(), 'conv-notes');

      const view = within(host);
      fireEvent.click(view.getByRole('button', { name: /Edited 1 file/i }));
      fireEvent.click(view.getByRole('button', { name: 'notes/2026-review.md' }));

      const noteTrigger = host.querySelector<HTMLButtonElement>('.claudian-diff-note-add');
      expect(noteTrigger).not.toBeNull();
      fireEvent.click(noteTrigger!);

      const textarea = host.querySelector<HTMLTextAreaElement>('.claudian-diff-note-input');
      expect(textarea).not.toBeNull();
      fireEvent.input(textarea!, { target: { value: 'Tighten this wording' } });
      fireEvent.click(host.querySelector<HTMLButtonElement>('.claudian-diff-note-save')!);

      expect(onAddDiffNote).toHaveBeenCalledTimes(1);
      expect(onAddDiffNote).toHaveBeenCalledWith(expect.objectContaining({
        filePath: 'notes/2026-review.md',
        body: 'Tighten this wording',
        line: 1,
      }));
    } finally {
      if (!hadSetCssProps) Reflect.deleteProperty(proto, 'setCssProps');
    }
  });

  it('notifies onExpandedChange on user toggle and supports programmatic collapse without re-firing', () => {
    const onExpandedChange = jest.fn();
    panel = new ChangedFilesPanel({ onOpenFile: jest.fn(), onExpandedChange });
    panel.mount(host);
    panel.update(makeMessages(), 'conv-mutual');

    const view = within(host);
    const toggle = view.getByRole('button', { name: /Edited 1 file/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(onExpandedChange).toHaveBeenLastCalledWith(true);

    onExpandedChange.mockClear();
    panel.collapse();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(onExpandedChange).not.toHaveBeenCalled();
  });
});
