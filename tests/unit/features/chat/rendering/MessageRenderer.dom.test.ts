/** @jest-environment jsdom */

import '@/providers';

import { getByRole, queryByRole } from '@testing-library/dom';
import { Component, loadMermaid, MarkdownPreviewRenderer, MarkdownRenderer } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import { projectTranscript } from '@/core/transcript/TranscriptProjection';
import type { ChatMessage, ContentBlock, ToolCallInfo } from '@/core/types';
import { StreamController, type StreamControllerDeps } from '@/features/chat/controllers/StreamController';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { createThinkingBlock, finalizeThinkingBlock } from '@/features/chat/rendering/ThinkingBlockRenderer';
import { renderToolCall, updateToolCallResult } from '@/features/chat/rendering/ToolCallRenderer';
import { ChatState } from '@/features/chat/state/ChatState';
import type { FeatureHost } from '@/features/FeatureHost';
import { setLocale } from '@/i18n/i18n';

HTMLElement.prototype.empty = function empty(): void { this.replaceChildren(); };
HTMLElement.prototype.setText = function setText(text: string): void { this.textContent = text; };
HTMLElement.prototype.appendText = function appendText(text: string): void { this.append(text); };

function createTurn(
  providerId: ProviderId = 'claude',
  onSaveReply?: (markdown: string) => void,
  onFork?: (messageId: string) => Promise<void>,
) {
  const messagesEl = document.createElement('div');
  document.body.appendChild(messagesEl);
  const component = new Component();
  const renderer = new MessageRenderer(
    { app: {}, settings: {} } as FeatureHost, component, messagesEl, undefined, onFork,
    () => ProviderRegistry.getCapabilities(providerId), undefined, undefined, undefined, undefined, onSaveReply,
  );
  const user: ChatMessage = { id: 'user', role: 'user', content: 'Check the files.', timestamp: 1 };
  const assistant: ChatMessage = {
    id: 'assistant', role: 'assistant', content: 'The check is complete.', timestamp: 2,
    contentBlocks: [], toolCalls: [],
  };
  messagesEl.createDiv({ cls: 'claudian-message claudian-message-user', attr: { 'data-message-id': user.id } });
  const content = messagesEl.createDiv({
    cls: 'claudian-message claudian-message-assistant', attr: { 'data-message-id': assistant.id },
  }).createDiv({ cls: 'claudian-message-content' });
  const text = (value: string) => {
    const el = content.createDiv({ cls: 'claudian-text-block', text: value });
    assistant.contentBlocks!.push({ type: 'text', content: value });
    return el;
  };
  const tool = (id: string, status: 'completed' | 'running', background = false) => {
    const el = content.createDiv({ cls: 'claudian-tool-call', attr: { 'data-tool-id': id } });
    el.createSpan({ cls: 'claudian-tool-name', text: 'Bash' });
    assistant.toolCalls!.push({ id, name: 'Bash', input: { run_in_background: background }, status });
    assistant.contentBlocks!.push({ type: 'tool_use', toolId: id });
    return el;
  };
  const sync = (liveBlock?: Extract<ContentBlock, { type: 'text' | 'thinking' }>) => renderer.syncStreamingActivity(
    assistant, content, liveBlock, [user, assistant],
  );
  return { messagesEl, component, renderer, user, assistant, content, text, tool, sync };
}

describe('MessageRenderer streaming Markdown', () => {
  it('submits a completed heading and prose to Markdown only once while the tail grows', async () => {
    jest.useFakeTimers();
    const { renderer, component, messagesEl, content } = createTurn();
    const state = new ChatState();
    state.currentContentEl = content;
    const stream = new StreamController({
      state, renderer, plugin: { settings: { enableAutoScroll: false } },
    } as unknown as StreamControllerDeps);
    const sources: string[] = [];
    const render = jest.mocked(MarkdownRenderer.render);
    const previous = render.getMockImplementation();
    render.mockImplementation(async (_app, source, target) => {
      sources.push(source);
      target.createEl('p', { text: source });
    });
    const prefix = '## 分析结果\n\n' + ('A finished paragraph. '.repeat(9) + '\n\n').repeat(6);
    try {
      await stream.appendText(prefix + 'x');
      await jest.advanceTimersByTimeAsync(200);
      const first = content.querySelector('p');
      for (let index = 1; index < 40; index++) {
        await stream.appendText('x');
        await jest.advanceTimersByTimeAsync(200);
      }
      expect(sources.reduce((sum, source) => sum + source.length, 0)).toBe(prefix.length + 820);
      expect(content.querySelector('p')).toBe(first);
      await stream.finalizeCurrentTextBlock();
      expect(sources.at(-1)).toBe(prefix + 'x'.repeat(40));
    } finally {
      render.mockReset();
      if (previous) render.mockImplementation(previous);
      renderer.dispose();
      component.unload();
      messagesEl.remove();
      jest.useRealTimers();
    }
  });

  it('keeps settled paragraph nodes while re-rendering only the growing tail', async () => {
    const { renderer, component, messagesEl, content } = createTurn();
    const textEl = content.createDiv({ cls: 'claudian-text-block' });
    const prefix = 'A settled paragraph.\n\n';
    const render = jest.mocked(MarkdownRenderer.render);
    const renderParagraph = async (_app: unknown, source: string, target: unknown) => {
      (target as HTMLElement).createEl('p', { text: source.trim() });
    };
    render.mockImplementationOnce(renderParagraph).mockImplementationOnce(renderParagraph);
    try {
      const options = { settledParagraphEnd: prefix.length };
      await renderer.renderContent(textEl, prefix + 'Draft', options);
      const settled = textEl.querySelector('p');
      expect(settled?.textContent).toBe(prefix.trim());

      render.mockClear().mockImplementationOnce(renderParagraph);
      await renderer.renderContent(textEl, prefix + 'Draft continues', options);

      expect(render.mock.calls.map(([, source]) => source)).toEqual(['Draft continues']);
      expect(textEl.querySelector('p')).toBe(settled);
      expect(textEl.textContent).toBe('A settled paragraph.Draft continues');

      render.mockImplementationOnce(renderParagraph);
      await renderer.renderContent(textEl, prefix + 'Draft continues');
      expect(render).toHaveBeenLastCalledWith(
        expect.anything(), prefix + 'Draft continues', expect.anything(), '', expect.anything(),
      );
      expect(textEl.contains(settled)).toBe(false);
    } finally {
      renderer.dispose();
      component.unload();
      messagesEl.remove();
    }
  });

  it('keeps the latest Markdown when the first render finishes last', async () => {
    const { renderer, component, messagesEl, content } = createTurn();
    const textEl = content.createDiv({ cls: 'claudian-text-block' });
    let finishFirst = () => {};
    jest.mocked(MarkdownRenderer.render)
      .mockImplementationOnce(async (_app, source, target) => {
        await new Promise<void>((resolve) => { finishFirst = resolve; });
        target.createEl('p', { text: source });
      })
      .mockImplementationOnce(async (_app, source, target) => {
        target.createEl('p', { text: source });
      });
    try {
      const initial = renderer.renderContent(textEl, 'Early draft', { deferDiagrams: true });
      await renderer.renderContent(textEl, 'Final reply');
      finishFirst();
      await initial;

      expect(Array.from(textEl.querySelectorAll('p'), paragraph => paragraph.textContent))
        .toEqual(['Final reply']);
    } finally {
      renderer.dispose();
      component.unload();
      messagesEl.remove();
    }
  });

  it('discards pending streaming content when the whole reply is rendered', async () => {
    const { renderer, component, messagesEl, content } = createTurn();
    const textEl = content.createDiv({ cls: 'claudian-text-block' });
    const prefix = 'A settled paragraph.\n\n';
    const render = jest.mocked(MarkdownRenderer.render);
    let finishPrefix = () => {};
    render.mockImplementationOnce(async (_app, _source, target) => {
      await new Promise<void>((resolve) => { finishPrefix = resolve; });
      (target as HTMLElement).textContent = 'Stale prefix';
    }).mockImplementationOnce(async (_app, source, target) => {
      (target as HTMLElement).textContent = source;
    });
    try {
      const live = renderer.renderContent(textEl, prefix + 'Draft', { settledParagraphEnd: prefix.length });
      await renderer.renderContent(textEl, prefix + 'Final');
      finishPrefix();
      await live;

      expect(textEl.textContent).toBe(prefix + 'Final');
      expect(textEl.querySelector('.claudian-streaming-markdown-part')).toBeNull();
    } finally {
      renderer.dispose();
      component.unload();
      messagesEl.remove();
    }
  });
});

describe('MessageRenderer live turn disclosure in a real DOM', () => {
  afterEach(() => { setLocale('en'); document.body.replaceChildren(); });

  it('keeps a long output path intact and scopes its treatment to transcript results', async () => {
    const { renderer, component, messagesEl } = createTurn();
    const transcript = messagesEl.createDiv({ cls: 'claudian-subagent-transcript-messages' });
    const output = transcript.createDiv({ cls: 'claudian-message-assistant' });
    const path = '/Users/demo/images/2026/12/12/very-long-output-file-name.png';
    try {
      for (const host of [messagesEl, output]) {
        const block = host.createDiv({ cls: 'claudian-text-block' });
        jest.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _text, el) => {
          el.createEl('p').createEl('code', { text: path });
          el.createEl('p').createEl('code', { text: 'generate_image' });
        });
        await renderer.renderContent(block, 'Output: `' + path + '`');
        const [file, command] = block.querySelectorAll('code');
        expect(file.textContent).toBe(path);
        expect(file.classList.contains('claudian-subagent-path')).toBe(host === output);
        expect(command.classList.contains('claudian-subagent-path')).toBe(false);
      }
    } finally {
      renderer.dispose();
      component.unload();
      messagesEl.remove();
    }
  });

  it('announces Pi branch positions, disabled boundaries and busy state in Chinese', () => {
    setLocale('zh-CN');
    const host = document.body.createDiv();
    const component = new Component();
    let busy = false;
    const renderer = new MessageRenderer(
      { app: {}, settings: {} } as FeatureHost, component, host, undefined, undefined,
      () => ProviderRegistry.getCapabilities('pi'), undefined, { navigate: jest.fn(), isBusy: () => busy },
    );
    try {
      renderer.renderMessages([
        { id: 'start', role: 'user', content: 'Start', timestamp: 1 },
        { id: 'reply', role: 'assistant', content: 'Reply', timestamp: 2 },
        { id: 'fork', role: 'user', content: 'Continue', timestamp: 3, userMessageId: 'one', treeBranches: ['one', 'two'] },
      ], () => '');
      const previous = getByRole(host, 'button', { name: '上一个分支' }) as HTMLButtonElement;
      expect(previous.disabled).toBe(true);
      expect(previous.getAttribute('aria-description')).toBe('没有上一个分支。');
      const next = getByRole(host, 'button', { name: '下一个分支' }) as HTMLButtonElement;
      expect(next.disabled).toBe(false);
      expect(host.querySelector('.claudian-branch-position')?.getAttribute('aria-label')).toBe('第 1 个分支，共 2 个');
      busy = true;
      renderer.refreshBranchButtonState();
      expect(next.disabled).toBe(true);
      expect(next.getAttribute('aria-description')).toBe('请等待当前回复完成。');
    } finally {
      renderer.dispose();
      component.unload();
      host.remove();
    }
  });

  it('labels the task only in a subagent transcript and retains the original copy and expand actions', () => {
    const { renderer, component, messagesEl, user } = createTurn();
    const transcript = document.body.createDiv({ cls: 'claudian-subagent-transcript-messages' });
    try {
      renderer.renderMessagesInto(transcript, [user]);
      const task = transcript.querySelector('.claudian-message-user')!;
      expect(task.querySelector('.claudian-subagent-task-label')?.textContent).toBe('Task');
      expect(task.querySelector('.claudian-user-message-toggle')).toBeTruthy();
      expect(task.querySelector('.claudian-user-msg-copy-btn')).toBeTruthy();
      renderer.renderStoredMessage(user);
      expect(messagesEl.querySelector('.claudian-subagent-task-label')).toBeNull();
    } finally {
      renderer.dispose();
      component.unload();
      transcript.remove();
      messagesEl.remove();
    }
  });

  it.each(['live', 'stored'] as const)('folds overflowing %s prompts and toggles the same rendered Markdown', (mode) => {
    setLocale('zh-CN');
    const { renderer, component, messagesEl, user } = createTurn();
    const originalResizeObserver = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
    const observers: Array<() => void> = [];
    const resize = () => observers.forEach(notify => notify());
    const disconnect = jest.fn();
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      value: class {
        constructor(callback: () => void) { observers.push(callback); }
        observe() {}
        disconnect = disconnect;
      },
    });
    const prompt = { ...user, id: 'long-prompt', content: 'A long paragraph. '.repeat(50) };
    try {
      if (mode === 'live') renderer.addMessage(prompt);
      else renderer.renderStoredMessage(prompt);

      const message = messagesEl.querySelector<HTMLElement>('[data-message-id="long-prompt"]')!;
      expect(queryByRole(message, 'button', { name: '展开全文' })).toBeNull();

      const preview = message.querySelector<HTMLElement>('.claudian-user-message-preview')!;
      Object.defineProperties(preview, {
        clientHeight: { value: 120 },
        scrollHeight: { configurable: true, value: 300 },
      });
      resize();

      const toggle = getByRole(message, 'button', { name: '展开全文' });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.getAttribute('aria-controls')).toBe(preview.id);
      const markdown = preview.firstElementChild;

      toggle.click();
      expect(getByRole(message, 'button', { name: '收起全文' }).getAttribute('aria-expanded')).toBe('true');
      expect(preview.firstElementChild).toBe(markdown);

      toggle.click();
      expect(getByRole(message, 'button', { name: '展开全文' }).getAttribute('aria-expanded')).toBe('false');
      Object.defineProperty(preview, 'scrollHeight', { value: 120 });
      resize();
      expect(queryByRole(message, 'button', { name: '展开全文' })).toBeNull();

      renderer.removeMessage(prompt.id);
      expect(disconnect).toHaveBeenCalledTimes(observers.length);
    } finally {
      renderer.dispose();
      component.unload();
      if (originalResizeObserver) Object.defineProperty(window, 'ResizeObserver', originalResizeObserver);
      else Reflect.deleteProperty(window, 'ResizeObserver');
    }
  });

  it('keeps scrolling on the reply table without reparenting embedded or plugin tables', async () => {
    const { renderer, component, content } = createTurn();
    try {
      jest.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, el) => {
        el.style.overflowX = 'auto';
        el.createEl('table');
        el.createDiv({ cls: 'internal-embed' }).createEl('table');
        el.createDiv({ cls: 'block-language-dataview' }).createEl('table');
      });
      await renderer.renderContent(content, '| Heading |\n| --- |\n| Body |');
      expect(content.querySelectorAll('.claudian-table-wrapper')).toHaveLength(1);
      const wrapper = content.querySelector('.claudian-table-wrapper')!;
      expect(wrapper.getAttribute('tabindex')).toBe('0');
      expect(wrapper.parentElement!.style.overflowX).toBe('');
    } finally {
      renderer.dispose();
      component.unload();
    }
  });

  it('preserves breaks and escapes header aliases together in CRLF tables', async () => {
    const { renderer, component, content } = createTurn();
    try {
      await renderer.renderContent(content, '| [[Note|Title]] | Notes |\r\n| --- | --- |  \r\n| A | X<br>Y |');
      expect(MarkdownRenderer.render).toHaveBeenLastCalledWith(
        expect.anything(),
        '| [[Note\\|Title]] | Notes |\r\n| --- | --- |  \r\n| A | X<br>Y |',
        expect.anything(),
        '',
        expect.any(Component),
      );
    } finally {
      renderer.dispose();
      component.unload();
    }
  });

  it('preserves wikilink header and body cells before Obsidian parses a reply table', async () => {
    const { renderer, component, content } = createTurn();
    const markdown = [
      '| [[Note|Title]] | Notes |',
      '| --- | --- |',
      '| [[A|a]] and [[B\\|b]] | $[[Math|literal]]$ |',
      '',
      'See [[A|a]] outside the table.',
    ].join('\n');
    try {
      await renderer.renderContent(content, markdown);
      expect(MarkdownRenderer.render).toHaveBeenLastCalledWith(
        expect.anything(),
        [
          '| [[Note\\|Title]] | Notes |',
          '| --- | --- |',
          '| [[A\\|a]] and [[B\\|b]] | $[[Math|literal]]$ |',
          '',
          'See [[A|a]] outside the table.',
        ].join('\n'),
        expect.anything(),
        '',
        expect.any(Component),
      );
    } finally {
      renderer.dispose();
      component.unload();
    }
  });

  it.each(['native', 'missing', 'throws', 'no-op'] as const)(
    'previews a Markdown image when the Obsidian lightbox handler is %s',
    async (behavior) => {
      const { renderer, component, content } = createTurn();
      const prototype = MarkdownPreviewRenderer.prototype;
      const handleMediaClick = jest.fn(function (
        this: { sections: { el: HTMLElement }[] },
        _event: Event,
        image: HTMLImageElement,
      ) {
        if (behavior === 'throws') throw new Error('Obsidian lightbox failed');
        if (behavior !== 'native') return;
        expect(this.sections[0]?.el.contains(image)).toBe(true);
        document.body.createDiv({ cls: 'lightbox' });
      });
      if (behavior !== 'missing') Object.assign(prototype, { handleMediaClick });
      jest.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, el) => {
        el.createEl('img', { attr: { src: 'https://example.com/diagram.png', alt: 'Markdown diagram' } });
      });
      try {
        await renderer.renderContent(content, '![Markdown diagram](https://example.com/diagram.png)');
        const image = content.querySelector<HTMLImageElement>('img')!;
        image.click();

        expect(handleMediaClick).toHaveBeenCalledTimes(behavior === 'missing' ? 0 : 1);
        expect(document.querySelector('.lightbox') !== null).toBe(behavior === 'native');
        expect(document.querySelector('.claudian-image-modal-overlay') !== null).toBe(behavior !== 'native');
      } finally {
        Reflect.deleteProperty(prototype, 'handleMediaClick');
        renderer.dispose();
        component.unload();
      }
    },
  );

  it.each([
    ['en', 'Read 1 file, ran 1 command, generated 2 images, and viewed 1 image'],
    ['zh-CN', '读取了 1 个文件 · 执行了 1 条命令 · 生成了 2 张图片 · 查看了 1 张图片'],
  ] as const)('counts image presentations separately from file reads in %s', (locale, expected) => {
    setLocale(locale);
    const { renderer, component, content, assistant, sync } = createTurn();
    try {
      for (const [id, name, presentation] of [
        ['generate-1', 'provider_image_tool', 'GenerateImage'], ['generate-2', 'provider_image_tool', 'GenerateImage'],
        ['view', 'Read', 'ViewImage'], ['file', 'Read', undefined], ['command', 'Bash', undefined],
      ]) {
        const node = content.createDiv({ cls: 'claudian-tool-call', attr: { 'data-tool-id': id! } });
        node.createSpan({ cls: 'claudian-tool-name', text: 'Provider label' });
        assistant.toolCalls!.push({ id: id!, name: name!, input: {}, status: 'completed', ...(presentation ? { presentation: { name: presentation } } : {}) });
        assistant.contentBlocks!.push({ type: 'tool_use', toolId: id! });
      }
      sync();
      expect(content.querySelector('.claudian-activity-phase-label')?.textContent).toBe(expected);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('summarizes repeated image views by image count in stored history', () => {
    const { renderer, component, messagesEl } = createTurn();
    try {
      renderer.renderMessages([
        { id: 'user-images', role: 'user', content: 'Inspect both.', timestamp: 1 },
        { id: 'view-images', role: 'assistant', content: 'Checked.', timestamp: 2,
          toolCalls: ['first', 'second'].map(id => ({ id, name: 'Read', input: {}, presentation: { name: 'ViewImage' }, status: 'completed' as const })),
          contentBlocks: [{ type: 'tool_use', toolId: 'first' }, { type: 'tool_use', toolId: 'second' }, { type: 'text', content: 'Checked.' }],
        },
      ], () => 'Welcome');
      expect(messagesEl.querySelector('.claudian-activity-phase-label')?.textContent).toBe('Viewed 2 images');
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each([
    ['two commands', false, '读取了 1 个文件 · 执行了 1 条命令'],
    ['two commands and a failure', true, '读取了 1 个文件 · 执行了 2 条命令'],
  ] as const)('summarizes stored command activity %s', (_case, includeFailure, expected) => {
    setLocale('zh-CN');
    const { renderer, component, messagesEl, user, assistant } = createTurn('codex');
    const calls: ToolCallInfo[] = [
      { id: 'inspect', name: 'Bash', input: { command: 'rg match && cat a.md' }, status: 'completed',
        exploration: { reads: 1, searches: 1, actions: [
          { type: 'search', query: 'match.*value', path: 'notes/' },
          { type: 'read', path: 'notes/a.md' },
        ] }, result: 'Native output', exitCode: 0 },
      { id: 'read', name: 'Bash', input: { command: 'cat b.md' }, status: 'completed',
        presentation: { name: 'Read', summary: 'b.md' },
        exploration: { reads: 1, searches: 0, actions: [{ type: 'read', path: 'b.md' }] }, exitCode: 0 },
    ];
    if (includeFailure) calls.push({
      id: 'failed', name: 'Bash', input: { command: 'build' }, status: 'error', exitCode: 7, result: 'Build failed',
    });
    assistant.toolCalls = calls;
    assistant.contentBlocks = [
      ...calls.map(call => ({ type: 'tool_use' as const, toolId: call.id })),
      { type: 'text', content: assistant.content },
    ];
    try {
      renderer.renderMessages([user, assistant], () => 'Welcome');
      expect(messagesEl.querySelector('.claudian-activity-phase-label')?.textContent).toBe(expected);
      const phase = messagesEl.querySelector<HTMLButtonElement>('.claudian-activity-phase-header[aria-expanded="false"]');
      phase?.click();
      const inspected = messagesEl.querySelector('[data-tool-id="inspect"]')!;
      const inspectHeader = inspected.querySelector<HTMLElement>('.claudian-tool-header')!;
      expect(inspectHeader.textContent).toContain('rg match && cat a.md');
      expect(inspectHeader.classList.contains('claudian-tool-header--command')).toBe(true);
      // A command renders as one row; its file actions stay out of the transcript.
      expect(inspectHeader.querySelectorAll('.claudian-tool-exploration-value')).toHaveLength(0);
      inspectHeader.click();
      expect(inspected.querySelector('.claudian-tool-bash-command-text')?.textContent).toBe('$ rg match && cat a.md');
      expect(inspected.querySelector('.claudian-tool-content')?.textContent).toContain('Native output');
      expect(inspected.querySelector('.claudian-tool-exit')?.textContent).toBe('成功');
      const read = messagesEl.querySelector('[data-tool-id="read"] .claudian-tool-header');
      // Its summary already says b.md, so the same file is no longer repeated as an action.
      expect(read?.querySelector('.claudian-tool-exploration-value')).toBeNull();
      expect(read?.querySelector('.claudian-tool-summary')?.textContent).toBe('b.md');
      expect(read?.getAttribute('aria-expanded')).toBe('false');
      const failed = messagesEl.querySelector('[data-tool-id="failed"]');
      failed?.querySelector<HTMLButtonElement>('.claudian-tool-header')?.click();
      expect(failed?.querySelector('.claudian-tool-exit')?.textContent)
        .toBe(includeFailure ? '退出码 7' : undefined);
      expect(failed?.querySelector('.claudian-tool-content')?.textContent?.includes('Build failed'))
        .toBe(includeFailure ? true : undefined);
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each([
    ['en', 'live', 'Ran 1 command, generated 2 images, and 1 action'],
    ['zh-CN', 'live', '执行了 1 条命令 · 生成了 2 张图片 · 1 项操作'],
    ['en', 'history', 'Ran 1 command, generated 2 images, and 1 action'],
    ['zh-CN', 'history', '执行了 1 条命令 · 生成了 2 张图片 · 1 项操作'],
  ] as const)('counts exec scripts as generic activity in %s %s summaries', (locale, mode, expected) => {
    setLocale(locale);
    const { renderer, component, messagesEl, content, user, assistant, sync } = createTurn();
    const result = mode === 'history' ? 'Script error: SyntaxError' : 'Saved generated image paths';
    const calls: ToolCallInfo[] = [
      { id: 'script', name: 'exec', input: { raw: 'generateImages()' }, status: mode === 'history' ? 'error' : 'completed', result },
      { id: 'command', name: 'Bash', input: { command: 'pwd' }, status: 'completed', result: '/vault', exitCode: 0 },
      ...['image-1', 'image-2'].map(id => ({
        id, name: 'provider_image_tool', input: {}, status: 'completed' as const, presentation: { name: 'GenerateImage' },
      })),
    ];
    assistant.toolCalls = calls;
    assistant.contentBlocks = calls.map(call => ({ type: 'tool_use', toolId: call.id }));
    if (mode === 'history') assistant.contentBlocks.push({ type: 'text', content: assistant.content });
    try {
      if (mode === 'history') renderer.renderMessages([user, assistant], () => 'Welcome');
      else {
        const elements = new Map<string, HTMLElement>();
        for (const call of calls) {
          renderToolCall(content, call, elements);
          updateToolCallResult(call.id, call, elements);
        }
        sync();
      }
      expect(messagesEl.querySelector('.claudian-activity-phase-label')?.textContent).toBe(expected);
      expect(messagesEl.querySelectorAll('.claudian-tool-call')).toHaveLength(4);
      const script = messagesEl.querySelector<HTMLElement>('[data-tool-id="script"]')!;
      expect(script.querySelector('.claudian-tool-name')?.textContent).toBe('exec');
      script.querySelector<HTMLButtonElement>('.claudian-tool-header')!.click();
      expect(script.querySelector('.claudian-tool-content')?.textContent).toContain(result);
      const expectedStatus = mode === 'history' ? locale === 'en' ? 'error' : '错误' : '';
      expect(script.querySelector('.claudian-tool-status')?.textContent).toBe(expectedStatus);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps supplemental script output expandable without counting it as activity', () => {
    const { renderer, component, messagesEl, user, assistant } = createTurn('codex');
    const calls: ToolCallInfo[] = [
      { id: 'output', name: 'exec', input: {}, status: 'completed', result: '{"p1":"Independent output"}',
        presentation: { name: 'Script output', countsAsActivity: false } },
      { id: 'image', name: 'image_gen__imagegen', input: {}, status: 'completed', presentation: { name: 'GenerateImage' } },
    ];
    assistant.toolCalls = calls;
    assistant.contentBlocks = [
      ...calls.map(call => ({ type: 'tool_use' as const, toolId: call.id })),
      { type: 'text', content: assistant.content },
    ];
    try {
      renderer.renderMessages([user, assistant], () => 'Welcome');
      expect(messagesEl.querySelector('.claudian-activity-phase-label')?.textContent).toBe('Generated 1 image');
      const row = messagesEl.querySelector('[data-tool-id="output"]')!;
      expect(row.querySelector('.claudian-tool-name')?.textContent).toBe('Script output');
      row.querySelector<HTMLElement>('.claudian-tool-header')!.click();
      expect(row.querySelector('.claudian-tool-content')?.textContent).toContain('Independent output');
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each(['click', 'Enter', ' '])('opens a stored tool image with %j and restores focus on Escape', action => {
    const { renderer, component, messagesEl } = createTurn();
    try {
      renderer.renderStoredMessage({
        id: 'image-result', role: 'assistant', content: '', timestamp: 3,
        toolCalls: [{
          id: 'image-tool', name: 'image_gen__imagegen', input: {}, status: 'completed',
          resultImages: [{ kind: 'data', data: 'aW1hZ2U=', mediaType: 'image/png', alt: 'Technical diagram' }],
        }],
      });
      const header = messagesEl.querySelector<HTMLElement>('.claudian-tool-header')!;
      header.click();
      const image = messagesEl.querySelector<HTMLImageElement>('.claudian-tool-result-image')!;
      image.focus();
      if (action === 'click') image.click();
      else image.dispatchEvent(new KeyboardEvent('keydown', { key: action, bubbles: true, cancelable: true }));

      const modal = getByRole(document.body, 'dialog', { name: 'Image preview: Technical diagram' });
      expect(modal.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,aW1hZ2U=');
      expect(image.getAttribute('role')).toBe('button');
      expect(image.tabIndex).toBe(0);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
      expect(document.activeElement).toBe(image);
      renderer.dispose();
      image.click();
      expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps the preview action after a live tool result is replaced', () => {
    const { renderer, component, content } = createTurn();
    try {
      const tool: ToolCallInfo = { id: 'live-image', name: 'Bash', input: {}, status: 'running' };
      const elements = new Map<string, HTMLElement>();
      const toolEl = renderToolCall(content, tool, elements, {
        onPreviewImage: image => renderer.showRenderedImage(image),
      });
      tool.status = 'completed';
      tool.resultImages = [{ kind: 'data', data: 'Zmlyc3Q=', mediaType: 'image/png' }];
      updateToolCallResult(tool.id, tool, elements);
      tool.resultImages = [{ kind: 'data', data: 'c2Vjb25k', mediaType: 'image/png' }];
      updateToolCallResult(tool.id, tool, elements);
      toolEl.querySelector<HTMLElement>('.claudian-tool-header')!.click();
      const image = toolEl.querySelector<HTMLImageElement>('.claudian-tool-result-image')!;
      image.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
      image.click();
      expect(document.querySelectorAll('.claudian-image-modal-overlay')).toHaveLength(1);
      expect(document.querySelector('.claudian-image-modal img')?.getAttribute('src'))
        .toBe('data:image/png;base64,c2Vjb25k');
      renderer.dispose();
      expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('opens a tool result image group in the native lightbox when available', () => {
    const { renderer, component, messagesEl } = createTurn();
    const open = jest.fn(function (this: { sections: { el: HTMLElement }[] }, _event: Event, image: HTMLImageElement) {
      document.body.createDiv({ cls: 'lightbox' });
      return [this.sections[0].el.querySelectorAll('img').length, image.alt];
    });
    Object.assign(MarkdownPreviewRenderer.prototype, { handleMediaClick: open });
    try {
      renderer.renderStoredMessage({
        id: 'native-tool-images', role: 'assistant', content: '', timestamp: 4,
        toolCalls: [{
          id: 'tool-with-images', name: 'Bash', input: {}, status: 'completed',
          resultImages: [
            { kind: 'data', data: 'aW1hZ2Ux', mediaType: 'image/png', alt: 'Chart 1' },
            { kind: 'data', data: 'aW1hZ2Uy', mediaType: 'image/png', alt: 'Chart 2' },
          ],
        }],
      });
      messagesEl.querySelector<HTMLElement>('.claudian-tool-header')!.click();
      messagesEl.querySelectorAll<HTMLImageElement>('.claudian-tool-result-image')[1].click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.mock.results[0].value).toEqual([2, 'Chart 2']);
      expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
    } finally {
      Reflect.deleteProperty(MarkdownPreviewRenderer.prototype, 'handleMediaClick');
      document.querySelector('.lightbox')?.remove();
      renderer.dispose();
      component.unload();
    }
  });

  it.each(['hermes', 'antigravity'] as const)('offers %s full-session fork for a completed live reply without a native message ID', providerId => {
    const onFork = jest.fn().mockResolvedValue(undefined);
    const { renderer, component, messagesEl, assistant, text } = createTurn(providerId, undefined, onFork);
    try {
      text('Done');
      renderer.finalizeCompletedWork(assistant);
      getByRole(messagesEl, 'button', { name: 'Fork conversation' }).click();
      expect(onFork).toHaveBeenCalledWith('assistant');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('localizes the activity summary while preserving its collapse behavior', () => {
    setLocale('zh-CN');
    const { renderer, component, content, tool, sync } = createTurn('omp');
    try {
      tool('first', 'running'); tool('second', 'running');
      sync();
      expect(content.querySelector('.claudian-activity-phase-label')?.textContent).toBe('执行了 2 条命令');
      const header = content.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      const expanded = header.getAttribute('aria-expanded');
      header.click();
      expect(header.getAttribute('aria-expanded')).not.toBe(expanded);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('joins mixed activity segments into one sentence', () => {
    const { renderer, component, content, assistant, tool, sync } = createTurn('omp');
    try {
      tool('bash-1', 'completed');
      const read = content.createDiv({ cls: 'claudian-tool-call', attr: { 'data-tool-id': 'read-1' } });
      read.createSpan({ cls: 'claudian-tool-name', text: 'Read' });
      assistant.toolCalls!.push({ id: 'read-1', name: 'Read', input: { file_path: 'notes/a.md' }, status: 'completed' });
      assistant.contentBlocks!.push({ type: 'tool_use', toolId: 'read-1' });
      sync();
      expect(content.querySelector('.claudian-activity-phase-label')?.textContent)
        .toBe('Read 1 file and ran 1 command');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('renders a command that reports file actions as one row', () => {
    const { renderer, component, messagesEl, user, assistant } = createTurn('codex');
    try {
      const read: ToolCallInfo = {
        id: 'read-a',
        name: 'Read',
        input: { file_path: 'notes/a.md' },
        status: 'completed',
        result: 'a',
        exploration: {
          reads: 2,
          searches: 0,
          actions: [
            { type: 'read', path: 'notes/a.md' },
            { type: 'read', path: 'notes/b.md' },
          ],
        },
      };
      const bash: ToolCallInfo = {
        id: 'bash-1',
        name: 'Bash',
        input: { command: 'cat notes/a.md notes/b.md' },
        status: 'completed',
        exploration: {
          reads: 2,
          searches: 0,
          actions: [
            { type: 'read', path: 'notes/a.md' },
            { type: 'read', path: 'notes/b.md' },
          ],
        },
        exitCode: 0,
      };
      assistant.toolCalls = [read, bash];
      assistant.contentBlocks = [
        { type: 'tool_use', toolId: 'read-a' },
        { type: 'tool_use', toolId: 'bash-1' },
        { type: 'text', content: assistant.content },
      ];

      renderer.renderMessages([user, assistant], () => 'Welcome');

      expect(messagesEl.querySelectorAll('.claudian-tool-exploration-row')).toHaveLength(0);
      expect(messagesEl.querySelector('[data-tool-id="bash-1"] .claudian-tool-header')?.textContent)
        .toContain('cat notes/a.md notes/b.md');
      expect(messagesEl.querySelector('.claudian-activity-phase-label')?.textContent)
        .toBe('Read 1 file and ran 1 command');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('drops a completed shell call that carries no command or output', () => {
    const { renderer, component, messagesEl, user, assistant } = createTurn('codex');
    try {
      assistant.toolCalls = [
        { id: 'list', name: 'Bash', input: { command: 'ls' }, status: 'completed', exitCode: 0 },
        { id: 'empty', name: 'Bash', input: { command: '' }, status: 'completed', exitCode: 0 },
        { id: 'pwd', name: 'Bash', input: { command: 'pwd' }, status: 'completed', exitCode: 0 },
      ];
      assistant.contentBlocks = [
        { type: 'tool_use', toolId: 'list' },
        { type: 'tool_use', toolId: 'empty' },
        { type: 'tool_use', toolId: 'pwd' },
        { type: 'text', content: assistant.content },
      ];

      renderer.renderMessages([user, assistant], () => 'Welcome');

      expect(messagesEl.querySelector('[data-tool-id="empty"]')).toBeNull();
      expect(messagesEl.querySelectorAll('.claudian-tool-call')).toHaveLength(2);
      expect(messagesEl.querySelector('.claudian-activity-phase-label')?.textContent)
        .toBe('Ran 2 commands');
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each(['claude', 'omp'] as const)('keeps a %s disclosure clickable while thinking tokens arrive', (providerId) => {
    const { renderer, component, messagesEl, user, assistant, tool } = createTurn(providerId);
    try {
      tool('first', 'completed'); tool('second', 'completed');
      const next: ChatMessage = { id: 'next-run', role: 'assistant', content: '', timestamp: 3, contentBlocks: [] };
      const content = messagesEl.createDiv({
        cls: 'claudian-message claudian-message-assistant', attr: { 'data-message-id': next.id },
      }).createDiv({ cls: 'claudian-message-content' });
      content.createDiv({ cls: 'claudian-thinking-block', text: 'Checking' });
      const sync = (liveBlock: Extract<ContentBlock, { type: 'thinking' }>) => renderer.syncStreamingActivity(
        next, content, liveBlock, [user, assistant, next],
      );
      renderer.startCompletedWork(content);
      sync({ type: 'thinking', content: 'Checking' });
      const header = content.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      const details = content.querySelector<HTMLElement>('.claudian-activity-phase-details')!;
      if (header.getAttribute('aria-expanded') !== 'true') header.click();
      header.focus();
      header.dispatchEvent(new Event('pointerdown', { bubbles: true }));

      sync({ type: 'thinking', content: 'Checking the next reference' });
      header.click();

      expect(content.querySelector('.claudian-activity-phase-header')).toBe(header);
      expect(document.activeElement).toBe(header);
      expect(header.getAttribute('aria-expanded')).toBe('false');
      expect(details.hidden).toBe(true);
      sync({ type: 'thinking', content: 'Checking the next reference carefully' });
      expect(content.querySelector('.claudian-activity-phase-details')).toBe(details);
      expect(details.hidden).toBe(true);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps a focused, paused activity viewport mounted when live tools arrive', () => {
    const { renderer, component, content, tool, sync } = createTurn();
    try {
      tool('first', 'completed'); tool('second', 'running'); sync();
      const details = content.querySelector<HTMLElement>('.claudian-activity-phase-details')!;
      Object.defineProperties(details, { scrollHeight: { value: 1200 }, clientHeight: { value: 320 } });
      details.scrollTop = 180;
      details.dispatchEvent(new Event('scroll'));
      const header = content.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      header.focus();
      const observer = new MutationObserver(() => {});
      observer.observe(details, { childList: true });
      tool('third', 'running'); sync();
      const removals = observer.takeRecords().flatMap(record => [...record.removedNodes]);
      observer.disconnect();
      const next = content.querySelector<HTMLElement>('.claudian-activity-phase-details')!;
      expect(next).toBe(details);
      expect(document.activeElement).toBe(header);
      expect(next.scrollTop).toBe(180);
      expect(removals).toEqual([]);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps the live work rail mounted across OMP assistant-run boundaries', () => {
    const { renderer, component, messagesEl, user, assistant, content, tool, text, sync } = createTurn('omp');
    try {
      tool('first', 'completed'); tool('second', 'completed');
      text('Checking the result.');
      renderer.startCompletedWork(content);
      sync();
      const header = content.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      const phase = header.parentElement!;
      const parent = phase.parentElement;
      if (header.getAttribute('aria-expanded') === 'true') header.click();
      header.focus();
      renderer.finalizeCompletedWork(assistant, false, false);
      expect(phase.isConnected).toBe(true);

      const next: ChatMessage = {
        id: 'following-run', role: 'assistant', content: '', timestamp: 3,
        contentBlocks: [{ type: 'thinking', content: 'Checking the next file' }],
      };
      const nextContent = messagesEl.createDiv({
        cls: 'claudian-message claudian-message-assistant', attr: { 'data-message-id': next.id },
      }).createDiv({ cls: 'claudian-message-content' });
      nextContent.createDiv({ cls: 'claudian-thinking-block', text: 'Checking the next file' });
      renderer.startCompletedWork(nextContent);
      renderer.syncStreamingActivity(next, nextContent, undefined, [user, assistant, next]);
      expect(messagesEl.querySelector('.claudian-activity-phase-header')).toBe(header);
      expect(phase.parentElement).toBe(parent);
      expect(document.activeElement).toBe(header);
      expect(header.getAttribute('aria-expanded')).toBe('false');
      expect(messagesEl.querySelectorAll('.claudian-completed-work-status')).toHaveLength(1);

      const currentHeader = nextContent.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      expect(currentHeader.getAttribute('aria-expanded')).toBe('false');
      currentHeader.click();
      expect(currentHeader.getAttribute('aria-expanded')).toBe('true');
      currentHeader.focus();
      renderer.finalizeCompletedWork(next, false, false);
      const third: ChatMessage = {
        id: 'third-run', role: 'assistant', content: '', timestamp: 4,
        contentBlocks: [{ type: 'thinking', content: 'Finishing the check' }],
      };
      const thirdContent = messagesEl.createDiv({
        cls: 'claudian-message claudian-message-assistant', attr: { 'data-message-id': third.id },
      }).createDiv({ cls: 'claudian-message-content' });
      thirdContent.createDiv({ cls: 'claudian-thinking-block', text: 'Finishing the check' });
      renderer.startCompletedWork(thirdContent);
      renderer.syncStreamingActivity(third, thirdContent, undefined, [user, assistant, next, third]);
      expect(currentHeader.isConnected).toBe(true);
      expect(currentHeader.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(currentHeader);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('summarizes canonical tool identities instead of repeating command presentation titles', () => {
    const { renderer, component, content, tool, sync } = createTurn('omp');
    try {
      for (const id of ['first', 'second']) {
        const node = tool(id, 'running');
        node.querySelector('.claudian-tool-name')!.textContent = '$ npm view example versions --json';
      }
      sync();
      expect(content.querySelector('.claudian-activity-phase-label')?.textContent).toBe('Ran 2 commands');
      expect(content.querySelector('.claudian-activity-phase-header')?.firstElementChild?.className)
        .toBe('claudian-activity-phase-indicator');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps the previous text visible until its next Markdown snapshot is ready', async () => {
    const { renderer, component, text } = createTurn('omp');
    const node = text('Previous snapshot');
    let complete!: () => void;
    (MarkdownRenderer.render as jest.Mock).mockImplementationOnce(async (_app, _markdown, target: HTMLElement) => {
      await new Promise<void>(resolve => { complete = resolve; });
      target.createEl('p', { text: 'Next snapshot' });
    });
    try {
      const rendering = renderer.renderContent(node, 'Next snapshot');
      expect(node.textContent).toBe('Previous snapshot');
      complete();
      await rendering;
      expect(node.textContent).toBe('Next snapshot');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('follows delayed Markdown growth inside a retained earlier-run stage and respects a paused reader', async () => {
    const { renderer, component, messagesEl, user, assistant, content, tool, text, sync } = createTurn('omp');
    try {
      tool('first', 'completed'); tool('second', 'running');
      renderer.startCompletedWork(content);
      sync();
      content.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!.click();
      const details = content.querySelector<HTMLElement>('.claudian-activity-phase-details')!;
      let height = 600;
      Object.defineProperties(details, { scrollHeight: { get: () => height }, clientHeight: { value: 320 } });
      // The live stage is following before Markdown finishes asynchronously.
      sync();
      expect(details.scrollTop).toBe(600);
      const thought = details.createDiv({ cls: 'claudian-thinking-content' });
      (MarkdownRenderer.render as jest.Mock).mockImplementationOnce(async (_app, _markdown, target: HTMLElement) => {
        target.createEl('p', { text: 'Expanded Markdown' }); height = 900;
      });
      await renderer.renderContent(thought, 'Expanded Markdown');
      expect(details.scrollTop).toBe(900);
      details.dispatchEvent(new WheelEvent('wheel', { deltaY: -40, bubbles: true }));
      details.scrollTop = 120; details.dispatchEvent(new Event('scroll'));
      text('The first result.'); sync();
      renderer.finalizeCompletedWork(assistant, false, false);
      const next: ChatMessage = { id: 'follow-run', role: 'assistant', content: '', timestamp: 3,
        contentBlocks: [{ type: 'thinking', content: 'More work' }] };
      const nextContent = messagesEl.createDiv({ cls: 'claudian-message', attr: { 'data-message-id': next.id } })
        .createDiv({ cls: 'claudian-message-content' });
      nextContent.createDiv({ cls: 'claudian-thinking-block', text: 'More work' });
      renderer.startCompletedWork(nextContent);
      renderer.syncStreamingActivity(next, nextContent, undefined, [user, assistant, next]);
      height = 1100;
      renderer.syncStreamingActivity(next, nextContent, undefined, [user, assistant, next]);
      expect(details.scrollTop).toBe(120);
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each(['settled', 'stored'] as const)('folds all %s tools across invisible thinking blocks', (mode) => {
    const { renderer, component, messagesEl, user, assistant, text, tool } = createTurn();
    try {
      tool('first-edit', 'completed');
      assistant.contentBlocks!.push({ type: 'thinking', content: '' });
      tool('second-edit', 'completed');
      text('The check is complete.');
      const source = JSON.stringify(assistant);

      if (mode === 'settled') {
        renderer.finalizeCompletedWork(assistant);
      } else {
        renderer.renderMessagesInto(messagesEl, [user, assistant]);
      }

      const fold = messagesEl.querySelector<HTMLElement>('.claudian-completed-work')!;
      const history = fold.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      expect(history.querySelectorAll('.claudian-tool-call')).toHaveLength(2);
      expect([...messagesEl.querySelectorAll('.claudian-tool-call')]
        .filter((element) => !history.contains(element))).toHaveLength(0);
      expect(fold.querySelector<HTMLButtonElement>('.claudian-completed-work-header')
        ?.getAttribute('aria-expanded')).toBe('false');
      expect(history.hidden).toBe(true);
      const answer = messagesEl.querySelector('.claudian-message-assistant .claudian-text-block')!;
      expect(history.contains(answer)).toBe(false);
      expect(fold.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      fold.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!.click();
      expect(history.hidden).toBe(false);
      expect(JSON.stringify(assistant)).toBe(source);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('folds tool runs separated by a hidden provider continuation reply', () => {
    const messagesEl = document.createElement('div');
    document.body.appendChild(messagesEl);
    const component = new Component();
    const renderer = new MessageRenderer(
      { app: {}, settings: {} } as FeatureHost,
      component,
      messagesEl,
      undefined,
      undefined,
      () => ProviderRegistry.getCapabilities('claude'),
    );
    try {
      renderer.renderMessages([
        { id: 'user-1', role: 'user', content: 'Make the cover.', timestamp: 1 },
        {
          id: 'assistant-1', role: 'assistant', content: '', timestamp: 2,
          toolCalls: [{ id: 'sleep-1', name: 'sleep', input: { duration_ms: 5000 }, status: 'completed' }],
          contentBlocks: [
            { type: 'thinking', content: 'Waiting.' },
            { type: 'tool_use', toolId: 'sleep-1' },
          ],
        },
        {
          id: 'continuation', role: 'user', content: '<provider reply>',
          displayContent: '', isProviderContinuation: true, timestamp: 3,
        },
        {
          id: 'assistant-2', role: 'assistant', content: 'Cover ready.', timestamp: 4,
          toolCalls: [{ id: 'clock-1', name: 'clock__curr_time', input: {}, status: 'completed' }],
          contentBlocks: [
            { type: 'tool_use', toolId: 'clock-1' },
            { type: 'text', content: 'Cover ready.' },
          ],
        },
      ], () => 'How is it going?');

      const work = messagesEl.querySelector<HTMLElement>('.claudian-completed-work')!;
      const history = work.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      expect(history.querySelectorAll('.claudian-tool-call')).toHaveLength(2);
      expect([...messagesEl.querySelectorAll('.claudian-tool-call')]
        .filter((element) => !history.contains(element))).toHaveLength(0);
      const answer = [...messagesEl.querySelectorAll<HTMLElement>('.claudian-text-block')]
        .find((element) => element.textContent === 'Cover ready.')!;
      expect(history.contains(answer)).toBe(false);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('merges commands across blank live thoughts without losing their details', () => {
    const { renderer, component, content, assistant, tool, sync } = createTurn('pi');
    try {
      tool('first-read', 'completed');
      tool('first-command', 'completed');
      const blankThought = content.createDiv({ cls: 'claudian-thinking-block' });
      blankThought.dataset.transcriptItemId = 'assistant:block:2';
      blankThought.createDiv({ cls: 'claudian-thinking-label', text: 'Thinking' });
      assistant.contentBlocks!.push({ type: 'thinking', content: ' \n ' });
      tool('second-read', 'completed');
      tool('second-command', 'completed');

      sync();

      expect(content.querySelector('.claudian-thinking-block')).toBeNull();
      expect(content.querySelectorAll('.claudian-activity-phase')).toHaveLength(1);
      expect(content.querySelector('.claudian-activity-phase-label')?.textContent).toBe('Ran 4 commands');
      expect(content.querySelectorAll('.claudian-activity-phase-details .claudian-tool-call')).toHaveLength(4);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('saves the final Markdown answer from the action after copy and fork', () => {
    const onSave = jest.fn();
    const { renderer, component, messagesEl, assistant, text, tool } = createTurn('claude', onSave, jest.fn());
    try {
      assistant.assistantMessageId = 'native-answer';
      text('Checking the files.');
      tool('check', 'completed');
      text('# Result\n\n**Done** with [[Source]].');
      text('```ts\nconst ok = true;\n```');
      renderer.finalizeCompletedWork(assistant);
      const actions = messagesEl.querySelector<HTMLElement>('.claudian-message-action-row')!;
      const save = getByRole(actions, 'button', { name: 'Save to note' });
      expect([...actions.querySelectorAll('button')].map(button => button.className)).toEqual([
        'claudian-text-copy-btn', 'claudian-message-fork-btn', 'claudian-save-note-btn',
      ]);
      save.click();
      expect(onSave).toHaveBeenCalledWith('# Result\n\n**Done** with [[Source]].\n\n```ts\nconst ok = true;\n```');
      renderer.finalizeCompletedWork(assistant);
      expect(actions.querySelectorAll('.claudian-save-note-btn')).toHaveLength(1);
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each(['claude', 'codex', 'cursor', 'grok', 'omp', 'opencode', 'pi'] as const)(
    'offers note saving for %s independently of forking', (providerId) => {
      const onSave = jest.fn();
      const { renderer, component, messagesEl, assistant, text } = createTurn(providerId, onSave);
      try {
        text('## Answer\n\n- Keep Markdown');
        expect(messagesEl.querySelector('.claudian-save-note-btn')).toBeNull();
        renderer.finalizeCompletedWork(assistant);
        getByRole(messagesEl, 'button', { name: 'Save to note' }).click();
        expect(onSave).toHaveBeenCalledWith('## Answer\n\n- Keep Markdown');
      } finally { renderer.dispose(); component.unload(); }
    },
  );

  it('saves restored legacy text and preserves answer text around citations', () => {
    const onSave = jest.fn();
    const { renderer, component, messagesEl } = createTurn('claude', onSave);
    try {
      renderer.renderStoredMessage({ id: 'legacy', role: 'assistant', content: '# Legacy answer', timestamp: 3 });
      getByRole(messagesEl.querySelector<HTMLElement>('[data-message-id="legacy"]')!, 'button', { name: 'Save to note' }).click();
      expect(onSave).toHaveBeenLastCalledWith('# Legacy answer');
      renderer.renderStoredMessage({
        id: 'cited', role: 'assistant', content: '', timestamp: 4,
        contentBlocks: [
          { type: 'thinking', content: 'Private reasoning' },
          { type: 'text', content: '# Answer' },
          { type: 'citations', citations: { kind: 'memory', entries: [] } },
          { type: 'text', content: '| Key | Value |\n| --- | --- |\n| Ready | Yes |' },
        ],
      });
      getByRole(messagesEl.querySelector<HTMLElement>('[data-message-id="cited"]')!, 'button', { name: 'Save to note' }).click();
      expect(onSave).toHaveBeenLastCalledWith('# Answer\n\n| Key | Value |\n| --- | --- |\n| Ready | Yes |');
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each(['work-only', 'interrupted', 'empty'] as const)('does not offer saving for a %s reply', (kind) => {
    const { renderer, component, messagesEl, assistant, text, tool } = createTurn('claude', jest.fn());
    try {
      if (kind !== 'empty') text('Checking the files.');
      else assistant.content = '';
      if (kind === 'work-only') tool('check', 'completed');
      if (kind === 'interrupted') assistant.isInterrupt = true;
      renderer.finalizeCompletedWork(assistant);
      expect(messagesEl.querySelector('.claudian-save-note-btn')).toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('waits for turn completion before showing copy actions for Codex assistant runs', () => {
    const { renderer, component, messagesEl, user } = createTurn('codex');
    const first: ChatMessage = {
      id: 'codex-progress', role: 'assistant', content: 'I will check the references.', timestamp: 3,
      contentBlocks: [{ type: 'text', content: 'I will check the references.' }],
    };
    const last: ChatMessage = {
      id: 'codex-answer', role: 'assistant', content: 'The references are verified.', timestamp: 4,
      contentBlocks: [{ type: 'text', content: 'The references are verified.' }],
    };
    try {
      renderer.renderMessages([user], () => '');
      const messages = [user, first, last];
      const firstContent = renderer.addMessage(first).querySelector<HTMLElement>('.claudian-message-content')!;
      firstContent.createDiv({ cls: 'claudian-text-block', text: first.content });
      renderer.startCompletedWork(firstContent);
      renderer.syncStreamingActivity(first, firstContent, undefined, [user, first]);
      renderer.finalizeCompletedWork(first, false, false);

      const lastContent = renderer.addMessage(last).querySelector<HTMLElement>('.claudian-message-content')!;
      lastContent.createDiv({ cls: 'claudian-text-block', text: last.content });
      renderer.syncStreamingActivity(last, lastContent, undefined, messages);
      expect(messagesEl.querySelector('.claudian-completed-work-status')).not.toBeNull();
      expect(messagesEl.querySelectorAll('.claudian-text-copy-btn')).toHaveLength(0);

      renderer.finalizeTranscriptTurn(projectTranscript(messages)[0], last.id);
      expect(messagesEl.querySelectorAll('.claudian-message-action-row .claudian-text-copy-btn')).toHaveLength(2);

      renderer.renderMessages(messages, () => '');
      expect(messagesEl.querySelectorAll('.claudian-message-action-row .claudian-text-copy-btn')).toHaveLength(2);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps an explicitly opened phase and exposes tool errors when live work settles', () => {
    const { renderer, component, messagesEl, assistant, content, text, tool, sync } = createTurn();
    try {
      text('Checking the files.');
      tool('check', 'running');
      tool('second-check', 'completed');
      renderer.startCompletedWork(content);
      sync({ type: 'text', content: 'Checking more references.' });
      let phase = messagesEl.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      if (phase.getAttribute('aria-expanded') === 'true') phase.click();
      phase.click();
      assistant.toolCalls![0].status = 'error';
      sync({ type: 'text', content: 'Checking more references.' });
      const liveHeader = messagesEl.querySelector<HTMLElement>('.claudian-streaming-work-header')!;
      expect(liveHeader.querySelector('.claudian-completed-work-error')).toBeNull();
      text('The check found a problem.');
      renderer.finalizeCompletedWork(assistant);
      const completed = messagesEl.querySelector<HTMLElement>('.claudian-completed-work')!;
      expect(completed.querySelector('.claudian-completed-work-error')).toBeNull();
      phase = completed.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      expect(phase.getAttribute('aria-expanded')).toBe('true');
      expect(completed.querySelector<HTMLElement>('.claudian-completed-work-history')!.hidden).toBe(false);
      expect(getByRole(phase, 'img', { name: /1 error/ })).not.toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('opens only the clicked message attachment group in the native lightbox', () => {
    const { renderer, component, content } = createTurn();
    const open = jest.fn(function (this: { sections: { el: HTMLElement }[] }, _event: Event, image: HTMLImageElement) {
      document.body.createDiv({ cls: 'lightbox' });
      return [this.sections[0].el.querySelectorAll('img').length, image.alt];
    });
    Object.assign(MarkdownPreviewRenderer.prototype, { handleMediaClick: open });
    try {
      const images = ['a', 'b'].map(id => ({
        id, name: id, mediaType: 'image/png' as const, data: 'AQI=', size: 2, source: 'paste' as const,
      }));
      renderer.renderMessageImages(content, images);
      renderer.renderMessageImages(content, images.slice(0, 1));
      content.querySelectorAll<HTMLButtonElement>('.claudian-message-image')[1].click();
      expect(open).toHaveBeenCalledTimes(1);
      expect(open.mock.results[0].value).toEqual([2, 'b']);
      expect(document.querySelector('.claudian-image-modal-overlay')).toBeNull();
    } finally {
      Reflect.deleteProperty(MarkdownPreviewRenderer.prototype, 'handleMediaClick');
      document.querySelector('.lightbox')?.remove();
      renderer.dispose();
      component.unload();
    }
  });

  it.each(['live', 'stored'] as const)('keeps image-only %s prompts addressable with their attachments and timestamp', (mode) => {
    const { renderer, component, messagesEl } = createTurn();
    const message: ChatMessage = {
      id: 'image-prompt', role: 'user', content: '', timestamp: 1000,
      images: [{ id: 'image', name: 'screenshot.png', mediaType: 'image/png', data: 'YWJj', size: 3, source: 'paste' }],
    };
    try {
      if (mode === 'live') renderer.addMessage(message);
      else renderer.renderStoredMessage(message);
      const shell = messagesEl.querySelector<HTMLElement>('[data-message-id="image-prompt"]')!;
      expect(shell).not.toBeNull();
      expect(shell.querySelectorAll('.claudian-message-image')).toHaveLength(1);
      expect(shell.querySelector('.claudian-message-timestamp')).not.toBeNull();
      expect(shell.getAttribute('data-toc-title')).toBe('screenshot.png');
      expect(shell.querySelector('.claudian-message-content')?.textContent).toBe('');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('reopens completed work when a collapse is reversed before its animation finishes', () => {
    const { renderer, component, messagesEl, assistant, tool, text } = createTurn();
    try {
      tool('read', 'completed');
      text('The check is complete.');
      renderer.finalizeCompletedWork(assistant);
      const header = messagesEl.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!;
      const history = messagesEl.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      const animations: Array<{ cancel: jest.Mock; onfinish?: () => void }> = [];
      Object.defineProperty(history, 'animate', { value: jest.fn(() => {
        const animation = { cancel: jest.fn() };
        animations.push(animation);
        return animation;
      }) });
      header.click();
      animations.at(-1)!.onfinish?.();
      header.click();
      animations.at(-1)!.onfinish?.();
      header.click();
      animations.at(-1)!.onfinish?.();
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(history.hidden).toBe(false);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('scrolls to the latest message when a hidden tab is revealed', () => {
    const pane = document.createElement('div');
    pane.classList.add('claudian-hidden');
    const messagesEl = pane.createDiv();
    document.body.appendChild(pane);

    let scrollTop = 0;
    Object.defineProperties(messagesEl, {
      clientHeight: {
        configurable: true,
        get: () => pane.classList.contains('claudian-hidden') ? 0 : 400,
      },
      scrollHeight: {
        configurable: true,
        get: () => pane.classList.contains('claudian-hidden') ? 0 : 1000,
      },
      scrollTop: {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          if (!pane.classList.contains('claudian-hidden')) {
            scrollTop = Math.min(value, messagesEl.scrollHeight - messagesEl.clientHeight);
          }
        },
      },
    });

    const resizeObserverDescriptor = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
    const callbacks: ResizeObserverCallback[] = [];
    class TestResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe() { callbacks.push(this.callback); }
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(window, 'ResizeObserver', {
      configurable: true,
      value: TestResizeObserver,
    });

    const component = new Component();
    const renderer = new MessageRenderer(
      { app: {}, settings: {} } as FeatureHost,
      component,
      messagesEl,
      undefined,
      undefined,
      () => ProviderRegistry.getCapabilities('claude'),
    );
    jest.spyOn(renderer, 'renderContent').mockResolvedValue(undefined);

    try {
      renderer.renderMessages([{
        id: 'latest',
        role: 'assistant',
        content: 'Latest answer',
        timestamp: 2,
        contentBlocks: [{ type: 'text', content: 'Latest answer' }],
      }], () => 'Hello');

      expect(scrollTop).toBe(0);
      pane.classList.remove('claudian-hidden');
      callbacks.forEach(callback => callback([], {} as ResizeObserver));

      expect(scrollTop).toBe(600);
    } finally {
      renderer.dispose();
      component.unload();
      if (resizeObserverDescriptor) {
        Object.defineProperty(window, 'ResizeObserver', resizeObserverDescriptor);
      } else {
        Reflect.deleteProperty(window, 'ResizeObserver');
      }
    }
  });

  it.each([
    { classes: 'language-objective-c', language: 'objective-c' },
    { classes: 'not-language-decoy language-c++', language: 'c++' },
    { classes: 'language-c#', language: 'c#' },
    { classes: 'not-language-decoy', language: null },
    { classes: 'decoy\u00a0language-c++', language: null },
    { classes: 'language-', language: null },
  ])('uses the complete language class token in $classes', async ({ classes, language }) => {
    const { renderer, component, messagesEl } = createTurn();
    (MarkdownRenderer.render as jest.Mock).mockImplementationOnce(async (_app, _markdown, element: HTMLElement) => {
      const pre = element.createEl('pre');
      const code = pre.createEl('code', { text: 'int main(void) {}' });
      code.className = classes;
    });
    try {
      await renderer.renderContent(messagesEl, 'Code example');
      expect(messagesEl.querySelector('.claudian-code-language')?.textContent ?? null).toBe(language);
      expect(messagesEl.querySelector('.claudian-code-wrapper')?.classList.contains('has-language')).toBe(language !== null);
      expect(getByRole(messagesEl, 'button', { name: language ? `Copy ${language} code` : 'Copy code' })).not.toBeNull();
      expect(messagesEl.querySelector('code')?.className).toBe(classes);
    } finally { renderer.dispose(); component.unload(); }
  });

  it.each([
    { streaming: true, language: 'typescript' },
    { streaming: false, language: 'typescript' },
    { streaming: true, language: 'c++' },
    { streaming: false, language: 'c#' },
  ])('copies $language without including controls with streaming=$streaming', async ({ streaming, language }) => {
    jest.useFakeTimers();
    const { renderer, component, content } = createTurn();
    const writeText = jest.fn().mockResolvedValue(undefined);
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const source = 'const value = "a long first line";';
    (MarkdownRenderer.render as jest.Mock).mockImplementationOnce(async (_app, _markdown, element: HTMLElement) => {
      const pre = element.createEl('pre');
      pre.createEl('code', { cls: `language-${language}`, text: source });
      pre.createEl('button', { cls: 'copy-code-button' });
    });
    try {
      await renderer.renderContent(content, `\`\`\`${language}\n${source}\n\`\`\``, { deferDiagrams: streaming });
      const pre = content.querySelector('pre')!;
      const header = content.querySelector<HTMLElement>('.claudian-code-header')!;
      expect(header).not.toBeNull();
      expect(header.parentElement).toBe(pre.parentElement);
      expect(header.nextElementSibling).toBe(pre);
      expect(pre.querySelector('button')).toBeNull();
      const button = getByRole<HTMLButtonElement>(header, 'button', { name: `Copy ${language} code` });
      button.focus();
      button.click();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith(source);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(button.getAttribute('aria-label')).toBe('Copied!');
      expect(document.activeElement).toBe(button);
      jest.advanceTimersByTime(1500);
      expect(button.getAttribute('aria-label')).toBe(`Copy ${language} code`);
    } finally {
      renderer.dispose(); component.unload();
      if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      else Reflect.deleteProperty(navigator, 'clipboard');
      jest.useRealTimers();
    }
  });

  it('toggles Mermaid source without re-rendering and keeps the copy action available', async () => {
    const { renderer, component, content, messagesEl } = createTurn();
    const source = 'flowchart LR\nA --> B';
    const render = jest.fn().mockResolvedValue({ svg: '<svg></svg>' });
    jest.mocked(loadMermaid).mockResolvedValueOnce({ render } as never);
    jest.mocked(MarkdownRenderer.render).mockImplementationOnce(async (_app, _markdown, target) => {
      target.createEl('pre').createEl('code', { cls: 'language-claudian-display-only-fence-0', text: source });
    });
    try {
      await renderer.renderContent(content, `\`\`\`mermaid\n${source}\n\`\`\``);
      expect(content.querySelector('.claudian-diagram-block svg')).not.toBeNull();
      const toggle = content.querySelector<HTMLButtonElement>('.claudian-diagram-toggle')!;
      expect(toggle?.getAttribute('aria-label')).toBe('Show diagram source');
      const diagram = content.querySelector<HTMLElement>('.claudian-diagram-block')!;
      const pre = content.querySelector('pre')!;
      expect(pre.hidden).toBe(true);
      expect(diagram.hidden).toBe(false);
      toggle.click();
      expect(pre.hidden).toBe(false);
      expect(pre.textContent).toBe(source);
      expect(diagram.hidden).toBe(true);
      expect(toggle.getAttribute('aria-label')).toBe('Show diagram');
      expect(getByRole(content, 'button', { name: 'Copy diagram source' })).toBeTruthy();
      toggle.click();
      expect(pre.hidden).toBe(true);
      expect(diagram.hidden).toBe(false);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      renderer.dispose();
      component.unload();
      messagesEl.remove();
    }
  });

  it('folds settled OMP work across a whitespace-only streaming block', () => {
    const fixture = createTurn('omp');
    const { renderer, component, messagesEl, assistant, content, text, tool } = fixture;
    try {
      const thought = content.createDiv({ cls: 'claudian-thinking-block', text: 'Inspecting the plan.' });
      assistant.contentBlocks!.push({ type: 'thinking', content: 'Inspecting the plan.' });
      const read = tool('read-plan', 'completed');
      text('\n');
      const denied = tool('cancelled-command', 'completed');
      assistant.toolCalls!.at(-1)!.status = 'error';
      const edit = tool('edit-plan', 'completed');
      const answer = text('The check is complete.');
      renderer.finalizeCompletedWork(assistant);
      const history = messagesEl.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      for (const element of [thought, read, denied, edit]) expect(history.contains(element)).toBe(true);
      expect(history.contains(answer)).toBe(false);
      expect(history.hidden).toBe(true);
      expect(messagesEl.querySelector('.claudian-completed-work.has-errors')).not.toBeNull();
      expect(messagesEl.contains(answer)).toBe(true);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('folds OMP tool batches before a separate final assistant message', () => {
    const fixture = createTurn('omp');
    const { renderer, component, messagesEl, user, assistant, text, tool } = fixture;
    try {
      tool('read-plan', 'completed');
      text('\n');
      tool('cancelled-command', 'completed');
      assistant.toolCalls!.at(-1)!.status = 'error';
      assistant.content = '\n';
      const answer: ChatMessage = {
        id: 'continuation', role: 'assistant', content: 'The check is complete.', timestamp: 3,
        contentBlocks: [{ type: 'text', content: 'The check is complete.' }],
      };
      const source = JSON.stringify(assistant.contentBlocks);
      renderer.renderMessagesInto(messagesEl, [user, assistant, answer]);
      const history = messagesEl.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      const tools = [...messagesEl.querySelectorAll<HTMLElement>('.claudian-tool-call')];
      expect(tools).toHaveLength(2);
      for (const element of tools) expect(history.contains(element)).toBe(true);
      const finalMessage = messagesEl.querySelector('[data-message-id="continuation"]')!;
      expect(finalMessage).not.toBeNull();
      expect(history.contains(finalMessage)).toBe(false);
      expect(history.hidden).toBe(true);
      expect(messagesEl.querySelector('.claudian-completed-work.has-errors')).not.toBeNull();
      messagesEl.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!.click();
      expect(history.hidden).toBe(false);
      expect(JSON.stringify(assistant.contentBlocks)).toBe(source);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('omits standalone periods before OMP tools without hiding final punctuation', () => {
    const fixture = createTurn('omp');
    const { renderer, component, messagesEl, user, assistant } = fixture;
    assistant.content = '.';
    assistant.contentBlocks = [
      { type: 'text', content: '.' },
      { type: 'tool_use', toolId: 'omp-placeholder-edit' },
    ];
    assistant.toolCalls = [{ id: 'omp-placeholder-edit', name: 'Bash', input: {}, status: 'completed' }];
    const final: ChatMessage = {
      id: 'period-final', role: 'assistant', content: '.', timestamp: 3,
      contentBlocks: [{ type: 'text', content: '.' }],
    };
    const source = JSON.stringify(assistant.contentBlocks);
    try {
      renderer.renderMessagesInto(messagesEl, [user, assistant, final]);
      expect(messagesEl.querySelector('[data-transcript-item-id="assistant:block:0"]')).toBeNull();
      expect(messagesEl.querySelector('[data-transcript-item-id="period-final:block:0"]')).not.toBeNull();
      expect(messagesEl.querySelectorAll('.claudian-tool-call')).toHaveLength(1);
      expect(JSON.stringify(assistant.contentBlocks)).toBe(source);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('removes an OMP period when its following tool arrives during streaming', () => {
    const fixture = createTurn('omp');
    const { renderer, component, content, assistant, text, tool, sync } = fixture;
    try {
      const placeholder = text('.');
      tool('omp-progress-tool', 'completed');
      renderer.startCompletedWork(content);
      sync();
      expect(content.contains(placeholder)).toBe(false);
      expect(content.querySelectorAll('.claudian-tool-call')).toHaveLength(1);
      const answer = text('.');
      sync();
      expect(content.contains(answer)).toBe(true);
      expect(assistant.contentBlocks?.filter(b => b.type === 'text')).toHaveLength(2);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('omits Codex reasoning status from hydrated work without changing source blocks', () => {
    const fixture = createTurn('codex');
    const { renderer, component, messagesEl, user, assistant } = fixture;
    assistant.contentBlocks = [
      { type: 'text', content: 'Inspecting files.' },
      { type: 'thinking', content: 'Reviewing required guidance' },
      { type: 'text', content: 'The check is complete.' },
      { type: 'thinking', content: 'Checking references' },
    ];
    const source = JSON.stringify(assistant);
    try {
      renderer.renderMessagesInto(messagesEl, [user, assistant]);
      expect(messagesEl.querySelector('.claudian-thinking-block')).toBeNull();
      expect(messagesEl.textContent).not.toContain('Reviewing required guidance');
      expect(messagesEl.textContent).not.toContain('Checking references');
      expect(JSON.stringify(assistant)).toBe(source);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps the current Codex status outside the expandable work history', () => {
    const fixture = createTurn('codex');
    const { renderer, component, content, text, tool, sync } = fixture;
    try {
      text('Inspecting files.');
      tool('sample-read', 'completed');
      renderer.startCompletedWork(content);
      const status = content.createDiv({ cls: 'claudian-reasoning-status', text: 'Checking references' });
      status.dataset.transcriptItemId = 'assistant:block:2';
      sync({ type: 'thinking', content: 'Checking references' });
      expect(content.querySelector('.claudian-streaming-work-history')?.contains(status)).not.toBe(true);
      expect(status.parentElement).toBe(content);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('shows the running action without exposing arguments or unfolding new batches during inspection', () => {
    const { renderer, component, content, tool, assistant, sync } = createTurn();
    try {
      tool('first', 'running');
      assistant.toolCalls![0].input = { command: 'private command' };
      renderer.startCompletedWork(content, performance.now() - 84_000);
      sync();
      const header = content.querySelector<HTMLButtonElement>('.claudian-streaming-work-header')!;
      expect(header.textContent).toContain('Running command · 1:24');
      expect(header.textContent).not.toContain('private command');
      header.focus();
      assistant.toolCalls![0].status = 'completed';
      assistant.contentBlocks!.push({ type: 'thinking', content: 'Checking' });
      content.createDiv({ cls: 'claudian-thinking-block', text: 'Checking' });
      tool('second', 'running');
      assistant.toolCalls![1].name = 'Read';
      tool('third', 'completed');
      sync();
      expect(header.textContent).toContain('Reading file');
      expect(header.textContent).toContain('3 actions');
      expect(document.activeElement).toBe(header);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      const phases = content.querySelectorAll('.claudian-activity-phase-header');
      expect(phases[phases.length - 1].getAttribute('aria-expanded')).toBe('false');
      const group = phases[phases.length - 1].parentElement!;
      const marker = group.querySelector<HTMLElement>('.claudian-activity-phase-marker')!;
      expect(marker.dataset.icon).toBe('file-search');
      expect(group.dataset.active).toBe('true');
      assistant.toolCalls![1].status = 'completed';
      assistant.toolCalls![2].status = 'running';
      sync();
      expect(marker.dataset.icon).toBe('terminal');
      expect(group.dataset.active).toBe('true');
      assistant.toolCalls![2].status = 'completed';
      sync();
      expect(marker.dataset.icon).toBe('layers');
      expect(group.dataset.active).toBeUndefined();
      expect(header.textContent).toContain('Working · 1:24');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('shows live steps by default and folds only untouched work when the answer settles', () => {
    const { renderer, component, tool, text, content, assistant, sync } = createTurn();
    try {
      tool('a', 'completed');
      tool('b', 'completed');
      renderer.startCompletedWork(content);
      sync();
      const header = content.querySelector<HTMLButtonElement>('.claudian-streaming-work-header')!;
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(content.querySelector<HTMLElement>('.claudian-streaming-work-history')?.hidden).toBe(false);
      expect(content.querySelector('.claudian-activity-phase-header')?.getAttribute('aria-expanded')).toBe('false');
      tool('c', 'completed');
      sync();
      expect(header.getAttribute('aria-expanded')).toBe('true');
      const answer = text('Done');
      renderer.finalizeCompletedWork(assistant);
      expect(content.querySelector<HTMLElement>('.claudian-completed-work-history')?.hidden).toBe(true);
      expect(answer.closest('[hidden]')).toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps the running summary compact after narration, leaves approval visible and restores an open turn', () => {
    const { renderer, component, messagesEl, user, content, tool, assistant, sync, text } = createTurn();
    try {
      text('Inspecting the documents.');
      tool('one', 'completed');
      tool('two', 'completed');
      renderer.startCompletedWork(content, performance.now() - 84_000);
      const approval = content.createDiv({ cls: 'claudian-ask-approval-info', text: 'Allow?' });
      sync();
      const header = content.querySelector<HTMLButtonElement>('.claudian-streaming-work-header')!;
      expect(header?.textContent).toContain('Working · 1:24');
      expect(header.textContent).toContain('2 actions');
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(approval.closest('[hidden]')).toBeNull();
      header.focus();
      header.click();
      header.click();
      approval.remove();
      const answer = text('The check is complete.');
      sync();
      renderer.finalizeTranscriptTurn(projectTranscript([user, assistant])[0], assistant.id);
      expect(messagesEl.querySelector('.claudian-completed-work-header')?.getAttribute('aria-expanded')).toBe('true');
      expect(document.activeElement).toBe(messagesEl.querySelector('.claudian-completed-work-header'));
      expect(answer.closest('[hidden]')).toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps interleaved thoughts and tools in one compact disclosure before and after the answer', () => {
    const { renderer, component, content, tool, assistant, sync, text } = createTurn('antigravity');
    try {
      tool('one', 'completed');
      renderer.startCompletedWork(content);
      for (let index = 0; index < 4; index++) {
        const thought = 'Checking item ' + index;
        assistant.contentBlocks!.push({ type: 'thinking', content: thought });
        content.createDiv({ cls: 'claudian-thinking-block', text: thought });
        tool('next-' + index, 'completed');
        sync();
      }
      const header = content.querySelector<HTMLButtonElement>('button.claudian-streaming-work-header')!;
      expect(header).not.toBeNull();
      const history = content.querySelector<HTMLElement>('.claudian-streaming-work-history')!;
      expect(history.hidden).toBe(false);
      expect(header.getAttribute('aria-controls')).toBe(history.id);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(history.querySelectorAll('.claudian-tool-call')).toHaveLength(5);
      expect(content.querySelectorAll(':scope > .claudian-activity-phase')).toHaveLength(0);
      header.click();
      const answer = text('The check is complete.');
      sync();
      expect(history.hidden).toBe(true);
      expect(history.contains(answer)).toBe(false);
      renderer.finalizeCompletedWork(assistant);
      const settled = content.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      expect(settled.hidden).toBe(true);
      expect(settled.contains(answer)).toBe(false);
      expect(settled.querySelectorAll('.claudian-tool-call')).toHaveLength(5);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('preserves an expanded live activity phase after the turn settles', () => {
    const fixture = createTurn();
    const { messagesEl, renderer, component, assistant, text, tool, sync } = fixture;
    try {
      text('Inspecting the files.');
      const read = tool('read', 'completed');
      tool('read-more', 'completed');
      renderer.startCompletedWork(fixture.content);
      text('Checking their references.');
      assistant.contentBlocks!.pop();
      sync({ type: 'text', content: 'Checking their references.' });
      let history = messagesEl.querySelector<HTMLElement>('.claudian-streaming-work-history')!;
      let header = messagesEl.querySelector<HTMLElement>('.claudian-streaming-work-header')!;
      expect(history.hidden).toBe(false);
      expect(header.tagName).toBe('BUTTON');
      expect(header.getAttribute('aria-expanded')).toBe('true');
      expect(header.querySelector('.claudian-completed-work-indicator')).not.toBeNull();
      expect(history.hidden).toBe(false);
      sync({ type: 'text', content: 'Checking more references.' });
      history = messagesEl.querySelector<HTMLElement>('.claudian-streaming-work-history')!;
      header = messagesEl.querySelector<HTMLElement>('.claudian-streaming-work-header')!;
      expect(history.hidden).toBe(false);
      expect(header.tagName).toBe('BUTTON');
      const phaseHeader = history.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      const phaseDetails = history.querySelector<HTMLElement>('.claudian-activity-phase-details')!;
      const wasHidden = phaseDetails.hidden;
      phaseHeader.click();
      expect(phaseDetails.hidden).toBe(!wasHidden);
      expect(history.hidden).toBe(false);
      text('The final answer.');
      renderer.finalizeCompletedWork(assistant);
      const completed = messagesEl.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      const completedHeader = messagesEl.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!;
      expect(completed.hidden).toBe(false);
      expect(completed.contains(read)).toBe(true);
      expect(completed.querySelector<HTMLElement>('.claudian-activity-phase-details')?.hidden).toBe(false);
      completedHeader.click();
      expect(completed.hidden).toBe(true);
      completedHeader.click();
      expect(completed.hidden).toBe(false);
    } finally {
      renderer.dispose();
      component.unload();
    }
  });

  it('settles completed background and trailing work before the answer, keeping pending work visible', () => {
    const fixture = createTurn();
    const { messagesEl, renderer, component, user, assistant, content, text, tool, sync } = fixture;
    try {
      text('Inspecting the files.');
      const read = tool('read', 'completed');
      renderer.startCompletedWork(content);
      sync();
      text('Starting the background check.');
      const background = tool('background', 'completed', true);
      sync();
      const answer = text('The check is complete.');
      const tail = tool('late-command', 'completed');
      const thought = content.createDiv({ cls: 'claudian-thinking-block', text: 'Verifying the result.' });
      assistant.contentBlocks!.push({ type: 'thinking', content: 'Verifying the result.' });
      const running = tool('still-running', 'running', true);
      const pending = content.createDiv({ cls: 'claudian-ask-question-inline', text: 'Confirm the next step?' });
      sync();
      const turn = projectTranscript([user, assistant])[0];
      renderer.finalizeTranscriptTurn(turn, assistant.id);
      const fold = messagesEl.querySelector<HTMLElement>('.claudian-completed-work')!;
      const history = fold.querySelector<HTMLElement>('.claudian-completed-work-history')!;
      expect(history.hidden).toBe(true);
      for (const element of [read, background, tail, thought]) expect(history.contains(element)).toBe(true);
      for (const element of [answer, running, pending]) {
        expect(messagesEl.contains(element)).toBe(true);
        expect(history.contains(element)).toBe(false);
      }
      expect(fold.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(messagesEl.querySelectorAll('.claudian-tool-call')).toHaveLength(4);
      expect(messagesEl.querySelectorAll('.claudian-completed-work')).toHaveLength(1);
      fold.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!.click();
      expect(history.hidden).toBe(false);
    } finally {
      renderer.dispose();
      component.unload();
    }
  });
});

describe('MessageRenderer clipboard window', () => {
  it('uses the code button owner window after moving into a popout document', async () => {
    const frame = document.createElement('iframe'); document.body.appendChild(frame);
    const secondary = frame.contentDocument!;
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const mainWrite = jest.fn().mockResolvedValue(undefined);
    const popoutWrite = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mainWrite } });
    Object.defineProperty(frame.contentWindow!.navigator, 'clipboard', { configurable: true, value: { writeText: popoutWrite } });
    const { renderer, component, messagesEl } = createTurn();
    try {
      (MarkdownRenderer.render as jest.Mock).mockImplementationOnce(async (_app, _markdown, element: HTMLElement) => {
        element.createEl('pre').createEl('code', { text: 'example code' });
      });
      await renderer.renderContent(messagesEl, 'Code example');
      secondary.body.appendChild(secondary.adoptNode(messagesEl));
      const button = messagesEl.querySelector<HTMLButtonElement>('.claudian-code-copy-btn')!;
      expect(button.ownerDocument.defaultView).toBe(frame.contentWindow);
      button.click(); await Promise.resolve(); await Promise.resolve();
      expect(popoutWrite).toHaveBeenCalledWith('example code');
      expect(mainWrite).not.toHaveBeenCalled();
    } finally { renderer.dispose(); component.unload(); frame.remove();
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor); else Reflect.deleteProperty(navigator, 'clipboard'); document.body.replaceChildren(); }
  });
});


describe('MessageRenderer message copy ownership', () => {
  it.each(['assistant', 'user'] as const)('copies %s text and resets feedback using the owning window', async role => {
    const frame = document.createElement('iframe'); document.body.appendChild(frame);
    const owner = frame.contentWindow!;
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const mainWrite = jest.fn().mockResolvedValue(undefined);
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mainWrite } });
    Object.defineProperty(owner.navigator, 'clipboard', { configurable: true, value: { writeText } });
    const timeout = jest.spyOn(owner, 'setTimeout').mockReturnValue(17);
    const clear = jest.spyOn(owner, 'clearTimeout');
    const { renderer, component, messagesEl, content } = createTurn();
    try {
      if (role === 'assistant') renderer.addTextCopyButton(content, '**Original Markdown**');
      else renderer.addMessage({ id: 'copy-user', role: 'user', content: '**Original Markdown**', timestamp: 1 });
      frame.contentDocument!.body.appendChild(frame.contentDocument!.adoptNode(messagesEl));
      const button = messagesEl.querySelector<HTMLButtonElement>(role === 'assistant' ? '.claudian-text-copy-btn' : '.claudian-user-msg-copy-btn')!;
      button.click(); await Promise.resolve();
      button.click(); await Promise.resolve();
      expect(writeText.mock.calls).toEqual([['**Original Markdown**'], ['**Original Markdown**']]);
      expect(mainWrite).not.toHaveBeenCalled();
      expect(clear).toHaveBeenCalledWith(17);
      expect(timeout).toHaveBeenLastCalledWith(expect.any(Function), 1500);
      expect(button.classList.contains('copied')).toBe(true);
      (timeout.mock.calls.at(-1)![0] as () => void)();
      expect(button.classList.contains('copied')).toBe(false);
      Object.defineProperty(owner.navigator, 'clipboard', { configurable: true, value: undefined });
      button.click(); await Promise.resolve();
      expect(mainWrite).not.toHaveBeenCalled();
      expect(button.classList.contains('copied')).toBe(false);
    } finally {
      timeout.mockRestore(); clear.mockRestore(); renderer.dispose(); component.unload(); frame.remove(); messagesEl.remove();
      if (descriptor) Object.defineProperty(navigator, 'clipboard', descriptor); else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});

describe('thinking and tool hierarchy', () => {
  it('preserves order and independent disclosures when replaying two tool batches around a thought', () => {
    const { renderer, component, messagesEl, user, assistant } = createTurn('antigravity');
    try {
      assistant.toolCalls = ['a', 'b', 'c'].map(id => ({
        id, name: 'Read', input: { file_path: id + '.md' }, status: 'completed',
      }));
      assistant.contentBlocks = [
        { type: 'tool_use', toolId: 'a' },
        { type: 'tool_use', toolId: 'b' },
        { type: 'thinking', content: 'Evaluate the draft.' },
        { type: 'tool_use', toolId: 'c' },
        { type: 'text', content: assistant.content },
      ];
      renderer.renderMessages([user, assistant], () => 'Welcome');
      const history = messagesEl.querySelector('.claudian-completed-work-history')!;
      const [tools, thought, last] = Array.from(history.children);
      expect(tools.querySelectorAll('.claudian-tool-call')).toHaveLength(2);
      expect(tools.querySelector('.claudian-activity-phase-label')?.textContent).toBe('Read 2 files');
      expect(tools.querySelector('.claudian-activity-phase-marker')?.getAttribute('aria-hidden')).toBe('true');
      expect(thought.querySelector('.claudian-thinking-block')).toBeTruthy();
      expect(last.getAttribute('data-tool-id')).toBe('c');
      messagesEl.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!.click();
      getByRole(thought as HTMLElement, 'button', { name: 'Evaluate the draft.' }).click();
      expect(thought.querySelector('.claudian-activity-phase-header')?.getAttribute('aria-expanded')).toBe('true');
      expect(tools.querySelector('.claudian-activity-phase-header')?.getAttribute('aria-expanded')).toBe('false');
    } finally { renderer.dispose(); component.unload(); }
  });

  it('counts unique files when an activity phase edits or reads the same file multiple times', () => {
    const { renderer, component, messagesEl, user, assistant } = createTurn('claude');
    try {
      assistant.toolCalls = [
        { id: 'r1', name: 'Read', input: { file_path: 'notes/Draft.md' }, status: 'completed' },
        { id: 'r2', name: 'Read', input: { file_path: 'notes/Draft.md' }, status: 'completed' },
        { id: 'e1', name: 'Edit', input: { file_path: 'notes/Draft.md' }, status: 'completed' },
        { id: 'e2', name: 'Edit', input: { file_path: 'notes/Draft.md' }, status: 'completed' },
      ];
      assistant.contentBlocks = [
        { type: 'tool_use', toolId: 'r1' },
        { type: 'tool_use', toolId: 'r2' },
        { type: 'tool_use', toolId: 'e1' },
        { type: 'tool_use', toolId: 'e2' },
        { type: 'text', content: assistant.content },
      ];
      renderer.renderMessages([user, assistant], () => 'Welcome');
      const labels = Array.from(
        messagesEl.querySelectorAll('.claudian-completed-work-history .claudian-activity-phase-label'),
        (el) => el.textContent,
      );
      expect(labels).toEqual(['Read 1 file and edited 1 file']);
    } finally { renderer.dispose(); component.unload(); }
  });

  it('keeps a single read outside the following thought during streaming and after completion', () => {
    const { renderer, component, content, assistant, text, sync } = createTurn('antigravity');
    try {
      const read = content.createDiv({ cls: 'claudian-tool-call', attr: { 'data-tool-id': 'read' } });
      read.createSpan({ cls: 'claudian-tool-name', text: 'Read' });
      assistant.toolCalls!.push({ id: 'read', name: 'Read', input: { file_path: 'Draft.md' }, status: 'completed' });
      assistant.contentBlocks!.push({ type: 'tool_use', toolId: 'read' });
      sync();
      const thought = content.createDiv({ cls: 'claudian-thinking-block', text: 'Evaluating the draft' });
      const block = { type: 'thinking', content: 'Evaluating the draft' } as const;
      sync(block);
      const check = () => {
        const phase = thought.closest<HTMLElement>('.claudian-activity-phase')!;
        expect(phase.dataset.kind).toBe('think');
        expect(read.parentElement).toBe(phase.parentElement);
        expect(read.nextElementSibling).toBe(phase);
        expect(content.querySelectorAll('.claudian-tool-call')).toHaveLength(1);
        expect(content.querySelectorAll('.claudian-thinking-block')).toHaveLength(1);
      };
      check();
      assistant.contentBlocks!.push(block);
      text(assistant.content);
      renderer.finalizeCompletedWork(assistant);
      check();
    } finally { renderer.dispose(); component.unload(); }
  });
});

describe('single reasoning disclosure', () => {
  it('keeps one live control when another thought joins an open group', () => {
    const { renderer, component, content, assistant, sync, tool } = createTurn('antigravity');
    tool('first', 'completed');
    const first = createThinkingBlock(content);
    const toggled = jest.fn();
    try {
      first.content = 'First';
      first.contentEl.setText(first.content);
      sync({ type: 'thinking', content: first.content });
      const header = content.querySelector<HTMLButtonElement>('.claudian-activity-phase-header')!;
      expect(header.getAttribute('aria-expanded')).toBe('false');
      expect(header.textContent).toBe('First');
      header.click();
      expect(first.isExpanded).toBe(true);
      finalizeThinkingBlock(first);
      assistant.contentBlocks!.push({ type: 'thinking', content: first.content });
      const second = createThinkingBlock(content, { onToggle: toggled });
      try {
        second.content = 'Second';
        second.contentEl.setText(second.content);
        sync({ type: 'thinking', content: second.content });
        expect(toggled).toHaveBeenLastCalledWith(true);
        expect(header.textContent).toBe('Reasoning');
        expect(content.querySelectorAll('.claudian-activity-phase-header')).toHaveLength(1);
        expect(content.querySelector('.claudian-thinking-header')).toBeNull();
        expect(first.contentEl.closest('.claudian-activity-phase')).toBe(second.contentEl.closest('.claudian-activity-phase'));
        header.click();
        expect(toggled).toHaveBeenLastCalledWith(false);
        expect(header.textContent).toBe('First');
      } finally { finalizeThinkingBlock(second); }
    } finally { finalizeThinkingBlock(first); renderer.dispose(); component.unload(); }
  });

  it('groups adjacent stored thoughts even if a turn ends without an answer', () => {
    const { renderer, component, messagesEl, user, assistant } = createTurn('antigravity');
    try {
      assistant.content = '';
      assistant.contentBlocks = [
        { type: 'thinking', content: 'One' }, { type: 'thinking', content: 'Two' },
      ];
      renderer.renderMessages([user, assistant], () => 'Welcome');
      expect(messagesEl.querySelectorAll('.claudian-activity-phase-header')).toHaveLength(1);
      expect(messagesEl.querySelectorAll('.claudian-thinking-content')).toHaveLength(2);
      expect(messagesEl.querySelector('.claudian-thinking-header')).toBeNull();
    } finally { renderer.dispose(); component.unload(); }
  });

  it('opens all adjacent reasoning bodies in order without nesting summaries or merging across tools', async () => {
    setLocale('zh-CN');
    const { renderer, component, messagesEl, user, assistant } = createTurn('antigravity');
    const render = jest.spyOn(renderer, 'renderContent').mockImplementation(async (el, value) => { el.setText(value); });
    try {
      assistant.toolCalls = ['a', 'b'].map(id => ({
        id, name: 'Read', input: { file_path: id + '.md' }, status: 'completed',
      }));
      assistant.contentBlocks = [
        { type: 'tool_use', toolId: 'a' },
        { type: 'thinking', content: 'First paragraph.' },
        { type: 'thinking', content: '  ' },
        { type: 'thinking', content: 'Second paragraph.' },
        { type: 'tool_use', toolId: 'b' },
        { type: 'thinking', content: 'After the tool.' },
        { type: 'text', content: assistant.content },
      ];
      renderer.renderMessages([user, assistant], () => 'Welcome');
      const phases = messagesEl.querySelectorAll<HTMLElement>('.claudian-activity-phase[data-kind="think"]');
      expect(phases).toHaveLength(2);
      const first = phases[0];
      messagesEl.querySelector<HTMLButtonElement>('.claudian-completed-work-header')!.click();
      const button = getByRole(first, 'button', { name: 'First paragraph.' });
      expect(button.getAttribute('aria-expanded')).toBe('false');
      button.click();
      expect(button.textContent).toBe('思考过程');
      const body = first.querySelector<HTMLElement>('.claudian-activity-phase-details')!;
      expect(body.hidden).toBe(false);
      expect(body.querySelector('.claudian-thinking-header, .claudian-thinking-label, [role=button]')).toBeNull();
      expect(Array.from(body.querySelectorAll('.claudian-thinking-content'), el => el.textContent))
        .toEqual(['First paragraph.', 'Second paragraph.']);
      expect(body.querySelector('.claudian-hidden')).toBeNull();
      expect(phases[1].querySelector('button')?.getAttribute('aria-expanded')).toBe('false');
      expect(phases[1].querySelector('button')?.textContent).toBe('After the tool.');
      button.click();
      button.click();
      expect(render.mock.calls.filter(([, value]) => value === 'Second paragraph.')).toHaveLength(1);
    } finally { render.mockRestore(); renderer.dispose(); component.unload(); setLocale('en'); }
  });
});

it('requests a composer edit on saved prompts and refreshes version controls after returning to the source', () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const versions: string[] = [];
  const edit = jest.fn();
  const component = new Component();
  const renderer = new MessageRenderer(
    { app: {}, settings: {} } as FeatureHost, component, host, undefined, undefined,
    () => ProviderRegistry.getCapabilities('codex'), undefined, undefined, undefined, undefined, undefined, undefined,
    () => ({ current: 'a', versions, editable: true, navigate: jest.fn(), edit }),
  );
  const prompt: ChatMessage = {
    id: 'user', role: 'user', timestamp: 1,
    content: 'Check the files.\n\n<editor_selection path="Notes/Guide.md" lines="1-2">\n<![CDATA[See @Other.md here]]>\n</editor_selection>',
    executionInput: { schemaVersion: 1, canonicalText: 'Check the files.', context: { contextFiles: ['Other.md'] } },
  };
  renderer.renderMessages([prompt], () => '');
  expect(getByRole(host, 'button', { name: 'Edit' })).toBeTruthy();
  expect(getByRole(host, 'button', { name: 'Other.md' })).toBeTruthy();
  versions.push('a', 'b');
  renderer.refreshPromptActions([prompt]);
  getByRole(host, 'button', { name: 'Edit' }).click();
  expect(edit).toHaveBeenCalledWith('Check the files.');
  expect(getByRole(host, 'button', { name: 'Next branch' })).toBeTruthy();
  renderer.dispose();
  host.remove();
});

it('keeps renderMessages pinned to the bottom as async content grows until user scrolls', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  let height = 500;
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(host, 'scrollHeight', { configurable: true, get: () => height });
  const component = new Component();
  const renderer = new MessageRenderer({ app: {}, settings: {} } as FeatureHost, component, host);
  try {
    renderer.renderMessages([
      { id: 'u1', role: 'user', content: 'Hello', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'World', timestamp: 2 },
    ], () => '');
    expect(host.scrollTop).toBe(500);

    // Simulate async Markdown expanding scrollHeight after initial render
    height = 1800;
    host.lastElementChild?.appendChild(document.createElement('p'));
    await Promise.resolve();
    expect(host.scrollTop).toBe(1800);

    // Once the user scrolls up, subsequent async mutations must not override their position
    host.dispatchEvent(new Event('wheel'));
    host.scrollTop = 200;
    height = 2400;
    host.lastElementChild?.appendChild(document.createElement('p'));
    await Promise.resolve();
    expect(host.scrollTop).toBe(200);
  } finally {
    renderer.dispose();
    component.unload();
    host.remove();
  }
});

it('shows the handoff action on completed assistant messages only when another agent is available', () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const component = new Component();
  let available = true;
  const onHandoff = jest.fn();
  const renderer = new MessageRenderer(
    { app: {}, settings: {} } as FeatureHost,
    component,
    host,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { onHandoff, canHandoff: () => available },
  );
  try {
    renderer.renderMessages([
      { id: 'u1', role: 'user', content: 'Analyze this note', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'Here is the analysis.', timestamp: 2 },
      { id: 'a2', role: 'assistant', content: 'Partial...', timestamp: 3, isInterrupt: true },
    ], () => '');

    const buttons = host.querySelectorAll<HTMLButtonElement>('.claudian-message-handoff-btn');
    expect(buttons).toHaveLength(1);
    buttons[0].click();
    expect(onHandoff).toHaveBeenCalledTimes(1);

    available = false;
    renderer.renderMessages([
      { id: 'u1', role: 'user', content: 'Analyze this note', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'Here is the analysis.', timestamp: 2 },
    ], () => '');
    expect(host.querySelector('.claudian-message-handoff-btn')).toBeNull();
  } finally {
    renderer.dispose();
    component.unload();
    host.remove();
  }
});
