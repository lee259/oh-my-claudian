/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { ComposerQuotesPanel } from '@/features/chat/ui/ComposerQuotesPanel';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

describe('ComposerQuotesPanel', () => {
  let wrapper: HTMLElement;
  let editor: HTMLElement;
  let inputEl: ComposerInputElement;
  let onUpdateComment: jest.Mock;
  let onRemove: jest.Mock;
  let onJumpToSource: jest.Mock;
  let onUpdateDiffNote: jest.Mock;
  let onRemoveDiffNote: jest.Mock;
  let onJumpToDiffNote: jest.Mock;
  let panel: ComposerQuotesPanel;

  beforeEach(() => {
    wrapper = document.createElement('div');
    wrapper.className = 'claudian-input-wrapper';
    editor = document.createElement('div');
    editor.className = 'claudian-input-editor';
    inputEl = document.createElement('div') as unknown as ComposerInputElement;
    editor.appendChild(inputEl);
    wrapper.appendChild(editor);
    document.body.appendChild(wrapper);

    onUpdateComment = jest.fn();
    onRemove = jest.fn();
    onJumpToSource = jest.fn();
    onUpdateDiffNote = jest.fn();
    onRemoveDiffNote = jest.fn();
    onJumpToDiffNote = jest.fn();
    panel = new ComposerQuotesPanel(wrapper, editor, inputEl, {
      onUpdateComment,
      onRemove,
      onJumpToSource,
      onUpdateDiffNote,
      onRemoveDiffNote,
      onJumpToDiffNote,
    });
  });

  afterEach(() => {
    panel.dispose();
    wrapper.remove();
  });

  it('mounts inside the input wrapper before the editor and stays hidden when empty', () => {
    expect(panel.element.parentElement).toBe(wrapper);
    expect(panel.element.nextElementSibling).toBe(editor);
    expect(panel.element.hidden).toBe(true);
    expect(panel.popover.hidden).toBe(true);
  });

  it('shows the preview popover on hover with full text, comment, jump, and remove actions', () => {
    panel.setQuotes([
      {
        id: 'q1',
        text: 'Line one\nLine two',
        comment: 'Tighten this phrasing',
        source: { conversationId: 'conv-1', messageId: 'msg-1' },
      },
      {
        id: 'q2',
        text: 'Second excerpt',
      },
    ]);

    expect(panel.element.hidden).toBe(false);
    const pills = panel.element.querySelectorAll('.claudian-composer-quote');
    expect(pills).toHaveLength(2);
    expect(pills[0].querySelector('.claudian-composer-quote-text')?.textContent).toBe('Line one Line two');
    expect(pills[0].querySelector('.claudian-composer-quote-comment-badge')?.textContent).toBe('Tighten this phrasing');

    pills[0].dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    expect(panel.popover.hidden).toBe(false);
    expect(panel.popover.querySelector('.claudian-composer-quote-popover-text')?.textContent).toBe('Line one\nLine two');
    expect(panel.popover.querySelector('.claudian-composer-quote-comment-text')?.textContent).toBe('Tighten this phrasing');

    panel.popover.querySelector<HTMLButtonElement>('[aria-label="Jump to source"]')!.click();
    expect(onJumpToSource).toHaveBeenCalledWith(expect.objectContaining({ id: 'q1' }));

    pills[1].querySelector<HTMLButtonElement>('.claudian-composer-quote-action--remove')!.click();
    expect(onRemove).toHaveBeenCalledWith('q2');
  });

  it('opens an inline comment editor on pill click and commits on Enter or cancels on Escape', () => {
    panel.setQuotes([{ id: 'q1', text: 'Original passage' }]);

    panel.element.querySelector<HTMLButtonElement>('.claudian-composer-quote-pill')!.click();
    const input = panel.popover.querySelector<HTMLInputElement>('.claudian-composer-quote-comment-input')!;
    expect(input).not.toBeNull();
    input.value = 'Make it shorter';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onUpdateComment).toHaveBeenCalledWith('q1', 'Make it shorter');
    expect(panel.popover.hidden).toBe(true);

    panel.element.querySelector<HTMLButtonElement>('.claudian-composer-quote-pill')!.click();
    const editInput = panel.popover.querySelector<HTMLInputElement>('.claudian-composer-quote-comment-input')!;
    editInput.value = 'Discarded edit';
    editInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onUpdateComment).toHaveBeenCalledTimes(1);
    expect(panel.popover.hidden).toBe(true);
  });

  it('renders diff notes alongside quotes and supports editing, jumping, and removing them', () => {
    const note = {
      id: 'diff-1',
      filePath: 'src/app/Foo.ts',
      startLine: 10,
      line: 14,
      side: 'new' as const,
      body: 'Extract helper',
    };
    panel.setDiffNotes([note]);

    const pill = panel.element.querySelector('.claudian-composer-quote--diff-note')!;
    expect(pill).not.toBeNull();
    expect(pill.querySelector('.claudian-composer-quote-text')?.textContent).toBe('Foo.ts:10-14');
    expect(pill.querySelector('.claudian-composer-quote-comment-badge')?.textContent).toBe('Extract helper');

    pill.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    expect(panel.popover.hidden).toBe(false);
    expect(panel.popover.querySelector('.claudian-composer-quote-popover-meta')?.textContent).toBe('Foo.ts:10-14');
    expect(panel.popover.querySelector('.claudian-composer-quote-popover-text')?.textContent).toBe('Extract helper');

    panel.popover.querySelector<HTMLButtonElement>('[aria-label="Jump to source"]')!.click();
    expect(onJumpToDiffNote).toHaveBeenCalledWith(note);

    pill.querySelector<HTMLButtonElement>('.claudian-composer-quote-pill')!.click();
    const input = panel.popover.querySelector<HTMLInputElement>('.claudian-composer-quote-comment-input')!;
    input.value = 'Rename helper';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onUpdateDiffNote).toHaveBeenCalledWith(note, 'Rename helper');

    pill.querySelector<HTMLButtonElement>('.claudian-composer-quote-action--remove')!.click();
    expect(onRemoveDiffNote).toHaveBeenCalledWith('diff-1');
  });
});
