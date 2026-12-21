/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { InlineAskUserQuestion } from '@/features/chat/rendering/InlineAskUserQuestion';

function mount(confirmed: boolean) {
  const el = document.body.createDiv();
  const hold = jest.fn(async () => confirmed);
  const off = jest.fn();
  const answer = jest.fn();
  const signal = new AbortController();
  let emit!: (ms: number | null) => void;
  const widget = new InlineAskUserQuestion(el, { questions: [{ question: 'Allow?', options: [{ label: 'Allow' }] }] },
    answer, signal.signal, {
      immediateSelect: true, showCustomInput: false,
      timeout: { hold, watch(update) { emit = update; update(11000); return off; } },
    });
  widget.render();
  el.querySelector<HTMLElement>(".claudian-ask-question-inline")!.scrollIntoView = jest.fn();
  return { el, hold, off, answer, signal, emit, widget };
}

describe('native timed requests', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); document.body.replaceChildren(); });

  it('holds only on request and never treats a hold as approval', async () => {
    const { el, hold, answer, widget, off } = mount(true);
    el.dispatchEvent(new MouseEvent('pointermove'));
    expect(hold).not.toHaveBeenCalled();
    const button = el.querySelector<HTMLButtonElement>('.claudian-timeout-hold')!;
    button.click();
    button.click();
    await jest.advanceTimersByTimeAsync(15000);
    expect(hold).toHaveBeenCalledTimes(1);
    expect(el.querySelector('[role="timer"]')?.textContent).toContain('Paused');
    expect(answer).not.toHaveBeenCalled();
    widget.destroy();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('keeps the deadline after a failed hold and fences late answers until native cancellation', async () => {
    const { el, answer, signal, off } = mount(false);
    el.querySelector<HTMLButtonElement>('.claudian-timeout-hold')!.click();
    await jest.advanceTimersByTimeAsync(2000);
    expect(el.querySelector('[role="timer"]')?.textContent).toContain('9');
    expect(el.querySelector('.claudian-timeout')?.classList.contains('is-urgent')).toBe(true);
    expect(el.querySelector('[role="status"]')?.textContent).toBeTruthy();
    await jest.advanceTimersByTimeAsync(9000);
    el.querySelector<HTMLElement>('.claudian-ask-item')!.click();
    el.querySelector<HTMLElement>('.claudian-ask-question-inline')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    expect(answer).not.toHaveBeenCalled();
    signal.abort();
    expect(answer).toHaveBeenCalledWith(null);
    expect(off).toHaveBeenCalledTimes(1);
  });
});

it('disposes the subscription on native cancel and ignores late timer updates', () => {
  const { signal, off, el, emit, answer } = mount(false);
  signal.abort();
  emit(null);
  expect(el.querySelector('[role="timer"]')).toBeNull();
  expect(off).toHaveBeenCalledTimes(1);
  expect(answer).toHaveBeenCalledTimes(1);
});
