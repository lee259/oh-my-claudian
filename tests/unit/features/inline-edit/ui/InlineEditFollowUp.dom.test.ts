/** @jest-environment jsdom */
import { Compartment } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import { waitFor } from '@testing-library/dom';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { InlineEditSession } from '@/features/inline-edit/ui/InlineEditModal';

jest.mock('@/shared/components/SelectionHighlight', () => ({ showSelectionHighlight: jest.fn(() => jest.fn()) }));
jest.mock('@/shared/mention/MentionDropdownController', () => ({ MentionDropdownController: jest.fn().mockImplementation(() => ({ handleKeydown: () => false, handleInputChange: jest.fn(), destroy: jest.fn() })) }));
jest.mock('@/shared/components/SlashCommandDropdown', () => ({ SlashCommandDropdown: jest.fn().mockImplementation(() => ({ handleKeydown: () => false, destroy: jest.fn() })) }));

jest.mock('@/features/inline-edit/ui/inlineEditMarkdownPreview', () => ({
  renderInlineEditMarkdownPreview: async ({ container, markdown }: { container: HTMLElement; markdown: string }) => {
    container.textContent = markdown;
  },
}));

const views: EditorView[] = [];

beforeAll(() => {
  HTMLElement.prototype.empty = function () { this.replaceChildren(); };
});

afterEach(() => {
  jest.restoreAllMocks();
  views.splice(0).forEach(view => view.destroy());
  document.body.replaceChildren();
});

async function preview(cursor = false, block?: string) {
  const dom = document.body.createDiv();
  const render = new Compartment();
  const doc = block ?? 'draft';
  const editorView = new EditorView({ doc, parent: dom, extensions: render.of([]) });
  const column = block ? editorView.state.doc.line(3).length : 5;
  views.push(editorView);
  const editor = {
    getSelection: () => 'draft',
    getCursor: (which: string) => ({ line: 0, ch: which === 'from' ? 0 : 5 }),
    replaceRange: jest.fn(),
  };
  const service = {
    editText: jest.fn().mockResolvedValue({ success: true, editedText: 'First' }),
    continueConversation: jest.fn(), setModelOverride: jest.fn(), cancel: jest.fn(), resetConversation: jest.fn(),
  };
  jest.spyOn(ProviderRegistry, 'createInlineEditService').mockReturnValue(service as any);
  const app = { vault: { on: jest.fn(), offref: jest.fn(), getFiles: jest.fn(() => []), getAllLoadedFiles: jest.fn(() => []), getMarkdownFiles: () => [] }, metadataCache: {} };
  const plugin = { providerHost: {}, settings: { hiddenProviderCommands: {} } };
  const settled = jest.fn();
  const session = new InlineEditSession(app as any, plugin as any, editorView, editor as any,
    cursor ? { mode: 'cursor', cursorContext: {
      line: block ? 2 : 0, column, beforeCursor: 'draft', afterCursor: '', isInbetween: column === 0,
    } } : { mode: 'selection', selectedText: 'draft' }, 'note.md', () => [], settled, { providerId: 'claude' });
  session.show();
  if (block) {
    // Live Preview replaces the whole block when the note loses focus.
    const replacement = Decoration.replace({ block: true }).range(
      editorView.state.doc.line(2).from, editorView.state.doc.line(4).to,
    );
    editorView.dispatch({ effects: render.reconfigure(EditorView.decorations.of(Decoration.set(replacement))) });
    expect(dom.querySelector('input')).toBeTruthy();
  }
  function send(text: string) {
    const input = dom.querySelector('input')!;
    input.value = text;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  }
  send('Improve');
  await waitFor(() => expect(dom.querySelector('.claudian-inline-preview-actions')).toBeTruthy());
  expect(dom.querySelector('input')?.value).toBe('');
  return { dom, editor, editorView, service, settled, send, session, vault: app.vault };
}

it('does not enumerate vault files for a plain edit or an email in a follow-up', async () => {
  const { send, service, vault, session } = await preview();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(vault.getFiles).not.toHaveBeenCalled();
  expect(vault.getAllLoadedFiles).not.toHaveBeenCalled();
  service.continueConversation.mockResolvedValue({ success: true, editedText: 'Second' });
  send('Keep author@example.org');
  await waitFor(() => expect(service.continueConversation).toHaveBeenCalledWith('Keep author@example.org', []));
  expect(vault.getFiles).not.toHaveBeenCalled();
  session.reject();
});

it('keeps the proposal through questions and only writes the revised proposal on acceptance', async () => {
  const { dom, editor, service, send, settled } = await preview();
  service.continueConversation.mockResolvedValueOnce({ success: true, clarification: 'Because' })
    .mockResolvedValueOnce({ success: true, editedText: 'Second' });
  send('Why?');
  expect(dom.querySelector<HTMLButtonElement>('.accept')?.disabled).toBe(true);
  await waitFor(() => expect(dom.querySelector('input')?.disabled).toBe(false));
  expect(settled).not.toHaveBeenCalled();
  await waitFor(() => expect(dom.querySelector('.claudian-inline-agent-reply')?.textContent).toBe('Because'));
  expect(dom.querySelector('.claudian-inline-diff-preview-body')?.textContent).toContain('First');
  send('Shorten');
  await waitFor(() => expect(dom.querySelector('input')?.disabled).toBe(false));
  expect(service.continueConversation.mock.calls).toEqual([['Why?', []], ['Shorten', []]]);
  expect(editor.replaceRange).not.toHaveBeenCalled();
  send('');
  expect(editor.replaceRange).toHaveBeenCalledWith('Second', expect.anything(), expect.anything());
});

it('rejects a changed source before sending a follow-up', async () => {
  const { editor, editorView, service, send, settled } = await preview();
  editorView.dispatch({ changes: { from: 0, to: 5, insert: 'other' } });
  send('Shorten');
  expect(service.continueConversation).not.toHaveBeenCalled();
  expect(settled).toHaveBeenCalledWith({ decision: 'reject' });
  expect(editor.replaceRange).not.toHaveBeenCalled();
});

it('keeps the last proposal available after a failed revision', async () => {
  const { dom, editor, service, send } = await preview();
  service.continueConversation.mockResolvedValueOnce({ success: false, error: 'Failed', resetRequired: true });
  send('Try again');
  await waitFor(() => expect(dom.querySelector<HTMLButtonElement>('.accept')?.disabled).toBe(false));
  dom.querySelector<HTMLButtonElement>('.accept')!.click();
  expect(editor.replaceRange).toHaveBeenCalledWith('First', expect.anything(), expect.anything());
});

it('revises an insertion at the original cursor without replacing adjacent text', async () => {
  const { dom, editor, service, send } = await preview(true);
  service.continueConversation.mockResolvedValueOnce({ success: true, insertedText: '\n revised\n' });
  send('Shorten');
  await waitFor(() => expect(dom.querySelector('input')?.disabled).toBe(false));
  send('');
  const cursor = { line: 0, ch: 5 };
  expect(editor.replaceRange).toHaveBeenCalledWith(' revised', cursor, cursor);
});

it('ignores acceptance and duplicate submission while revising and drops late replies on Escape', async () => {
  const { editorView, editor, service, send, session, settled } = await preview();
  service.continueConversation.mockResolvedValueOnce({ success: true, editedText: 'Late' });
  send('Change');
  send('Duplicate');
  session.accept();
  expect(settled).not.toHaveBeenCalled();
  editorView.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await Promise.resolve();
  expect(service.continueConversation).toHaveBeenCalledTimes(1);
  expect(settled).toHaveBeenCalledWith({ decision: 'reject' });
  expect(editor.replaceRange).not.toHaveBeenCalled();
});

it('promotes the inline edit instruction and selection to sidebar chat without modifying the note', async () => {
  const { dom, editor, settled } = await preview();
  const promoteBtn = dom.querySelector<HTMLButtonElement>('.claudian-inline-promote-btn');
  expect(promoteBtn).not.toBeNull();
  promoteBtn!.click();

  expect(settled).toHaveBeenCalledWith({
    decision: 'chat',
    chatHandoff: {
      instruction: 'Improve',
      selectedText: 'draft',
    },
  });
  expect(editor.replaceRange).not.toHaveBeenCalled();
});

it('does not hand off an in-flight request and uses the next typed instruction', async () => {
  const { dom, service, send, settled } = await preview();
  const promote = dom.querySelector<HTMLButtonElement>('.claudian-inline-promote-btn')!;
  let finish!: () => void;
  service.continueConversation.mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ success: true, editedText: 'Revised' });
  }));
  send('Revise');
  promote.click();
  expect(settled).not.toHaveBeenCalled();
  finish();
  await waitFor(() => expect(dom.querySelector('input')?.disabled).toBe(false));
  dom.querySelector('input')!.value = 'Explain instead';
  promote.click();
  promote.click();
  expect(settled).toHaveBeenCalledTimes(1);
  expect(settled).toHaveBeenCalledWith({
    decision: 'chat', chatHandoff: { instruction: 'Explain instead', selectedText: 'draft' },
  });
});

it.each(['E = mc', ''])('keeps insertion and review visible inside a rendered block containing "%s"', async line => {
  const { dom, editor } = await preview(true, ['Before', '$$', line, '$$', 'After'].join('\n'));
  dom.querySelector<HTMLButtonElement>('.accept')!.click();
  const position = { line: 2, ch: line.length };
  expect(editor.replaceRange).toHaveBeenCalledWith('First', position, position);
});
