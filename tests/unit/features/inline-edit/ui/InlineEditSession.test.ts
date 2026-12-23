import { Text } from '@codemirror/state';
import { createMockEl } from '@test/helpers/MockElement';
import { Notice } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { InlineEditSession } from '@/features/inline-edit/ui/InlineEditModal';
import { showSelectionHighlight } from '@/shared/components/SelectionHighlight';
import { VaultMentionDataProvider } from '@/shared/mention/VaultMentionDataProvider';

jest.mock('@/shared/components/SelectionHighlight', () => ({
  showSelectionHighlight: jest.fn(() => jest.fn()),
}));

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

function createSession() {
  const sourceDoc = Text.of(['hello']);
  const editorView: any = {
    dispatch: jest.fn(),
    dom: createMockEl(),
    focus: jest.fn(),
    state: { doc: sourceDoc },
  };
  const editor = {
    getCursor: jest.fn((which: string) => which === 'from'
      ? { line: 0, ch: 0 }
      : { line: 0, ch: 5 }),
    getSelection: jest.fn(() => 'hello'),
    replaceRange: jest.fn(),
  };
  const service = {
    cancel: jest.fn(),
    continueConversation: jest.fn(),
    editText: jest.fn(),
    resetConversation: jest.fn(),
    setModelOverride: jest.fn(),
  };
  jest.spyOn(ProviderRegistry, 'createInlineEditService').mockReturnValue(service as any);
  const resolve = jest.fn();
  const plugin: any = {
    providerHost: {},
    settings: { hiddenProviderCommands: {} },
    getView: jest.fn(() => null),
  };
  const app: any = {
    metadataCache: {},
    vault: {
      getMarkdownFiles: jest.fn(() => []),
      offref: jest.fn(),
      on: jest.fn((name: string, callback: () => void) => ({ name, callback })),
    },
  };
  const session = new InlineEditSession(
    app,
    plugin,
    editorView,
    editor as any,
    { mode: 'selection', selectedText: 'hello' },
    'note.md',
    () => [],
    resolve,
    { providerId: 'claude' },
  );
  Object.assign(session as any, {
    editedText: 'world',
    sourceSnapshot: { doc: sourceDoc, from: 0, to: 5, text: 'hello' },
  });
  return { app, editor, editorView, resolve, service, session, sourceDoc };
}

describe('InlineEditSession', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('clears the stand-in selection highlight when rejected', () => {
    const hide = jest.fn();
    (showSelectionHighlight as jest.Mock).mockReturnValueOnce(hide);
    const { editorView, resolve, session } = createSession();
    (session as any).selFrom = 0;
    (session as any).selTo = 5;
    (session as any).updateSelectionHighlight();
    expect(showSelectionHighlight).toHaveBeenCalledWith(editorView, 0, 5);

    session.reject();

    expect(hide).toHaveBeenCalledTimes(1);
    expect(editorView.focus).toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith({ decision: 'reject' });
  });

  it('refuses a result when the captured source document changed', () => {
    const { editor, editorView, resolve, session } = createSession();
    editorView.state.doc = Text.of(['HELLO']);

    session.accept();

    expect(editor.replaceRange).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith({ decision: 'reject' });
    expect(Notice).toHaveBeenCalledWith(
      'Inline edit was not applied because the source document or selection changed.',
    );
  });

  it('settles, edits, and focuses only once', () => {
    const { editor, editorView, resolve, session } = createSession();

    session.accept();
    session.accept();
    session.reject();

    expect(editor.replaceRange).toHaveBeenCalledTimes(1);
    expect(editorView.focus).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ decision: 'accept', editedText: 'world' });
  });

  it('scopes keyboard handling to its preview or editor DOM', () => {
    const { editorView, session } = createSession();
    const preview = createMockEl();
    const previewChild = createMockEl('button');
    const outside = createMockEl();
    preview.appendChild(previewChild);
    (session as any).containerEl = preview;

    expect((session as any).isKeyboardEventInContext({ target: previewChild })).toBe(true);
    expect((session as any).isKeyboardEventInContext({ target: editorView.dom })).toBe(true);
    expect((session as any).isKeyboardEventInContext({ target: outside })).toBe(false);
  });

  it('refreshes mention caches from vault events while the session is open', () => {
    const filesDirty = jest.spyOn(VaultMentionDataProvider.prototype, 'markFilesDirty');
    const foldersDirty = jest.spyOn(VaultMentionDataProvider.prototype, 'markFoldersDirty');
    const { app, session } = createSession();

    session.show();
    const handlers = new Map<string, () => void>(
      app.vault.on.mock.calls.map(([name, callback]: [string, () => void]) => [name, callback]),
    );
    handlers.get('create')?.();
    expect(filesDirty).toHaveBeenCalledTimes(1);
    expect(foldersDirty).toHaveBeenCalledTimes(1);

    handlers.get('modify')?.();
    expect(filesDirty).toHaveBeenCalledTimes(2);
    expect(foldersDirty).toHaveBeenCalledTimes(1);

    (session as any).cleanup();
    expect(app.vault.offref).toHaveBeenCalledTimes(4);
  });

  it('ignores a provider result that arrives after the session is rejected', async () => {
    const { editorView, resolve, service, session } = createSession();
    const result = createDeferred<{ success: true; editedText: string }>();
    service.editText.mockReturnValue(result.promise);
    Object.assign(session as any, {
      editedText: null,
      inputEl: Object.assign(createMockEl('input'), { value: 'rewrite' }),
      spinnerEl: createMockEl(),
    });

    const generation = (session as any).generate();
    await Promise.resolve();
    session.reject();
    editorView.dispatch.mockClear();
    result.resolve({ success: true, editedText: 'world' });
    await generation;

    expect(editorView.dispatch).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ decision: 'reject' });
  });

  it('rejects a provider result before previewing when its source snapshot changed', async () => {
    const { editorView, resolve, service, session } = createSession();
    const result = createDeferred<{ success: true; editedText: string }>();
    service.editText.mockReturnValue(result.promise);
    const showDiff = jest.fn();
    Object.assign(session as any, {
      editedText: null,
      inputEl: Object.assign(createMockEl('input'), { value: 'rewrite' }),
      showDiffInPlace: showDiff,
      spinnerEl: createMockEl(),
    });

    const generation = (session as any).generate();
    await Promise.resolve();
    editorView.state.doc = Text.of(['changed']);
    result.resolve({ success: true, editedText: 'world' });
    await generation;

    expect(showDiff).not.toHaveBeenCalled();
    expect(resolve).toHaveBeenCalledWith({ decision: 'reject' });
    expect(Notice).toHaveBeenCalledWith(
      'Inline edit was not applied because the source document or selection changed.',
    );
  });

  it('leaves clarification mode after provider continuity is invalidated', async () => {
    const { service, session } = createSession();
    service.continueConversation.mockResolvedValue({
      error: 'The provider environment changed. Start a new inline edit.',
      resetRequired: true,
      success: false,
    });
    const inputEl = Object.assign(createMockEl('input'), {
      disabled: false,
      focus: jest.fn(),
      placeholder: '',
      value: 'continue',
    });
    Object.assign(session as any, {
      inputEl,
      isConversing: true,
      spinnerEl: createMockEl(),
    });

    await (session as any).generate();

    expect((session as any).isConversing).toBe(false);
    expect(inputEl.placeholder).toContain('provider environment changed');
  });
});
