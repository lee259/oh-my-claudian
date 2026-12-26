import { EditorState } from '@codemirror/state';
import { createMockEl } from '@test/helpers/MockElement';

import { editorSelectionEvents } from '@/features/chat/controllers/EditorSelectionEvents';
import { SelectionController } from '@/features/chat/controllers/SelectionController';
import {
  showRangeHighlight,
  showSelectionHighlight,
} from '@/shared/components/SelectionHighlight';

jest.mock('@/shared/components/SelectionHighlight', () => ({
  selectionMatchesRanges: (selection: Selection, ranges: Range[]) => (
    selection.rangeCount === ranges.length && ranges.every((range, index) => {
      const other = selection.getRangeAt(index);
      return other.startContainer === range.startContainer
        && other.startOffset === range.startOffset
        && other.endContainer === range.endContainer
        && other.endOffset === range.endOffset;
    })
  ),
  showRangeHighlight: jest.fn(),
  showSelectionHighlight: jest.fn(),
}));

function createMockDOMRange(overrides: Partial<{
  startContainer: { isConnected: boolean };
  startOffset: number;
  endContainer: { isConnected: boolean };
  endOffset: number;
}> = {}) {
  const container = { isConnected: true };
  const range: any = {
    startContainer: container,
    startOffset: 0,
    endContainer: container,
    endOffset: 0,
    ...overrides,
  };
  range.cloneRange = jest.fn(() => range);
  return range;
}

function createMockDOMSelection(text: string, anchorNode: any, focusNode?: any, range?: any) {
  const resolvedRange = range ?? createMockDOMRange();
  return {
    toString: () => text,
    anchorNode,
    focusNode: focusNode ?? anchorNode,
    rangeCount: 1,
    getRangeAt: jest.fn(() => resolvedRange),
    removeAllRanges: jest.fn(),
    _range: resolvedRange,
  };
}

function createMockEventTarget(ownerDocument = createMockEl().ownerDocument) {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const containedNodes = new Set<unknown>();
  const el: any = {
    ownerDocument,
    addEventListener: jest.fn((event: string, listener: (...args: unknown[]) => void) => {
      const handlers = listeners.get(event) ?? new Set<(...args: unknown[]) => void>();
      handlers.add(listener);
      listeners.set(event, handlers);
    }),
    removeEventListener: jest.fn((event: string, listener: (...args: unknown[]) => void) => {
      listeners.get(event)?.delete(listener);
    }),
    trigger: (event: string, eventData: unknown = {}) => {
      listeners.get(event)?.forEach(handler => handler(eventData));
    },
    contains: jest.fn((node: unknown) => node === el || containedNodes.has(node)),
    addContainedNode: (node: unknown) => {
      containedNodes.add(node);
    },
  };
  return el;
}

function createMockContextTray() {
  return {
    setItems: jest.fn(),
    clearItems: jest.fn(),
  };
}

describe('SelectionController', () => {
  let controller: SelectionController;
  let app: any;
  let contextTray: ReturnType<typeof createMockContextTray>;
  let inputEl: any;
  let focusScopeEl: any;
  let editor: any;
  let editorView: any;
  let hideEditorHighlight: jest.Mock;
  let hideRangeHighlight: jest.Mock;
  let originalDocument: any;
  let originalCSS: any;
  let selectionChanged: () => void;
  let workspaceChanged: () => void;

  beforeEach(() => {
    // Mock Highlight constructor for CSS Custom Highlight API tests
    (global as any).Highlight = jest.fn((...ranges: any[]) => ({ ranges }));
    originalCSS = (global as any).CSS;
    jest.useFakeTimers();
    hideEditorHighlight = jest.fn();
    hideRangeHighlight = jest.fn();
    (showSelectionHighlight as jest.Mock).mockReset().mockReturnValue(hideEditorHighlight);
    (showRangeHighlight as jest.Mock).mockReset().mockReturnValue(hideRangeHighlight);

    contextTray = createMockContextTray();
    inputEl = createMockEventTarget();
    const selectionHandlers = new Set<() => void>();
    inputEl.ownerDocument.addEventListener = (type: string, handler: () => void) => {
      if (type === 'selectionchange') selectionHandlers.add(handler);
    };
    inputEl.ownerDocument.removeEventListener = (type: string, handler: () => void) => {
      if (type === 'selectionchange') selectionHandlers.delete(handler);
    };
    selectionChanged = () => selectionHandlers.forEach(handler => handler());
    focusScopeEl = createMockEventTarget();
    focusScopeEl.addContainedNode(inputEl);

    editorView = {
      id: 'editor-view',
      dom: createMockEventTarget(),
      state: { selection: { main: { head: 4 } } },
      dispatch: jest.fn(),
    };
    editor = {
      getSelection: jest.fn().mockReturnValue('selected text'),
      getCursor: jest.fn((which: 'from' | 'to') => {
        if (which === 'from') return { line: 0, ch: 0 };
        return { line: 0, ch: 4 };
      }),
      posToOffset: jest.fn((pos: { line: number; ch: number }) => pos.line * 100 + pos.ch),
      cm: editorView,
    };

    const view = { editor, getMode: () => 'source', file: { path: 'notes/test.md' } };
    app = {
      workspace: {
        getActiveViewOfType: jest.fn().mockReturnValue(view),
      },
    };
    const workspaceHandlers = new Map<string, () => void>();
    app.workspace.on = (event: string, handler: () => void) => {
      workspaceHandlers.set(event, handler);
      return { event, handler };
    };
    app.workspace.offref = () => {};
    workspaceChanged = () => workspaceHandlers.get('active-leaf-change')?.();

    controller = new SelectionController(app, contextTray as any, inputEl, undefined, focusScopeEl);

    originalDocument = (global as any).document;
    (global as any).document = { activeElement: null };
  });

  afterEach(() => {
    controller.stop();
    jest.useRealTimers();
    (global as any).document = originalDocument;
    (global as any).CSS = originalCSS;
    delete (global as any).Highlight;
  });

  it('updates reading selection on its document event without a polling timer', () => {
    const doc = new EventTarget() as any;
    doc.defaultView = new EventTarget();
    doc.activeElement = null;
    const container = { ownerDocument: doc, contains: () => true };
    const anchor = {};
    doc.getSelection = jest.fn(() => createMockDOMSelection('first', anchor));
    inputEl = createMockEventTarget(doc);
    app.workspace.getActiveViewOfType.mockReturnValue({
      getMode: () => 'preview', file: { path: 'note.md' }, containerEl: container,
    });
    controller = new SelectionController(app, contextTray as any, inputEl);
    const interval = jest.spyOn(globalThis, 'setInterval');
    controller.start();
    expect(controller.getContext()?.selectedText).toBe('first');
    doc.getSelection.mockReturnValue(createMockDOMSelection('second', anchor));
    doc.dispatchEvent(new Event('selectionchange'));
    expect(controller.getContext()?.selectedText).toBe('second');
    expect(interval).not.toHaveBeenCalled();
    controller.stop();
    doc.getSelection.mockReturnValue(createMockDOMSelection('third', anchor));
    doc.dispatchEvent(new Event('selectionchange'));
    expect(controller.hasSelection()).toBe(false);
    interval.mockRestore();
  });

  it('reuses an unchanged editor selection and rereads it after the document changes', () => {
    const state = EditorState.create({ doc: 'selected text', selection: { anchor: 0, head: 13 } });
    editorView.state = { doc: state.doc, selection: state.selection };
    controller.start();
    expect(controller.getContext()?.selectedText).toBe('selected text');
    expect(editor.getSelection).toHaveBeenCalledTimes(1);

    editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();
    selectionChanged();
    expect(editor.getSelection).toHaveBeenCalledTimes(1);

    editorView.state = {
      doc: state.update({ changes: { from: 0, to: 8, insert: 'modified' } }).state.doc,
      selection: state.selection,
    };
    editor.getSelection.mockReturnValue('modified text');
    editorSelectionEvents.notify({ view: editorView, selectionSet: false, docChanged: true } as any);
    jest.runAllTicks();
    expect(controller.getContext()?.selectedText).toBe('modified text');
    expect(editor.getSelection).toHaveBeenCalledTimes(2);
    selectionChanged();
    expect(editor.getSelection).toHaveBeenCalledTimes(2);
  });

  it('updates only for the active editor and unsubscribes on stop', () => {
    controller.start();
    editor.getSelection.mockReturnValue('updated selection');
    editorSelectionEvents.notify({ view: {}, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();
    expect(controller.getContext()?.selectedText).toBe('selected text');
    editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();
    expect(controller.getContext()?.selectedText).toBe('updated selection');
    controller.stop();
    editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();
    expect(controller.hasSelection()).toBe(false);
  });

  it('moves the reading selection listener when the active document changes', () => {
    const first = new EventTarget() as any;
    const second = new EventTarget() as any;
    first.getSelection = jest.fn(() => createMockDOMSelection('first', {}));
    second.getSelection = jest.fn(() => createMockDOMSelection('second', {}));
    const view = (doc: any) => ({
      getMode: () => 'preview', file: { path: 'note.md' },
      containerEl: { ownerDocument: doc, contains: () => true },
    });
    app.workspace.getActiveViewOfType.mockReturnValue(view(first));
    controller.start();
    expect(controller.getContext()?.selectedText).toBe('first');
    app.workspace.getActiveViewOfType.mockReturnValue(view(second));
    workspaceChanged();
    expect(controller.getContext()?.selectedText).toBe('second');
    second.getSelection.mockReturnValue(createMockDOMSelection('new', {}));
    first.dispatchEvent(new Event('selectionchange'));
    expect(controller.getContext()?.selectedText).toBe('second');
    second.dispatchEvent(new Event('selectionchange'));
    expect(controller.getContext()?.selectedText).toBe('new');
  });

  it('captures a focused popout selection while the chat window is blurred', () => {
    const chatDoc = new EventTarget() as any;
    const chatWindow = new EventTarget() as any;
    chatDoc.defaultView = chatWindow;
    chatDoc.visibilityState = 'visible';
    const noteDoc = new EventTarget() as any;
    noteDoc.hasFocus = () => true;
    noteDoc.getSelection = jest.fn(() => createMockDOMSelection('first', {}));
    inputEl = createMockEventTarget(chatDoc);
    app.workspace.getActiveViewOfType.mockReturnValue({
      getMode: () => 'preview', file: { path: 'note.md' },
      containerEl: { ownerDocument: noteDoc, contains: () => true },
    });
    controller = new SelectionController(app, contextTray as any, inputEl);
    controller.start();
    chatWindow.dispatchEvent(new Event('blur'));
    noteDoc.getSelection.mockReturnValue(createMockDOMSelection('popout selection', {}));
    noteDoc.dispatchEvent(new Event('selectionchange'));
    expect(controller.getContext()?.selectedText).toBe('popout selection');
  });

  it('ignores selectionchange events while focus is inside the chat input', () => {
    const doc = new EventTarget() as any;
    doc.defaultView = new EventTarget();
    doc.visibilityState = 'visible';
    const editorChild = {};
    inputEl = createMockEventTarget(doc);
    inputEl.contains = (node: unknown) => node === inputEl || node === editorChild;
    doc.activeElement = editorChild;
    app.workspace.getActiveViewOfType.mockReturnValue({
      getMode: () => 'source',
      file: { path: 'note.md' },
      editor,
      containerEl: { ownerDocument: doc, contains: () => false },
    });
    controller = new SelectionController(app, contextTray as any, inputEl);
    controller.start();
    app.workspace.getActiveViewOfType.mockClear();

    doc.dispatchEvent(new Event('selectionchange'));
    jest.advanceTimersByTime(250);

    expect(app.workspace.getActiveViewOfType).not.toHaveBeenCalled();
  });

  it('captures selection and updates indicator', () => {
    controller.start();
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(controller.getContext()).toEqual({
      notePath: 'notes/test.md',
      mode: 'selection',
      selectedText: 'selected text',
      lineCount: 1,
      startLine: 1,
    });
    expect(contextTray.setItems).toHaveBeenLastCalledWith('editor-selection', [
      expect.objectContaining({ label: 'test', detail: '1', ariaLabel: 'notes/test.md · L1', onActivate: expect.any(Function), preview: expect.objectContaining({ content: 'selected text' }) }),
    ]);
    expect(contextTray.setItems.mock.calls[0][1][0]).not.toHaveProperty('title');

    controller.showHighlight();
    expect(showSelectionHighlight).toHaveBeenCalledWith(editorView, 0, 4);
  });

  it('clears selection immediately when deselected without input handoff intent', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    controller.showHighlight();

    editor.getSelection.mockReturnValue('');
    (global as any).document.activeElement = null;
    editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
    expect(hideEditorHighlight).toHaveBeenCalledTimes(1);
  });

  it('clears a sticky selection from the tray remove action', () => {
    controller.start();
    jest.advanceTimersByTime(250);

    const items = contextTray.setItems.mock.calls[0][1];
    items[0].onRemove();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
  });

  it('ignores editor updates while blurred and refreshes on focus', () => {
    const ownerDocument = new EventTarget() as any;
    const ownerWindow = new EventTarget() as any;
    ownerWindow.setInterval = (callback: () => void, timeout: number) =>
      globalThis.setInterval(callback, timeout) as unknown as number;
    ownerWindow.clearInterval = (handle: number) => globalThis.clearInterval(handle);
    ownerDocument.activeElement = null;
    ownerDocument.defaultView = ownerWindow;
    ownerDocument.visibilityState = 'visible';
    inputEl = createMockEventTarget(ownerDocument);
    controller = new SelectionController(app, contextTray as any, inputEl, undefined, focusScopeEl);

    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);
    const callsWhileFocused = contextTray.setItems.mock.calls.length;

    ownerWindow.dispatchEvent(new Event('blur'));
    editor.getSelection.mockReturnValue('changed while blurred');
    editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();
    expect(contextTray.setItems).toHaveBeenCalledTimes(callsWhileFocused);

    ownerWindow.dispatchEvent(new Event('focus'));
    jest.advanceTimersByTime(250);
    expect(contextTray.setItems.mock.calls.length).toBeGreaterThan(callsWhileFocused);
  });

  it('tracks the active markdown view and clears selection when it changes', () => {
    const listeners = new Map<string, () => void>();
    const markdownView = app.workspace.getActiveViewOfType();
    let markdownActive = true;
    app.workspace.getActiveViewOfType = jest.fn(() => (markdownActive ? markdownView : null));
    app.workspace.on = jest.fn((event: string, callback: () => void) => {
      listeners.set(event, callback);
      return { event, callback };
    });
    app.workspace.offref = jest.fn();
    controller = new SelectionController(app, contextTray as any, inputEl, undefined, focusScopeEl);

    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    markdownActive = false;
    listeners.get('active-leaf-change')?.();
    expect(controller.hasSelection()).toBe(false);

    contextTray.setItems.mockClear();
    jest.advanceTimersByTime(1_000);
    expect(contextTray.setItems).not.toHaveBeenCalled();

    markdownActive = true;
    listeners.get('active-leaf-change')?.();
    jest.advanceTimersByTime(250);
    expect(contextTray.setItems).toHaveBeenCalled();
  });

  it('preserves selection when focus moves into the chat sidebar', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    app.workspace.getActiveViewOfType.mockReturnValue(null);
    const sidebarButton = {};
    focusScopeEl.addContainedNode(sidebarButton);
    (global as any).document.activeElement = sidebarButton;
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection while its detached chat leaf is most recent', () => {
    const owningLeaf = {};
    app.workspace.getMostRecentLeaf = jest.fn().mockReturnValue(owningLeaf);
    controller = new SelectionController(
      app,
      contextTray as any,
      inputEl,
      undefined,
      focusScopeEl,
      undefined,
      owningLeaf as any,
    );

    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    app.workspace.getActiveViewOfType.mockReturnValue(null);
    (global as any).document.activeElement = null;
    workspaceChanged();

    expect(controller.hasSelection()).toBe(true);
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection when a relocated composer outside tab content has focus', () => {
    const contentScopeEl = createMockEventTarget();
    const composerScopeEl = createMockEventTarget();
    composerScopeEl.addContainedNode(inputEl);
    controller = new SelectionController(
      app,
      contextTray as any,
      inputEl,
      undefined,
      [contentScopeEl, composerScopeEl],
    );

    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    app.workspace.getActiveViewOfType.mockReturnValue(null);
    (global as any).document.activeElement = inputEl;
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('preserves selection when shared footer controls have focus', () => {
    const contentScopeEl = createMockEventTarget();
    const composerScopeEl = createMockEventTarget();
    const footerScopeEl = createMockEventTarget();
    const historyButton = {};
    footerScopeEl.addContainedNode(historyButton);
    controller = new SelectionController(
      app,
      contextTray as any,
      inputEl,
      undefined,
      [contentScopeEl, composerScopeEl, footerScopeEl],
    );

    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    app.workspace.getActiveViewOfType.mockReturnValue(null);
    (global as any).document.activeElement = historyButton;
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
  });

  it('shows selection highlight when focus enters shared footer controls', () => {
    const footerScopeEl = createMockEventTarget();
    controller = new SelectionController(
      app,
      contextTray as any,
      inputEl,
      undefined,
      [focusScopeEl, footerScopeEl],
    );
    controller.start();
    jest.advanceTimersByTime(250);
    (showSelectionHighlight as jest.Mock).mockClear();

    footerScopeEl.trigger('focusin', { relatedTarget: null });

    expect(showSelectionHighlight).toHaveBeenCalledWith(editorView, 0, 4);
  });

  it('does not re-show selection highlight when focus moves inside chat focus scopes', () => {
    const footerScopeEl = createMockEventTarget();
    const footerButton = {};
    footerScopeEl.addContainedNode(footerButton);
    controller = new SelectionController(
      app,
      contextTray as any,
      inputEl,
      undefined,
      [focusScopeEl, footerScopeEl],
    );
    controller.start();
    jest.advanceTimersByTime(250);
    (showSelectionHighlight as jest.Mock).mockClear();

    focusScopeEl.trigger('focusin', { relatedTarget: footerButton });

    expect(showSelectionHighlight).not.toHaveBeenCalled();
  });

  it('shows fake highlight when focus moves to another sidebar control in edit mode', () => {
    controller.start();
    jest.advanceTimersByTime(250);

    const sidebarButton = {};
    focusScopeEl.addContainedNode(sidebarButton);
    editorView.state.selection.main = { from: 0, to: 4, head: 4 };
    (global as any).document.activeElement = sidebarButton;

    controller.showHighlight();

    expect(showSelectionHighlight).toHaveBeenCalledWith(editorView, 0, 4);
    expect(hideEditorHighlight).not.toHaveBeenCalled();
  });

  it('clears selection when focus leaves markdown and the chat sidebar is not focused', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    controller.showHighlight();
    expect(controller.hasSelection()).toBe(true);

    app.workspace.getActiveViewOfType.mockReturnValue(null);
    (global as any).document.activeElement = null;
    workspaceChanged();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
    expect(hideEditorHighlight).toHaveBeenCalledTimes(1);
  });

  it('preserves selection when input focus arrives after a slow editor blur handoff', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    controller.showHighlight();

    inputEl.trigger('pointerdown');
    editor.getSelection.mockReturnValue('');
    (global as any).document.activeElement = null;

    // Simulate delayed focus handoff under UI load.
    jest.advanceTimersByTime(1250);
    expect(controller.hasSelection()).toBe(true);

    (global as any).document.activeElement = inputEl;
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(hideEditorHighlight).not.toHaveBeenCalled();
  });

  it('clears selection after handoff grace expires when input never receives focus', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    controller.showHighlight();

    inputEl.trigger('pointerdown');
    editor.getSelection.mockReturnValue('');
    (global as any).document.activeElement = null;

    jest.advanceTimersByTime(1250);
    expect(controller.hasSelection()).toBe(true);

    jest.advanceTimersByTime(750);
    expect(controller.hasSelection()).toBe(false);
    expect(hideEditorHighlight).toHaveBeenCalledTimes(1);
  });

  describe('Reading mode (preview)', () => {
    let readingView: any;
    let containerEl: any;

    beforeEach(() => {
      containerEl = {
        isConnected: true,
        ownerDocument: inputEl.ownerDocument,
        contains: jest.fn().mockReturnValue(true),
      };
      readingView = {
        editor,
        getMode: () => 'preview',
        file: { path: 'notes/reading.md' },
        containerEl,
      };
      app.workspace.getActiveViewOfType.mockReturnValue(readingView);
    });

    it('delegates preview highlight ownership to showRangeHighlight per host', () => {
      const firstHide = jest.fn();
      const secondHide = jest.fn();
      (showRangeHighlight as jest.Mock)
        .mockReturnValueOnce(firstHide)
        .mockReturnValueOnce(secondHide);
      const doc: any = { activeElement: null };
      const node = { isConnected: true, ownerDocument: doc };
      const range = createMockDOMRange({ startContainer: node, endContainer: node });
      const selection = createMockDOMSelection('selected text', node, node, range);
      doc.getSelection = jest.fn().mockReturnValue(selection);
      inputEl.ownerDocument = doc;
      focusScopeEl.ownerDocument = doc;
      containerEl.ownerDocument = doc;
      const secondInput = createMockEventTarget();
      secondInput.ownerDocument = doc;
      const second = new SelectionController(app, createMockContextTray() as any, secondInput);
      controller.start();
      second.start();
      jest.advanceTimersByTime(250);
      doc.getSelection.mockReturnValue(null);
      controller.showHighlight();
      expect(showRangeHighlight).toHaveBeenCalledWith([range], containerEl);
      second.showHighlight();
      expect(showRangeHighlight).toHaveBeenCalledTimes(2);
      controller.clear();
      expect(firstHide).toHaveBeenCalledTimes(1);
      expect(secondHide).not.toHaveBeenCalled();
      second.clear();
      expect(secondHide).toHaveBeenCalledTimes(1);
      second.dispose();
    });

    it('captures selection via document.getSelection() in reading mode', () => {
      const anchorNode = {};
      const mockSel = createMockDOMSelection('reading selection', anchorNode);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(mockSel),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      expect(controller.hasSelection()).toBe(true);
      expect(controller.getContext()).toEqual({
        notePath: 'notes/reading.md',
        mode: 'selection',
        selectedText: 'reading selection',
        lineCount: 1,
      });
      expect(contextTray.setItems).toHaveBeenLastCalledWith('editor-selection', [
        expect.objectContaining({ label: 'reading', ariaLabel: 'notes/reading.md', detail: undefined }),
      ]);
    });

    it('preserves raw reading mode text and omits line metadata', () => {
      const anchorNode = {};
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('  reading selection\nsecond line  ', anchorNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      expect(controller.getContext()).toEqual({
        notePath: 'notes/reading.md',
        mode: 'selection',
        selectedText: '  reading selection\nsecond line  ',
        lineCount: 2,
      });
      expect(contextTray.setItems).toHaveBeenLastCalledWith('editor-selection', [
        expect.objectContaining({ label: 'reading', ariaLabel: 'notes/reading.md', detail: undefined }),
      ]);
    });

    it('prefers native DOM selection in reading mode, falls back to CSS Highlight API when lost', () => {
      const anchorNode = {};
      const mockSel = createMockDOMSelection('reading selection', anchorNode);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(mockSel),
      };
      controller.start();
      jest.advanceTimersByTime(250);

      controller.showHighlight();
      expect(showRangeHighlight).not.toHaveBeenCalled();

      const differentRange: any = {
        startContainer: {}, startOffset: 0,
        endContainer: {}, endOffset: 0,
      };
      (global as any).document.getSelection = jest.fn().mockReturnValue({
        rangeCount: 1,
        getRangeAt: () => differentRange,
      });
      controller.showHighlight();

      expect(showSelectionHighlight).not.toHaveBeenCalled();
      expect(showRangeHighlight).toHaveBeenCalledWith([mockSel._range], containerEl);
    });

    it('shows CSS highlight when focus moves to another sidebar control in reading mode', () => {
      const anchorNode = {};
      const mockSel = createMockDOMSelection('reading selection', anchorNode);
      const sidebarButton = {};
      focusScopeEl.addContainedNode(sidebarButton);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(mockSel),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      (global as any).document.activeElement = sidebarButton;
      controller.showHighlight();

      expect(showRangeHighlight).toHaveBeenCalledWith([mockSel._range], containerEl);
    });

    it('clears selection when deselected in reading mode', () => {
      const anchorNode = {};
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('reading selection', anchorNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);
      expect(controller.hasSelection()).toBe(true);

      (global as any).document.getSelection.mockReturnValue(
        createMockDOMSelection('', null),
      );
      selectionChanged();

      expect(controller.hasSelection()).toBe(false);
      expect(contextTray.clearItems).toHaveBeenCalledWith('editor-selection');
    });

    it('preserves reading mode selection when input is focused', () => {
      const anchorNode = {};
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('reading selection', anchorNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);
      expect(controller.hasSelection()).toBe(true);

      (global as any).document.getSelection.mockReturnValue(
        createMockDOMSelection('', null),
      );
      (global as any).document.activeElement = inputEl;
      jest.advanceTimersByTime(250);

      expect(controller.hasSelection()).toBe(true);
    });

    it('preserves reading mode selection when sidebar gets focus', () => {
      const anchorNode = {};
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('reading selection', anchorNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);
      expect(controller.hasSelection()).toBe(true);

      app.workspace.getActiveViewOfType.mockReturnValue(null);
      const sidebarButton = {};
      focusScopeEl.addContainedNode(sidebarButton);
      (global as any).document.activeElement = sidebarButton;
      jest.advanceTimersByTime(250);

      expect(controller.hasSelection()).toBe(true);
      expect(contextTray.clearItems).not.toHaveBeenCalledWith('editor-selection');
    });

    it('clears CSS highlight when reading mode selection is deselected', () => {
      const anchorNode = {};
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('reading selection', anchorNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      (global as any).document.getSelection.mockReturnValue(null);
      controller.showHighlight();
      expect(showRangeHighlight).toHaveBeenCalled();
      (global as any).document.getSelection.mockReturnValue(
        createMockDOMSelection('', null),
      );
      selectionChanged();
      jest.advanceTimersByTime(120);

      expect(hideRangeHighlight).toHaveBeenCalledTimes(1);
    });

    it('skips CSS highlight for disconnected DOM ranges', () => {
      const anchorNode = {};
      const mockSel = createMockDOMSelection('reading selection', anchorNode);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(mockSel),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      mockSel._range.startContainer.isConnected = false;

      controller.showHighlight();
      expect(showRangeHighlight).not.toHaveBeenCalled();
    });

    it('refreshes preview ranges when the same text is reselected elsewhere', () => {
      const firstAnchorNode = {};
      const secondAnchorNode = {};
      const firstRange = createMockDOMRange({
        startContainer: { isConnected: true },
        endContainer: { isConnected: true },
        startOffset: 1,
        endOffset: 4,
      });
      const secondRange = createMockDOMRange({
        startContainer: { isConnected: true },
        endContainer: { isConnected: true },
        startOffset: 7,
        endOffset: 10,
      });
      let currentSelection = createMockDOMSelection('repeat', firstAnchorNode, undefined, firstRange);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn(() => currentSelection),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      currentSelection = createMockDOMSelection('repeat', secondAnchorNode, undefined, secondRange);
      selectionChanged();

      (global as any).document.activeElement = inputEl;
      controller.showHighlight();

      expect(showRangeHighlight).toHaveBeenCalledWith([secondRange], containerEl);
    });

    it('ignores selection outside the view container', () => {
      containerEl.contains.mockReturnValue(false);
      const anchorNode = {};
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('outside selection', anchorNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      expect(controller.hasSelection()).toBe(false);
    });

    it('uses focusNode when anchorNode is outside the view container', () => {
      const anchorNode = {};
      const focusNode = {};
      containerEl.contains.mockImplementation((node: unknown) => node === focusNode);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('reading selection', anchorNode, focusNode),
        ),
      };

      controller.start();
      jest.advanceTimersByTime(250);

      expect(controller.hasSelection()).toBe(true);
    });

    it('replaces source selection metadata when switching the same text into preview mode', () => {
      const sourceView = { editor, getMode: () => 'source', file: { path: 'notes/test.md' } };
      app.workspace.getActiveViewOfType.mockReturnValue(sourceView);

      controller.start();
      jest.advanceTimersByTime(250);

      const previewAnchorNode = {};
      readingView.file.path = 'notes/test.md';
      app.workspace.getActiveViewOfType.mockReturnValue(readingView);
      (global as any).document = {
        activeElement: null,
        getSelection: jest.fn().mockReturnValue(
          createMockDOMSelection('selected text', previewAnchorNode),
        ),
      };
      (showSelectionHighlight as jest.Mock).mockClear();

      workspaceChanged();
      controller.showHighlight();

      expect(controller.getContext()).toEqual({
        notePath: 'notes/test.md',
        mode: 'selection',
        selectedText: 'selected text',
        lineCount: 1,
      });
      expect(showSelectionHighlight).not.toHaveBeenCalled();
    });
  });

  it('coalesces rapid drag selection updates into a single read after debounce and flushes on demand', () => {
    let selected = '';
    editor.getSelection.mockImplementation(() => selected);
    editorView.state = { doc: { id: 1 }, selection: { id: 1 } };

    controller.start();
    editor.getSelection.mockClear();

    for (let i = 1; i <= 10; i++) {
      selected = `drag-${i}`;
      editorView.state = { doc: { id: 1 }, selection: { id: i + 1 } };
      editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
      jest.runAllTicks();
    }

    // No synchronous reads during drag burst
    expect(editor.getSelection).not.toHaveBeenCalled();

    // Debounce fires once with the final selection
    jest.advanceTimersByTime(120);
    expect(editor.getSelection).toHaveBeenCalledTimes(1);
    expect(controller.getContext()?.selectedText).toBe('drag-10');

    // Immediate flush when getContext() is called mid-debounce
    editor.getSelection.mockClear();
    selected = 'final-flush';
    editorView.state = { doc: { id: 1 }, selection: { id: 99 } };
    editorSelectionEvents.notify({ view: editorView, selectionSet: true, docChanged: false } as any);
    jest.runAllTicks();
    expect(editor.getSelection).not.toHaveBeenCalled();
    expect(controller.getContext()?.selectedText).toBe('final-flush');
    expect(editor.getSelection).toHaveBeenCalledTimes(1);
  });

});
