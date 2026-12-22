/** @jest-environment jsdom */
import { shouldStackComposer } from '@/features/chat/zen/useZenComposerLayout';

it('reflows with available space, actual text and attachment rows, without replacing the editor', () => {
  const root = document.createElement('div');
  root.innerHTML = '<div class="claudian-active-input-slot"><div class="claudian-input-wrapper"><div class="claudian-context-row"></div><div class="claudian-input-editor"><div class="claudian-composer-editor">short</div></div><div class="claudian-input-toolbar"></div></div></div>';
  document.body.append(root);
  const editor = root.querySelector<HTMLElement>('.claudian-composer-editor')!;
  const wrapper = root.querySelector<HTMLElement>('.claudian-input-wrapper')!;
  const tools = root.querySelector<HTMLElement>('.claudian-input-toolbar')!;
  let width = 580;
  let textWidth = 55;
  Object.defineProperty(wrapper, 'clientWidth', { get: () => width });
  Object.defineProperty(tools, 'offsetWidth', { value: 220 });
  const range = document.createRange();
  range.getBoundingClientRect = () => ({ width: textWidth, height: 20 } as DOMRect);
  const mock = jest.spyOn(document, 'createRange').mockReturnValue(range);
  const stacked = (attached = false) => shouldStackComposer({ editor, wrapper, toolbar: tools, attached });
  try {
    expect(stacked()).toBe(false);
    textWidth = 450;
    expect(stacked()).toBe(true);
    textWidth = 55;
    expect(stacked()).toBe(false);
    // A compact prompt still fits between the history button and a long model label.
    width = 390;
    textWidth = 84;
    expect(stacked()).toBe(false);
    textWidth = 110;
    expect(stacked()).toBe(true);
    textWidth = 55;
    width = 260;
    expect(stacked()).toBe(true);
    width = 580;
    editor.textContent = 'a\nb';
    expect(stacked()).toBe(true);
    editor.textContent = 'short';
    expect(stacked(true)).toBe(false);
    expect(stacked()).toBe(false);
    expect(root.querySelector('.claudian-composer-editor')).toBe(editor);
  } finally {
    mock.mockRestore();
    root.remove();
  }
});
