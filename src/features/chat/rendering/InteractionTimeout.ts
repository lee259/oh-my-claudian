import type { ProviderInteractionTimeout } from '@/core/execution/ProviderInteractionPort';
import { t } from '@/i18n/i18n';

/** The provider owns expiry. A local zero only fences input until native cancellation or a fresh report. */
export function mountInteractionTimeout(root: HTMLElement, source: ProviderInteractionTimeout) {
  const win = root.ownerDocument.defaultView!;
  const row = root.createDiv({ cls: 'claudian-timeout' });
  const timer = row.createSpan({ attr: { role: 'timer' } });
  const button = row.createEl('button', { cls: 'claudian-timeout-hold', text: t('chat.timer.hold'), attr: { type: 'button' } });
  const feedback = row.createSpan({ attr: { role: 'status' } });
  let end: number | undefined;
  let tick: number | undefined;
  let held = false;
  let pending = false;
  let disposed = false;
  const expired = () => !held && end !== undefined && Date.now() >= end;
  function render() {
    win.clearTimeout(tick);
    if (disposed) return;
    const ms = Math.max(0, (end ?? 0) - Date.now());
    const blocked = expired();
    const seconds = Math.ceil(ms / 1000);
    timer.setText(held ? t('chat.timer.held') : ms ? t('chat.timer.remaining', { seconds }) : t('chat.timer.checking'));
    row.toggleClass('is-urgent', !held && ms > 0 && ms < 10000);
    button.disabled = pending || blocked || end === undefined;
    button.hidden = held || blocked;
    button.setText(t(pending ? 'chat.timer.pending' : 'chat.timer.hold'));
    if (held || blocked) feedback.empty();
    root.toggleClass('is-timeout-expired', blocked);
    root.querySelectorAll<HTMLElement>('.claudian-ask-content, .claudian-ask-tab-bar')
      .forEach(el => { el.inert = blocked; });
    if (!held && ms > 0) tick = win.setTimeout(render, ms % 1000 || 1000);
  }
  button.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
  });
  async function hold() {
    if (pending || held || expired() || disposed) return;
    pending = true;
    feedback.empty();
    render();
    const confirmed = await source.hold().catch(() => false);
    if (disposed || held) return;
    pending = false;
    held = confirmed;
    if (!confirmed) feedback.setText(t('chat.timer.failed'));
    render();
  }
  button.addEventListener('click', () => void hold());
  render();
  const off = source.watch(remaining => {
    if (disposed || held) return;
    if (remaining === null) held = true;
    else end = Date.now() + remaining;
    render();
  });
  return { row, expired, dispose() { disposed = true; win.clearTimeout(tick); off(); } };
}
