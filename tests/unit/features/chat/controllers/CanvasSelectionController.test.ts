import { createMockEl } from '@test/helpers/MockElement';

import { CanvasSelectionController } from '@/features/chat/controllers/CanvasSelectionController';

function createMockContextTray() {
  return {
    setItems: jest.fn(),
    clearItems: jest.fn(),
  };
}

function createMockCanvasNode(id: string) {
  return { id };
}

describe('CanvasSelectionController', () => {
  let controller: CanvasSelectionController;
  let app: any;
  let contextTray: ReturnType<typeof createMockContextTray>;
  let inputEl: any;
  let canvasView: any;
  let originalDocument: any;

  beforeEach(() => {
    jest.useFakeTimers();

    contextTray = createMockContextTray();
    inputEl = createMockEl();

    const node1 = createMockCanvasNode('abc123');
    const node2 = createMockCanvasNode('def456');

    canvasView = {
      getViewType: () => 'canvas',
      canvas: {
        selection: new Set([node1, node2]),
      },
      file: { path: 'my-canvas.canvas' },
    };

    app = {
      workspace: {
        getActiveViewOfType: jest.fn().mockReturnValue(null),
        getMostRecentLeaf: jest.fn().mockReturnValue({ view: canvasView }),
        getLeavesOfType: jest.fn().mockReturnValue([{ view: canvasView }]),
      },
    };

    controller = new CanvasSelectionController(app, contextTray as any, inputEl);

    originalDocument = (global as any).document;
    (global as any).document = { activeElement: null };
  });

  afterEach(() => {
    controller.stop();
    jest.useRealTimers();
    (global as any).document = originalDocument;
  });

  it('captures canvas selection and updates indicator', () => {
    controller.start();
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(controller.getContext()).toEqual({
      canvasPath: 'my-canvas.canvas',
      nodeIds: expect.arrayContaining(['abc123', 'def456']),
    });
    expect(contextTray.setItems).toHaveBeenLastCalledWith('canvas-selection', [
      expect.objectContaining({ label: 'my-canvas.canvas · 2 nodes', preview: expect.objectContaining({ heading: 'my-canvas.canvas', content: 'abc123\ndef456' }) }),
    ]);
    expect(contextTray.setItems.mock.calls[0][1][0]).not.toHaveProperty('title');
  });

  it('previews card text and file names without changing submitted node IDs', () => {
    canvasView.canvas.selection = new Set([
      { id: 'text', text: 'First line\nSecond line' },
      { id: 'ref', file: { path: 'Notes/Sketch.md' } },
      { id: 'group', label: 'Next steps' },
    ]);
    controller.start();
    jest.advanceTimersByTime(250);
    expect(contextTray.setItems.mock.calls[0][1][0].preview.content).toBe('First line\nNotes/Sketch.md\nNext steps');
    expect(controller.getContext()?.nodeIds).toEqual(['text', 'ref', 'group']);
  });

  it('shows node ID for single selection', () => {
    const singleNode = createMockCanvasNode('single1');
    canvasView.canvas.selection = new Set([singleNode]);

    controller.start();
    jest.advanceTimersByTime(250);

    expect(controller.getContext()?.nodeIds).toEqual(['single1']);
    expect(contextTray.setItems).toHaveBeenLastCalledWith('canvas-selection', [
      expect.objectContaining({ label: 'my-canvas.canvas · 1 node' }),
    ]);
  });

  it('clears selection when no nodes selected and input not focused', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    canvasView.canvas.selection = new Set();
    (global as any).document.activeElement = null;

    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('canvas-selection');
  });

  it('preserves selection when input is focused (sticky)', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    canvasView.canvas.selection = new Set();
    (global as any).document.activeElement = inputEl;

    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(true);
    expect(contextTray.clearItems).not.toHaveBeenCalledWith('canvas-selection');
  });

  it('returns null context when no selection', () => {
    canvasView.canvas.selection = new Set();
    controller.start();
    jest.advanceTimersByTime(250);

    expect(controller.getContext()).toBeNull();
  });

  it('does not update when selection unchanged', () => {
    controller.start();
    jest.advanceTimersByTime(250);

    contextTray.setItems.mockClear();

    jest.advanceTimersByTime(250);

    expect(contextTray.setItems).not.toHaveBeenCalled();
  });

  it('prefers active canvas leaf when multiple canvases are open', () => {
    const activeNode = createMockCanvasNode('active-node');
    const inactiveNode = createMockCanvasNode('inactive-node');
    const inactiveCanvasView = {
      getViewType: () => 'canvas',
      canvas: { selection: new Set([inactiveNode]) },
      file: { path: 'inactive.canvas' },
    };
    const activeCanvasView = {
      getViewType: () => 'canvas',
      canvas: { selection: new Set([activeNode]) },
      file: { path: 'active.canvas' },
    };

    app.workspace.getLeavesOfType.mockReturnValue([
      { view: inactiveCanvasView },
      { view: activeCanvasView },
    ]);
    app.workspace.getMostRecentLeaf.mockReturnValue({ view: activeCanvasView });

    controller.start();
    jest.advanceTimersByTime(250);

    expect(controller.getContext()).toEqual({
      canvasPath: 'active.canvas',
      nodeIds: ['active-node'],
    });
  });

  it('polls only while a canvas leaf is active', () => {
    const listeners = new Map<string, () => void>();
    const markdownView = { getViewType: () => 'markdown' };
    let activeView: any = markdownView;
    app.workspace.getMostRecentLeaf = jest.fn(() => ({ view: activeView }));
    app.workspace.on = jest.fn((event: string, callback: () => void) => {
      listeners.set(event, callback);
      return { event, callback };
    });
    app.workspace.offref = jest.fn();

    controller = new CanvasSelectionController(app, contextTray as any, inputEl);
    controller.start();
    jest.advanceTimersByTime(500);
    expect(contextTray.setItems).not.toHaveBeenCalled();

    activeView = canvasView;
    listeners.get('active-leaf-change')?.();
    jest.advanceTimersByTime(250);
    expect(contextTray.setItems).toHaveBeenCalled();

    activeView = markdownView;
    listeners.get('active-leaf-change')?.();
    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('canvas-selection');
  });

  it('clears the previous selection when another view becomes active', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    app.workspace.getMostRecentLeaf.mockReturnValue({ view: { getViewType: () => 'markdown' } });
    jest.advanceTimersByTime(250);
    expect(controller.getContext()).toBeNull();
  });

  it('keeps selection while focus moves to this chat and clears it when the canvas closes', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    const focusedChild = {};
    inputEl.contains = jest.fn().mockReturnValue(true);
    inputEl.ownerDocument = { activeElement: focusedChild };
    app.workspace.getMostRecentLeaf.mockReturnValue({ view: { containerEl: { contains: (el: unknown) => el === inputEl } } });
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);
    app.workspace.getLeavesOfType.mockReturnValue([]);
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(false);
  });

  it('handles no canvas view gracefully', () => {
    app.workspace.getMostRecentLeaf.mockReturnValue(null);
    app.workspace.getLeavesOfType.mockReturnValue([]);

    controller.start();
    jest.advanceTimersByTime(250);

    expect(controller.hasSelection()).toBe(false);
    expect(controller.getContext()).toBeNull();
  });

  it('clear() resets state and indicator', () => {
    controller.start();
    jest.advanceTimersByTime(250);
    expect(controller.hasSelection()).toBe(true);

    controller.clear();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('canvas-selection');
  });

  it('clears selection from the tray remove action', () => {
    controller.start();
    jest.advanceTimersByTime(250);

    const items = contextTray.setItems.mock.calls[0][1];
    items[0].onRemove();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('canvas-selection');
  });
});
