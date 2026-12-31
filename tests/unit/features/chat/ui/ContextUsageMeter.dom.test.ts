/** @jest-environment jsdom */
import '@test/helpers/ObsidianSettingsDOM';

import { act } from 'preact/test-utils';

import type { UsageInfo } from '@/core/types';
import { ContextUsageMeter } from '@/features/chat/ui/InputToolbar';

jest.mock('obsidian', () => ({ ...jest.requireActual('obsidian'), Notice: jest.fn(), setIcon: jest.fn() }));

it('updates one meter in place and releases its Preact root on destroy', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const meter = new ContextUsageMeter(host);
  const usage = { inputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0,
    contextWindow: 200000, contextTokens: 50000, percentage: 25 };
  meter.update(usage);
  const element = host.querySelector('.claudian-context-meter');
  const fill = host.querySelector('.claudian-meter-fill');
  meter.update({ ...usage, contextTokens: 170000, percentage: 85 });
  expect(host.querySelector('.claudian-context-meter')).toBe(element);
  expect(host.querySelector('.claudian-meter-fill')).toBe(fill);
  expect(element?.classList.contains('warning')).toBe(true);
  meter.destroy();
  meter.update(usage);
  expect(host.childElementCount).toBe(0);
  host.remove();
});

function makeUsage(overrides: Partial<UsageInfo> = {}): UsageInfo {
  return {
    inputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    contextWindow: 200000,
    contextTokens: 0,
    percentage: 0,
    ...overrides,
  };
}

describe('ContextUsageMeter', () => {
  let parentEl: any;
  let meter: ContextUsageMeter;

  beforeEach(() => {
    jest.clearAllMocks();
    parentEl = document.createElement('div');
    document.body.append(parentEl);
    meter = new ContextUsageMeter(parentEl);
  });

  afterEach(() => { meter.destroy(); parentEl.remove(); });

  it('should create a container with context-meter class', () => {
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container).not.toBeNull();
  });

  it('should be hidden initially', () => {
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.classList.contains('claudian-hidden')).toBe(true);
  });

  it('should remain hidden when update called with null', () => {
    meter.update(null);
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.classList.contains('claudian-hidden')).toBe(true);
  });

  it('replaces stale compaction numbers until the next measurement', async () => {
    meter.update(makeUsage({ contextPendingAfterCompaction: true, inputTokens: 50000 }));
    const element = parentEl.querySelector('.claudian-context-meter');
    expect(element.hasAttribute('aria-valuenow')).toBe(false);
    expect(element.getAttribute('aria-valuetext')).toBe('Compacted, waiting for usage update');
    expect(element.querySelector('.claudian-meter-fill')).toBeNull();
    await act(() => element.click());
    const dialog = element.querySelector('[role="dialog"]');
    expect(dialog.textContent).toContain('Compacted, waiting for usage update');
    expect(dialog.textContent).not.toMatch(/0%|50k|200k/);
    meter.update(makeUsage({ contextTokens: 10000, percentage: 5 }));
    expect(dialog.textContent).toContain('5%');
    expect(element.getAttribute('aria-valuenow')).toBe('5');
  });

  it('should show a known context window even when contextTokens is 0', () => {
    meter.update(makeUsage({ contextTokens: 0, contextWindow: 200000, percentage: 0 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.classList.contains('claudian-hidden')).toBe(false);
  });

  it('should become visible when contextTokens > 0', () => {
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.classList.contains('claudian-hidden')).toBe(false);
  });

  it('updates the gauge and hides invalid usage while retaining the last presentation', () => {
    meter.update(makeUsage({ contextTokens: 80000, contextWindow: 200000, percentage: 40 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    const fill = parentEl.querySelector('.claudian-meter-fill');
    const circumference = Number(fill?.getAttribute('stroke-dasharray'));
    expect(Number(fill?.getAttribute('stroke-dashoffset'))).toBeCloseTo(circumference * 0.6);
    meter.update(makeUsage({ contextWindow: 0, percentage: 99 }));
    expect(container?.classList.contains('claudian-hidden')).toBe(true);
    expect(container?.getAttribute('aria-valuenow')).toBe('40');
    meter.update(null);
    expect(container?.classList.contains('claudian-hidden')).toBe(true);
    meter.setVisible(true);
    expect(container?.classList.contains('claudian-hidden')).toBe(false);
  });

  it('should render percentage text for responsive styling', () => {
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    const percent = parentEl.querySelector('.claudian-context-meter-percent');
    expect(percent?.textContent).toBe('25%');
  });

  it('should expose usage details to assistive technology', () => {
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.getAttribute('role')).toBe('progressbar');
    expect(container?.getAttribute('aria-label')).toBe('Context usage');
    expect(container?.getAttribute('aria-valuemin')).toBe('0');
    expect(container?.getAttribute('aria-valuemax')).toBe('100');
    expect(container?.getAttribute('aria-valuenow')).toBe('25');
    expect(container?.getAttribute('aria-valuetext')).toBe('50k / 200k');
  });

  it('should add warning class when usage > 80%', () => {
    meter.update(makeUsage({ contextTokens: 170000, contextWindow: 200000, percentage: 85 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.hasClass('warning')).toBe(true);
  });

  it('should remove warning class when usage drops below 80%', () => {
    meter.update(makeUsage({ contextTokens: 170000, contextWindow: 200000, percentage: 85 }));
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.hasClass('warning')).toBe(false);
  });

  it('should set tooltip with formatted token counts', () => {
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.getAttribute('data-tooltip')).toBe('50k / 200k');
  });

  it('should format small token counts without k suffix', () => {
    meter.update(makeUsage({ contextTokens: 500, contextWindow: 200000, percentage: 0 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.getAttribute('data-tooltip')).toBe('500 / 200k');
  });

  it('should add a localized context-limit reminder to the tooltip when usage > 80%', () => {
    meter.update(makeUsage({ contextTokens: 170000, contextWindow: 200000, percentage: 85 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.getAttribute('data-tooltip'))
      .toBe('170k / 200k (Approaching context limit — compact or start a new conversation.)');
  });

  it('should not add compact reminder to tooltip when usage ≤ 80%', () => {
    meter.update(makeUsage({ contextTokens: 160000, contextWindow: 200000, percentage: 80 }));
    const container = parentEl.querySelector('.claudian-context-meter');
    expect(container?.getAttribute('data-tooltip')).toBe('160k / 200k');
  });

  it('updates an open popover when only diff availability changes', async () => {
    const file = {
      path: 'notes/Draft.md', kind: 'edited' as const, readCount: 1, editCount: 1,
      added: 0, removed: 0, hasDiffStats: false,
    };
    const onOpenFile = jest.fn();
    meter.update(makeUsage({ contextTokens: 50000, percentage: 25 }));
    meter.setWorkingContext([file], { onOpenFile });
    parentEl.querySelector('.claudian-context-meter').click();
    await Promise.resolve();
    (parentEl.querySelector('.claudian-context-popover-files-trigger') as HTMLButtonElement).click();
    await Promise.resolve();
    const stats = () => parentEl.querySelector('.claudian-context-popover-file-stats');
    expect(stats()).toBeNull();

    meter.setWorkingContext([{ ...file, hasDiffStats: true }], { onOpenFile });
    expect(stats()?.textContent).toBe('+0-0');
    meter.setWorkingContext([file], { onOpenFile });
    expect(stats()).toBeNull();
  });

  it('opens a working context popover with summary first and navigates to clickable session notes', async () => {
    const onOpenFile = jest.fn();
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    meter.setWorkingContext(
      [
        { path: 'notes/Draft.md', kind: 'edited', readCount: 1, editCount: 2, added: 6, removed: 3, hasDiffStats: true },
        { path: 'archive/Draft.md', kind: 'read', readCount: 1, editCount: 0, added: 0, removed: 0, hasDiffStats: false },
        { path: 'notes/Q2-OKR.md', kind: 'read', readCount: 1, editCount: 0, added: 0, removed: 0, hasDiffStats: false },
      ],
      { onOpenFile },
    );

    const trigger = parentEl.querySelector('.claudian-context-meter') as HTMLElement;
    expect(parentEl.querySelector('.claudian-context-popover')).toBeNull();

    trigger.click();
    await Promise.resolve();

    const popover = parentEl.querySelector('.claudian-context-popover');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('50k / 200k');
    expect(parentEl.querySelector('.claudian-context-popover-file-list')).toBeNull();

    const filesTrigger = parentEl.querySelector('.claudian-context-popover-files-trigger') as HTMLButtonElement | null;
    expect(filesTrigger).not.toBeNull();
    filesTrigger!.click();
    await Promise.resolve();

    expect(popover?.textContent).toContain('Draft.md');
    expect(popover?.textContent).toContain('Q2-OKR.md');
    expect([...parentEl.querySelectorAll('.claudian-context-popover-file-parent')]
      .map(label => label.textContent)).toEqual(['notes', 'archive']);

    const fileBtn = parentEl.querySelector('button[aria-label="notes/Draft.md"]') as HTMLButtonElement | null;
    expect(fileBtn).not.toBeNull();
    fileBtn!.click();
    await Promise.resolve();

    expect(onOpenFile).toHaveBeenCalledWith('notes/Draft.md');
    expect(parentEl.querySelector('.claudian-context-popover')).toBeNull();
  });

  it('shows remaining tokens, input/cache breakdown, and triggers one-click compact', async () => {
    const onCompact = jest.fn();
    meter.update(makeUsage({
      inputTokens: 20000,
      cacheReadInputTokens: 120000,
      cacheCreationInputTokens: 10000,
      contextTokens: 170000,
      contextWindow: 200000,
      percentage: 85,
    }));
    meter.setCompactAction(onCompact, false);

    (parentEl.querySelector('.claudian-context-meter') as HTMLElement).click();
    await Promise.resolve();

    const popover = parentEl.querySelector('.claudian-context-popover');
    expect(popover?.textContent).toContain('30k left');
    expect(popover?.textContent).toContain('Input');
    expect(popover?.textContent).toContain('20k');
    expect(popover?.textContent).toContain('Cache read');
    expect(popover?.textContent).toContain('120k (80%)');
    expect(popover?.textContent).toContain('Cache write');
    expect(popover?.textContent).toContain('10k');

    const compactBtn = parentEl.querySelector('.claudian-context-popover-compact') as HTMLButtonElement | null;
    expect(compactBtn).not.toBeNull();
    expect(compactBtn?.classList.contains('is-warning')).toBe(true);
    expect(compactBtn?.disabled).toBe(false);

    compactBtn!.click();
    await Promise.resolve();

    expect(onCompact).toHaveBeenCalledTimes(1);
    expect(parentEl.querySelector('.claudian-context-popover')).toBeNull();
  });

  it('disables the compact button while streaming', async () => {
    const onCompact = jest.fn();
    meter.update(makeUsage({ contextTokens: 50000, contextWindow: 200000, percentage: 25 }));
    meter.setCompactAction(onCompact, true);

    (parentEl.querySelector('.claudian-context-meter') as HTMLElement).click();
    await Promise.resolve();

    const compactBtn = parentEl.querySelector('.claudian-context-popover-compact') as HTMLButtonElement | null;
    expect(compactBtn?.disabled).toBe(true);
  });
});

it('reads account limits on demand, isolates errors and refreshes without changing context', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const read = jest.fn(async () => ({ windows: [{ minutes: 300, used: 100 }, { minutes: 10080, used: null }], credits: 0 }));
  const retry = jest.fn(async () => ({ windows: [], noPlan: true })).mockRejectedValueOnce(Error('secret'));
  const meter = new ContextUsageMeter(host, undefined, () => [{ label: 'First', read }, { label: 'Second', read: retry }]);
  meter.update(makeUsage({ percentage: 25 }));
  const root = host.querySelector<HTMLElement>('.claudian-context-meter')!;
  act(() => { root.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(read).not.toHaveBeenCalled();
  const button = host.querySelector<HTMLButtonElement>('.claudian-quota-toggle')!;
  await act(async () => { button.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(read).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('100%');
  expect(host.textContent).toContain('25%');
  expect(host.textContent).toContain('Unavailable');
  expect(host.textContent).not.toContain('secret');
  await act(async () => { host.querySelectorAll<HTMLButtonElement>('.claudian-quota-refresh')[1].click(); });
  await act(async () => { await Promise.resolve(); });
  expect(retry).toHaveBeenLastCalledWith(true);
  expect(host.textContent).toContain('No plan limits');
  expect(read).toHaveBeenCalledTimes(1);
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(document.activeElement).toBe(root);
  meter.destroy();
  host.remove();
});
