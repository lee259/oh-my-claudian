/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { SubagentTranscriptPanel } from '@/features/chat/ui/SubagentTranscriptPanel';

function fixture() {
  const host = document.body.createDiv({ cls: 'claudian-messages-wrapper' });
  Object.defineProperty(host, 'clientHeight', { value: 600 });
  const main = host.createDiv({ cls: 'claudian-messages' });
  const panel = new SubagentTranscriptPanel(host);
  panel.open({ description: 'Review' });
  const root = host.querySelector<HTMLElement>('.claudian-subagent-transcript')!;
  return { panel, root, main, host };
}

afterEach(() => document.body.replaceChildren());

it('opens a split view and toggles height without replacing either scroll surface', () => {
  const { panel, root, main } = fixture();
  const button = root.querySelector<HTMLButtonElement>('.claudian-agent-expand')!;
  const body = root.querySelector<HTMLElement>('.claudian-subagent-transcript-messages')!;
  main.scrollTop = 84;
  body.scrollTop = 32;
  expect(button.getAttribute('aria-pressed')).toBe('false');
  button.click();
  expect(root.classList.contains('is-full-height')).toBe(true);
  expect(button.getAttribute('aria-pressed')).toBe('true');
  button.click();
  expect(main.scrollTop).toBe(84);
  expect(body.scrollTop).toBe(32);
  expect(root.contains(body)).toBe(true);
  button.click();
  panel.close();
  panel.open();
  expect(button.getAttribute('aria-pressed')).toBe('false');
});

it('supports keyboard sizing, pointer cancellation and resetting the split', () => {
  const { root } = fixture();
  const grip = root.querySelector<HTMLElement>('[role="separator"]')!;
  grip.setPointerCapture = jest.fn();
  grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' }));
  expect(Number(grip.getAttribute('aria-valuenow'))).toBeGreaterThan(55);
  const before = grip.getAttribute('aria-valuenow');
  const pointer = (type: string, clientY: number) => grip.dispatchEvent(
    Object.assign(new MouseEvent(type, { clientY, button: 0 }), { pointerId: 1 }));
  pointer('pointerdown', 240);
  pointer('pointermove', 0);
  expect(grip.getAttribute('aria-valuenow')).toBe('80');
  pointer('pointercancel', 0);
  expect(grip.getAttribute('aria-valuenow')).toBe(before);
  grip.dispatchEvent(new MouseEvent('dblclick'));
  expect(grip.getAttribute('aria-valuenow')).toBe('55');
});

it('waits for asynchronous Markdown layout before restoring a remembered offset', async () => {
  const { panel, root } = fixture();
  const body = root.querySelector<HTMLElement>('.claudian-subagent-transcript-messages')!;
  let top = 0;
  Object.defineProperty(body, 'scrollTop', {
    get: () => top,
    set: (value: number) => { top = body.childElementCount ? value : 0; },
  });
  panel.restorePosition(180);
  body.createDiv({ text: 'Late Markdown' });
  await Promise.resolve();
  expect(top).toBe(180);
  panel.destroy();
});
