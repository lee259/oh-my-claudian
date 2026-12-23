/**
 * @jest-environment jsdom
 */
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

import {
  selectionMatchesRanges,
  showRangeHighlight,
  showSelectionHighlight,
} from '@/shared/components/SelectionHighlight';

class FakeHighlight extends Set<Range> {}

function createEditorView(doc = 'hello world'): EditorView {
  const parent = document.body.appendChild(document.createElement('div'));
  return new EditorView({ state: EditorState.create({ doc }), parent });
}

function flushMeasure(editorView: EditorView): void {
  (editorView as unknown as { measure: () => void }).measure();
}

function installObsidianDomHelpers(): void {
  const proto = HTMLElement.prototype as HTMLElement & {
    createDiv?: (opts?: { cls?: string; attr?: Record<string, string> }) => HTMLDivElement;
    createSpan?: (opts?: { cls?: string; text?: string }) => HTMLSpanElement;
    empty?: () => void;
  };
  if (!proto.createDiv) {
    proto.createDiv = function (opts?: { cls?: string; attr?: Record<string, string> }) {
      const div = this.ownerDocument.createElement('div');
      if (opts?.cls) div.className = opts.cls;
      if (opts?.attr) {
        for (const [k, v] of Object.entries(opts.attr)) div.setAttribute(k, v);
      }
      this.appendChild(div);
      return div;
    };
  }
  if (!proto.createSpan) {
    proto.createSpan = function (opts?: { cls?: string; text?: string }) {
      const span = this.ownerDocument.createElement('span');
      if (opts?.cls) span.className = opts.cls;
      if (opts?.text !== undefined) span.textContent = opts.text;
      this.appendChild(span);
      return span;
    };
  }
  if (!proto.empty) {
    proto.empty = function () {
      this.replaceChildren();
    };
  }
}

describe('SelectionHighlight', () => {
  let editorView: EditorView | null = null;
  let registry: Map<string, FakeHighlight>;

  beforeAll(() => {
    installObsidianDomHelpers();
  });

  beforeEach(() => {
    registry = new Map();
    (window as unknown as { Highlight: typeof FakeHighlight }).Highlight = FakeHighlight;
    (window as unknown as { CSS: { highlights: Map<string, FakeHighlight> } }).CSS = {
      highlights: registry,
    };
  });

  afterEach(() => {
    editorView?.destroy();
    editorView = null;
    document.body.replaceChildren();
    registry.clear();
  });

  it('paints the requested editor range and clears it via the returned handle', () => {
    editorView = createEditorView();

    const hide = showSelectionHighlight(editorView, 0, 5);
    flushMeasure(editorView);

    expect(editorView.scrollDOM.classList.contains('claudian-selection-host')).toBe(true);
    expect(editorView.scrollDOM.querySelector('.claudian-selection-layer')).not.toBeNull();
    expect(registry.get('claudian-selection')?.size).toBe(1);

    hide();
    expect(editorView.scrollDOM.classList.contains('claudian-selection-host')).toBe(false);
    expect(editorView.scrollDOM.querySelector('.claudian-selection-layer')).toBeNull();
    expect(registry.has('claudian-selection')).toBe(false);
  });

  it('hides the native editor selection only when it matches the stand-in range', () => {
    editorView = createEditorView();
    editorView.dispatch({ selection: { anchor: 0, head: 5 } });

    const hide = showSelectionHighlight(editorView, 0, 5);
    expect(editorView.contentDOM.classList.contains('claudian-selection-native-hidden')).toBe(true);

    editorView.dispatch({ selection: { anchor: 0, head: 3 } });
    expect(editorView.contentDOM.classList.contains('claudian-selection-native-hidden')).toBe(false);

    hide();
  });

  it('paints the range again after the editor state is replaced', () => {
    editorView = createEditorView();
    showSelectionHighlight(editorView, 0, 5);
    flushMeasure(editorView);

    editorView.setState(EditorState.create({ doc: 'second note' }));

    const hide = showSelectionHighlight(editorView, 0, 6);
    flushMeasure(editorView);
    expect(editorView.scrollDOM.classList.contains('claudian-selection-host')).toBe(true);
    expect(registry.get('claudian-selection')?.size).toBe(1);

    hide();
  });

  it('prevents an earlier owner from clearing a newer highlight on the same editor', () => {
    editorView = createEditorView();

    const firstHide = showSelectionHighlight(editorView, 0, 5);
    const secondHide = showSelectionHighlight(editorView, 6, 11);
    flushMeasure(editorView);

    firstHide();
    expect(editorView.scrollDOM.classList.contains('claudian-selection-host')).toBe(true);
    expect(registry.get('claudian-selection')?.size).toBe(1);

    secondHide();
    expect(editorView.scrollDOM.classList.contains('claudian-selection-host')).toBe(false);
    expect(registry.has('claudian-selection')).toBe(false);
  });

  it('highlights rendered DOM ranges in a host and only lets the current owner clear them', () => {
    const host = document.createElement('div');
    const paragraph = document.createElement('p');
    paragraph.textContent = 'rendered note text';
    host.appendChild(paragraph);
    document.body.appendChild(host);

    const firstRange = document.createRange();
    firstRange.setStart(paragraph.firstChild!, 0);
    firstRange.setEnd(paragraph.firstChild!, 8);

    const secondRange = document.createRange();
    secondRange.setStart(paragraph.firstChild!, 9);
    secondRange.setEnd(paragraph.firstChild!, 13);

    const firstHide = showRangeHighlight([firstRange], host);
    expect(host.classList.contains('claudian-selection-host')).toBe(true);
    expect(registry.get('claudian-selection')?.has(firstRange)).toBe(true);

    const secondHide = showRangeHighlight([secondRange], host);
    expect(registry.get('claudian-selection')?.has(firstRange)).toBe(false);
    expect(registry.get('claudian-selection')?.has(secondRange)).toBe(true);

    firstHide();
    expect(host.classList.contains('claudian-selection-host')).toBe(true);
    expect(registry.get('claudian-selection')?.has(secondRange)).toBe(true);

    secondHide();
    expect(host.classList.contains('claudian-selection-host')).toBe(false);
    expect(registry.has('claudian-selection')).toBe(false);
  });

  it('matches browser Selection ranges accurately', () => {
    const p = document.createElement('p');
    p.textContent = 'alpha beta';
    document.body.appendChild(p);
    const range = document.createRange();
    range.setStart(p.firstChild!, 0);
    range.setEnd(p.firstChild!, 5);

    const matchingSelection = {
      rangeCount: 1,
      getRangeAt: () => range.cloneRange(),
    } as unknown as Selection;
    const differentRange = document.createRange();
    differentRange.setStart(p.firstChild!, 6);
    differentRange.setEnd(p.firstChild!, 10);
    const mismatchedSelection = {
      rangeCount: 1,
      getRangeAt: () => differentRange,
    } as unknown as Selection;

    expect(selectionMatchesRanges(matchingSelection, [range])).toBe(true);
    expect(selectionMatchesRanges(mismatchedSelection, [range])).toBe(false);
  });
});
