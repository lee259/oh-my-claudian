/** @jest-environment jsdom */
import '@/providers';

import { Component } from 'obsidian';

import { syncComposerAutoScroll } from '@/features/chat/controllers/ComposerAutoScroll';
import { StreamController, type StreamControllerDeps } from '@/features/chat/controllers/StreamController';
import { MessageRenderer } from '@/features/chat/rendering/MessageRenderer';
import { ChatState } from '@/features/chat/state/ChatState';
import type { FeatureHost } from '@/features/FeatureHost';

HTMLElement.prototype.empty = function () { this.replaceChildren(); };
HTMLElement.prototype.setText = function (text: string) { this.textContent = text; };

function mount() {
  const messages = document.body.createDiv();
  const component = new Component();
  const state = new ChatState();
  const plugin = { app: {}, settings: { enableAutoScroll: true } } as FeatureHost;
  const renderer = new MessageRenderer(plugin, component, messages, undefined, undefined,
    undefined, undefined, undefined, () => state.autoScrollEnabled);
  const stream = new StreamController({
    plugin, state, renderer, getMessagesEl: () => messages,
  } as unknown as StreamControllerDeps);
  const geometry = { height: 400, content: 900, prompt: 800, promptHeight: 80 };
  let top = 0;
  Object.defineProperties(messages, {
    clientHeight: { get: () => geometry.height },
    scrollHeight: { get: () => geometry.content },
    scrollTop: { get: () => top, set: value => { top = Math.max(0, Math.min(value, geometry.content - geometry.height)); } },
  });
  messages.getBoundingClientRect = () => new DOMRect(0, 100, 320, geometry.height);
  const prompt = (id: string, content = 'Review this note') => {
    const el = renderer.addMessage({ id, role: 'user', content, timestamp: 1 });
    el.getBoundingClientRect = () => new DOMRect(0, 100 + geometry.prompt - top, 300, geometry.promptHeight);
    return el;
  };
  const answer = (id: string) => {
    const el = renderer.addMessage({ id, role: 'assistant', content: '', timestamp: 2 });
    state.currentContentEl = el.querySelector('.claudian-message-content');
    return el;
  };
  const cleanup = () => {
    renderer.dispose();
    component.unload();
    messages.remove();
  };
  return { messages, geometry, renderer, stream, prompt, answer, plugin, state, cleanup };
}

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

it('follows short output, stops at the latest prompt and re-arms on the next send', async () => {
  const { messages, geometry, stream, prompt, answer, cleanup } = mount();
  try {
    prompt('p1');
    answer('a1');
    expect(messages.scrollTop).toBe(500);
    geometry.content = 1100;
    await stream.appendText('Short');
    await jest.advanceTimersByTimeAsync(200);
    expect(messages.scrollTop).toBe(700);
    geometry.content = 1800;
    await stream.appendText(' longer');
    await jest.advanceTimersByTimeAsync(200);
    expect(messages.scrollTop).toBe(800);
    geometry.content = 2300;
    syncComposerAutoScroll(() => true, () => true, () => messages);
    await jest.advanceTimersByTimeAsync(50);
    expect(messages.scrollTop).toBe(800);
    geometry.prompt = 2300;
    geometry.content = 2400;
    prompt('p2');
    answer('a2');
    expect(messages.scrollTop).toBe(2000);
  } finally { cleanup(); }
});

it('leaves room for the reply when the prompt fills the viewport', () => {
  const { messages, geometry, prompt, answer, cleanup } = mount();
  try {
    geometry.promptHeight = 650;
    prompt('tall');
    geometry.content = 2200;
    answer('reply');
    expect(messages.scrollTop).toBe(1390);
  } finally { cleanup(); }
});

it('respects a pause before a queued scroll and a disabled setting on a new send', async () => {
  const { messages, geometry, prompt, answer, state, plugin, renderer, cleanup } = mount();
  try {
    prompt('first');
    answer('reply');
    syncComposerAutoScroll(() => true, () => state.autoScrollEnabled, () => messages);
    geometry.content = 1800;
    state.autoScrollEnabled = false;
    messages.scrollTop = 320;
    await jest.advanceTimersByTimeAsync(50);
    expect(messages.scrollTop).toBe(320);
    state.autoScrollEnabled = true;
    plugin.settings.enableAutoScroll = false;
    prompt('second');
    answer('next');
    expect(messages.scrollTop).toBe(320);
    renderer.renderMessages([], () => '');
    expect(messages.scrollTop).toBe(1400);
  } finally { cleanup(); }
});

it('anchors a hidden prompt to its foreground reply, skipping background output', async () => {
  const { messages, geometry, renderer, answer, stream, cleanup } = mount();
  try {
    renderer.addMessage({ id: 'hidden', role: 'user', content: '', timestamp: 1 });
    const background = renderer.addMessage({
      id: 'background', role: 'assistant', content: '', timestamp: 2, isAutomaticResponse: true,
    });
    background.getBoundingClientRect = () => new DOMRect(0, 900 - messages.scrollTop, 300, 100);
    const reply = answer('reply');
    reply.getBoundingClientRect = () => new DOMRect(0, 1000 - messages.scrollTop, 300, 900);
    geometry.content = 1800;
    await stream.appendText('Answer');
    await jest.advanceTimersByTimeAsync(200);
    expect(messages.scrollTop).toBe(900);
  } finally { cleanup(); }
});

it('follows image-only sends once the hidden viewport has a layout and disconnects on disposal', () => {
  const original = Object.getOwnPropertyDescriptor(window, 'ResizeObserver');
  let resize = () => {};
  const disconnect = jest.fn();
  Object.defineProperty(window, 'ResizeObserver', { configurable: true, value: class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    disconnect = disconnect;
  } });
  const { messages, renderer, geometry, cleanup } = mount();
  try {
    geometry.height = 0;
    const image = renderer.addMessage({
      id: 'image', role: 'user', content: '', timestamp: 1,
      images: [{ id: 'img', name: 'test.png', mediaType: 'image/png', data: 'abc', size: 3, source: 'paste' }],
    });
    image.getBoundingClientRect = () => new DOMRect(0, 800, 300, 100);
    expect(messages.scrollTop).toBe(0);
    geometry.height = 400;
    resize();
    expect(messages.scrollTop).toBe(500);
    renderer.dispose();
    expect(disconnect).toHaveBeenCalled();
    geometry.content = 1800;
    resize();
    expect(messages.scrollTop).toBe(500);
  } finally {
    cleanup();
    if (original) Object.defineProperty(window, 'ResizeObserver', original);
    else Reflect.deleteProperty(window, 'ResizeObserver');
  }
});

it('can follow beyond the prompt while still respecting reader pause and disabled scrolling', async () => {
  const { messages, geometry, stream, prompt, answer, plugin, state, cleanup } = mount();
  try {
    plugin.settings.followReplyToEnd = true;
    prompt('question');
    answer('answer');
    const grow = async (height: number) => {
      geometry.content = height;
      await stream.appendText(' more');
      await jest.advanceTimersByTimeAsync(200);
    };
    await grow(1800);
    expect(messages.scrollTop).toBe(1400);
    state.autoScrollEnabled = false;
    messages.scrollTop = 1050;
    await grow(2100);
    expect(messages.scrollTop).toBe(1050);
    state.autoScrollEnabled = true;
    await grow(2300);
    expect(messages.scrollTop).toBe(1900);
    plugin.settings.enableAutoScroll = false;
    await grow(2500);
    expect(messages.scrollTop).toBe(1900);
  } finally { cleanup(); }
});

it('holds the reading position while inspecting live work and respects an earlier manual pause', () => {
  const { renderer, messages, geometry, prompt, answer, state, plugin, cleanup } = mount();
  try {
    plugin.settings.followReplyToEnd = true;
    prompt('p');
    const content = answer('a').querySelector<HTMLElement>('.claudian-message-content')!;
    content.createDiv({ cls: 'claudian-tool-call', attr: { 'data-tool-id': 'read' } });
    renderer.startCompletedWork(content);
    renderer.syncStreamingActivity({
      id: 'a', role: 'assistant', content: '', timestamp: 2,
      contentBlocks: [{ type: 'tool_use', toolId: 'read' }],
      toolCalls: [{ id: 'read', name: 'Read', status: 'running', input: {} }],
    }, content);
    const header = content.querySelector<HTMLButtonElement>('.claudian-streaming-work-header')!;
    const grow = () => {
      geometry.content += 500;
      syncComposerAutoScroll(() => true, () => state.autoScrollEnabled, () => messages);
      jest.advanceTimersByTime(50);
    };
    expect(header.getAttribute('aria-expanded')).toBe('true');
    grow();
    expect(messages.scrollTop).toBe(1000);
    const nested = content.querySelector('.claudian-tool-call')!.createEl('button', { attr: { 'aria-expanded': 'false' } });
    nested.click();
    grow();
    expect(messages.scrollTop).toBe(1000);
    header.click();
    grow();
    expect(messages.scrollTop).toBe(2000);
    state.autoScrollEnabled = false;
    header.click();
    header.click();
    grow();
    expect(messages.scrollTop).toBe(2000);
  } finally { cleanup(); }
});

it('uses smooth scrolling for newly sent user messages and instant scroll for streaming chunks', async () => {
  const { messages, geometry, stream, prompt, answer, plugin, cleanup } = mount();
  plugin.settings.followReplyToEnd = true;
  const scrollTo = jest.fn((options?: ScrollToOptions | number) => {
    if (typeof options === 'object' && options?.top !== undefined) {
      messages.scrollTop = options.top;
    }
  });
  (messages as unknown as { scrollTo: typeof scrollTo }).scrollTo = scrollTo;
  try {
    const userEl = prompt('smooth-p1');
    expect(userEl.classList.contains('claudian-message-entering')).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith({ top: 900, behavior: 'smooth' });

    scrollTo.mockClear();
    answer('smooth-a1');
    geometry.content = 1100;
    await stream.appendText('Streaming chunk');
    await jest.advanceTimersByTimeAsync(200);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(messages.scrollTop).toBe(700);
  } finally { cleanup(); }
});
