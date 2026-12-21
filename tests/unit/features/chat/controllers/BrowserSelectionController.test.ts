/** @jest-environment jsdom */

import { BrowserSelectionController } from '@/features/chat/controllers/BrowserSelectionController';

function createMockContextTray() {
  return {
    setItems: jest.fn(),
    clearItems: jest.fn(),
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('BrowserSelectionController', () => {
  let controller: BrowserSelectionController;
  let app: any;
  let contextTray: ReturnType<typeof createMockContextTray>;
  let inputEl: HTMLTextAreaElement;
  let containerEl: HTMLElement;
  let browserView: any;
  let selectionText = 'selected web snippet';
  let getSelectionSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    selectionText = 'selected web snippet';

    contextTray = createMockContextTray();
    inputEl = document.createElement('textarea');
    document.body.appendChild(inputEl);
    containerEl = document.createElement('div');
    const selectionAnchor = document.createElement('span');
    containerEl.appendChild(selectionAnchor);

    getSelectionSpy = jest.spyOn(document, 'getSelection').mockImplementation(() => ({
      toString: () => selectionText,
      anchorNode: selectionAnchor,
      focusNode: selectionAnchor,
    } as unknown as Selection));

    browserView = {
      getViewType: () => 'surfing-view',
      getDisplayText: () => 'Surfing',
      containerEl,
      currentUrl: 'https://example.com',
    };

    app = {
      workspace: {
        activeLeaf: { view: browserView },
        getMostRecentLeaf: jest.fn(() => ({ view: browserView })),
      },
    };

    controller = new BrowserSelectionController(app, contextTray as any, inputEl);
  });

  afterEach(() => {
    controller.stop();
    inputEl.remove();
    getSelectionSpy.mockRestore();
    jest.useRealTimers();
  });

  it.each(['navigate', 'replace', 'switch', 'stop', 'handoff', 'unchanged'])(
    'checks the source of a delayed webview selection after %s',
    async action => {
      selectionText = '';
      let finish!: (value: string) => void;
      const pending = new Promise<string>(resolve => { finish = resolve; });
      let url = 'https://example.com/first';
      const frame = Object.assign(document.createElement('webview'), {
        getURL: () => url,
        executeJavaScript: jest.fn(() => pending),
      });
      containerEl.appendChild(frame);
      controller.start();
      jest.advanceTimersByTime(250);
      expect(frame.executeJavaScript).toHaveBeenCalledTimes(1);
      if (action === 'navigate') url = 'https://example.com/second';
      if (action === 'replace') frame.remove();
      if (action === 'switch') app.workspace.getMostRecentLeaf.mockReturnValue({ view: { containerEl: document.createElement('div') } });
      if (action === 'stop') controller.stop();
      if (action === 'handoff') {
        inputEl.focus();
        app.workspace.getMostRecentLeaf.mockReturnValue({ view: { containerEl: document.body } });
        app.workspace.getLeavesOfType = () => [{ view: browserView }];
      }
      finish('text from first');
      await jest.advanceTimersByTimeAsync(0);
      const original = expect.objectContaining({ selectedText: 'text from first', url: 'https://example.com/first' });
      expect(controller.getContext()).toEqual(action === 'handoff' || action === 'unchanged' ? original : null);
    },
  );

  it('captures browser selection and updates indicator', async () => {
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(controller.getContext()).toEqual({
      source: 'browser:https://example.com',
      selectedText: 'selected web snippet',
      title: 'Surfing',
      url: 'https://example.com',
    });
    expect(contextTray.setItems).toHaveBeenLastCalledWith('browser-selection', [
      expect.objectContaining({
        label: 'example.com · Surfing',
        preview: expect.objectContaining({ heading: 'Surfing · https://example.com/', content: selectionText }),
      }),
    ]);
    expect(contextTray.setItems.mock.calls[0][1][0]).not.toHaveProperty('title');
  });

  it('polls only while a browser-like leaf is active', async () => {
    const listeners = new Map<string, () => void>();
    let activeView: any = browserView;
    app.workspace.getMostRecentLeaf = jest.fn(() => ({ view: activeView }));
    app.workspace.on = jest.fn((event: string, callback: () => void) => {
      listeners.set(event, callback);
      return { event, callback };
    });
    app.workspace.offref = jest.fn();

    controller = new BrowserSelectionController(app, contextTray as any, inputEl);
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(contextTray.setItems).toHaveBeenCalled();

    activeView = {
      getViewType: () => 'markdown',
      containerEl: document.createElement('div'),
    };
    listeners.get('active-leaf-change')?.();
    expect(controller.hasSelection()).toBe(false);

    contextTray.setItems.mockClear();
    jest.advanceTimersByTime(1_000);
    await flushMicrotasks();
    expect(contextTray.setItems).not.toHaveBeenCalled();

    activeView = browserView;
    listeners.get('active-leaf-change')?.();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(contextTray.setItems).toHaveBeenCalled();
  });

  it('does not attach a Markdown selection as browser context when the note embeds a page', async () => {
    browserView.getViewType = () => 'markdown';
    delete browserView.currentUrl;
    const frame = document.createElement('iframe');
    frame.src = 'https://example.com/embed';
    containerEl.appendChild(frame);

    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(controller.getContext()).toBeNull();
    expect(contextTray.setItems).not.toHaveBeenCalled();
  });

  it('attributes selected frame text to the frame that owns it', async () => {
    browserView.getViewType = () => 'markdown';
    delete browserView.currentUrl;
    selectionText = '';
    document.body.appendChild(containerEl);
    try {
      for (const id of ['first', 'second']) {
        const frame = document.createElement('iframe');
        frame.src = `about:blank#${id}`;
        containerEl.appendChild(frame);
        if (id === 'first') continue;
        const doc = frame.contentDocument!;
        doc.open();
        doc.write('<body>selected frame text</body>');
        doc.close();
        const range = doc.createRange();
        range.selectNodeContents(doc.body);
        doc.getSelection()!.addRange(range);
      }
      controller.start();
      jest.advanceTimersByTime(250);
      await flushMicrotasks();
      expect(controller.getContext()).toMatchObject({
        selectedText: 'selected frame text',
        url: 'about:blank#second',
      });
    } finally {
      containerEl.remove();
    }
  });

  it('previews multiline web text without exposing URL credentials, query or fragment', async () => {
    browserView.currentUrl = 'https://user:secret@example.com/article?key=hidden#section';
    selectionText = 'line 1\nline 2';
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(contextTray.setItems).toHaveBeenLastCalledWith('browser-selection', [
      expect.objectContaining({ preview: expect.objectContaining({ heading: 'Surfing · https://example.com/article', content: selectionText }) }),
    ]);
  });

  it('clears selection when text is deselected and input is not focused', async () => {
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(controller.hasSelection()).toBe(true);

    selectionText = '';
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('browser-selection');
  });

  it('keeps selection while input is focused', async () => {
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(controller.hasSelection()).toBe(true);

    selectionText = '';
    inputEl.focus();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(controller.hasSelection()).toBe(true);
  });

  it('clears selection when clear is called', async () => {
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();
    expect(controller.hasSelection()).toBe(true);

    controller.clear();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('browser-selection');
  });

  it('clears selection from the tray remove action', async () => {
    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    const items = contextTray.setItems.mock.calls[0][1];
    items[0].onRemove();

    expect(controller.hasSelection()).toBe(false);
    expect(contextTray.clearItems).toHaveBeenCalledWith('browser-selection');
  });

  it('handles polling errors without unhandled rejection', async () => {
    const extractSpy = jest.spyOn(controller as any, 'extractSelectedText')
      .mockRejectedValueOnce(new Error('poll failed'));

    controller.start();
    jest.advanceTimersByTime(250);
    await flushMicrotasks();

    expect(extractSpy).toHaveBeenCalled();
    expect(controller.hasSelection()).toBe(false);
  });
});
