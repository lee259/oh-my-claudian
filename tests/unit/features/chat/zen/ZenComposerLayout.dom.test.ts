/** @jest-environment jsdom */
import { ZenComposerLayout } from '@/features/chat/zen/ZenComposerLayout';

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
  const layout = new ZenComposerLayout(root);
  const stacked = () => {
    layout.refresh();
    return root.classList.contains('is-stacked');
  };
  try {
    expect(stacked()).toBe(false);
    textWidth = 450;
    expect(stacked()).toBe(true);
    textWidth = 55;
    expect(stacked()).toBe(false);
    width = 260;
    expect(stacked()).toBe(true);
    width = 580;
    editor.textContent = 'a\nb';
    expect(stacked()).toBe(true);
    editor.textContent = 'short';
    const row = root.querySelector('.claudian-context-row')!;
    row.innerHTML = '<div class="claudian-context-chip" data-context-slot="images"></div>';
    expect(stacked()).toBe(true);
    row.innerHTML = '<div class="claudian-context-chip" data-context-slot="current-note"></div>';
    expect(stacked()).toBe(false);
    expect(root.querySelector('.claudian-composer-editor')).toBe(editor);
  } finally {
    layout.destroy();
    mock.mockRestore();
    root.remove();
  }
});
