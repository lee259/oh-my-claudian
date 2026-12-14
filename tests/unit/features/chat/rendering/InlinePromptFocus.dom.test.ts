/** @jest-environment jsdom */

import { InlineAskUserQuestion } from '@/features/chat/rendering/InlineAskUserQuestion';
import { InlinePlanApproval } from '@/features/chat/rendering/InlinePlanApproval';

HTMLElement.prototype.empty = function () { this.replaceChildren(); };
HTMLElement.prototype.setText = function (value) { this.replaceChildren(value); };

it.each(['question', 'plan'])('schedules %s focus in the owning window and cancels it on dismissal', kind => {
  const frame = document.body.appendChild(document.createElement('iframe'));
  const owner = frame.contentWindow!;
  const request = jest.spyOn(owner, 'requestAnimationFrame').mockReturnValue(42);
  const cancel = jest.spyOn(owner, 'cancelAnimationFrame');
  const container = document.body.createDiv();
  owner.document.body.append(container);
  const resolve = jest.fn();
  const create = () => kind === 'plan'
    ? new InlinePlanApproval(container, resolve)
    : new InlineAskUserQuestion(container, { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }, resolve);
  try {
    const prompt = create();
    prompt.render();
    const root = container.firstElementChild as HTMLElement;
    root.scrollIntoView = jest.fn();
    expect(request).toHaveBeenCalledTimes(1);
    request.mock.calls[0][0](0);
    expect(owner.document.activeElement).toBe(root);
    expect(resolve).not.toHaveBeenCalled();
    prompt.destroy();
    const pending = create();
    pending.render();
    const stale = container.firstElementChild as HTMLElement;
    stale.scrollIntoView = jest.fn();
    pending.destroy();
    expect(cancel).toHaveBeenCalledWith(42);
    request.mock.calls[1][0](0);
    expect(stale.scrollIntoView).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    cancel.mockRestore();
    frame.remove();
  }
});

it('does not steal focus from the feedback field while waiting for layout', () => {
  const frame = jest.spyOn(window, 'requestAnimationFrame').mockReturnValue(24);
  const container = document.body.createDiv();
  const approval = new InlinePlanApproval(container, jest.fn());
  try {
    approval.render();
    const input = container.querySelector('input')!;
    input.focus();
    frame.mock.calls[0][0](0);
    expect(document.activeElement).toBe(input);
  } finally { approval.destroy(); container.remove(); frame.mockRestore(); }
});
