/** @jest-environment jsdom */

import { MarkdownPreviewRenderer } from 'obsidian';

import { renderWithMathSource, selectedMathText } from '@/features/chat/rendering/renderedMath';

jest.mock('obsidian', () => ({
  MarkdownPreviewRenderer: {
    registerPostProcessor: jest.fn(),
    unregisterPostProcessor: jest.fn(),
  },
}));

it('captures block TeX before synchronous typesetting and unregisters even on failure', () => {
  const root = document.createElement('div');
  root.innerHTML = '<span class="math math-block">x % note\n+ y</span>';
  const block = root.firstElementChild!;
  const register = jest.mocked(MarkdownPreviewRenderer.registerPostProcessor);
  expect(() => renderWithMathSource(() => {
    const [capture, order] = register.mock.calls[0];
    expect(order).toBe(-1);
    capture(root, {} as never);
    block.innerHTML = '<i></i>';
    throw new Error('render failed');
  })).toThrow('render failed');
  expect(MarkdownPreviewRenderer.unregisterPostProcessor).toHaveBeenCalledWith(register.mock.calls[0][0]);
  const range = document.createRange();
  range.selectNodeContents(block);
  expect(selectedMathText(range)).toBe('$$x % note\n+ y$$');
});
