/** @jest-environment jsdom */

jest.mock('obsidian', () => ({
  Setting: class MockSetting {
    setName(): this { return this; }
    setDesc(): this { return this; }
    setHeading(): this { return this; }
  },
}));

import {
  destroyProviderReadinessPanels,
  renderProviderReadinessPanel,
} from '@/shared/settings/ProviderReadinessPanel';

Object.defineProperty(HTMLElement.prototype, 'setText', {
  configurable: true,
  value(this: HTMLElement, text: string): void {
    this.textContent = text;
  },
});

describe('renderProviderReadinessPanel', () => {
  it('renders the readiness content inside a collapsible CLI installation card', async () => {
    const container = document.createElement('div');

    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({ status: 'ready', checks: [] }),
    });

    const card = container.querySelector<HTMLElement>('.claudian-cli-installation');
    const header = card?.querySelector<HTMLButtonElement>('.claudian-cli-installation-header');
    const body = card?.querySelector<HTMLElement>('.claudian-cli-installation-body');
    const management = card?.querySelector<HTMLElement>('.claudian-cli-installation-management');
    const retainedControl = document.createElement('span');
    retainedControl.textContent = 'Retained provider settings';
    management?.append(retainedControl);

    expect(controller.root).toBe(card);
    expect(controller.management).toBe(management);
    expect(management).not.toBeNull();
    expect(header?.textContent).toContain('Test');
    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(body?.hidden).toBe(false);
    expect(header?.id).toBe(body?.id ? `${body.id}-header` : undefined);
    expect(body?.getAttribute('role')).toBe('region');
    expect(body?.getAttribute('aria-labelledby')).toBe(header?.id);

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(card?.dataset.state).toBe('ready');
    expect(header?.querySelector('[role="status"]')?.getAttribute('aria-live')).toBe('polite');

    header?.click();

    expect(header?.getAttribute('aria-expanded')).toBe('false');
    expect(body?.hidden).toBe(true);
    expect(management?.contains(retainedControl)).toBe(true);

    header?.click();

    expect(header?.getAttribute('aria-expanded')).toBe('true');
    expect(body?.hidden).toBe(false);
    expect(management?.contains(retainedControl)).toBe(true);
  });

  it('shows an actionable hint for each blocked or attention check', async () => {
    const container = document.createElement('div');

    renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({
        status: 'blocked',
        checks: [
          { id: 'enabled', status: 'ready' },
          { id: 'cli', status: 'blocked', remediation: 'configureCli' },
          { id: 'models', status: 'attention', remediation: 'refreshModels' },
          { id: 'selection', status: 'blocked', remediation: 'selectModel' },
        ],
      }),
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const hints = [...container.querySelectorAll('.claudian-provider-readiness-check-hint')]
      .map((element) => element.textContent);
    expect(hints).toEqual([
      "Set a valid CLI path or make the CLI available on Obsidian's PATH.",
      'Check the provider login or session, then check again to load models.',
      'Select at least one chat model below.',
    ]);
  });

  it('shows checking feedback in the summary while a refresh is in flight', async () => {
    jest.useFakeTimers();
    const container = document.createElement('div');
    let finishRefresh!: () => void;
    const onRefresh = jest.fn(() => new Promise<void>(resolve => { finishRefresh = resolve; }));

    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({ status: 'ready', checks: [] }),
      onRefresh,
    });
    await jest.advanceTimersByTimeAsync(0);

    const summary = container.querySelector<HTMLElement>('.claudian-provider-readiness-summary');
    expect(summary?.textContent).toBe('Ready');

    const refresh = controller.refresh(true);
    await jest.advanceTimersByTimeAsync(0);

    expect(summary?.textContent).toBe('Checking provider readiness…');

    finishRefresh();
    await jest.advanceTimersByTimeAsync(120);
    await refresh;

    expect(summary?.textContent).toBe('Ready');
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('preserves provider-owned body content when the card status rerenders', async () => {
    const container = document.createElement('div');
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({ status: 'ready', checks: [] }),
    });
    const management = controller.management;

    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await controller.refresh();

    expect(controller.root.contains(management)).toBe(true);
  });

  it('renders provider installation details and a native enablement slot', () => {
    const container = document.createElement('div');
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Codex',
      getSnapshot: async () => ({ status: 'ready', checks: [] }),
    });

    controller.setInstallationSummary({
      version: '0.157.1',
      sourceText: 'Custom path',
      path: '/opt/codex/bin/codex',
    });

    expect(controller.enablement.parentElement)
      .toBe(container.querySelector('.claudian-cli-installation-heading'));
    expect(container.querySelector('.claudian-cli-installation-title')?.textContent)
      .toContain('0.157.1');
    expect(container.querySelector('.claudian-cli-installation-source')?.textContent)
      .toBe('Custom path');
    expect(container.querySelector('.claudian-cli-installation-path code')?.textContent)
      .toBe('/opt/codex/bin/codex');
  });

  it('destroys the card and its rendering root through the controller', () => {
    const container = document.createElement('div');
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({ status: 'ready', checks: [] }),
    });

    controller.destroy();

    expect(container.childElementCount).toBe(0);
  });

  it('unmounts readiness roots before the settings host clears its cards', () => {
    const container = document.createElement('div');
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({
        status: 'attention',
        checks: [{ id: 'models', status: 'attention', remediation: 'refreshModels' }],
      }),
    });
    const mount = container.querySelector('.claudian-provider-readiness-view-mount');
    expect(mount).not.toBeNull();

    destroyProviderReadinessPanels(container);

    expect(container.childElementCount).toBe(0);
    expect(controller.root.isConnected).toBe(false);
  });

  it('does not update the CLI card after an in-flight snapshot resolves post-destroy', async () => {
    const container = document.createElement('div');
    let resolveSnapshot!: (snapshot: { status: 'ready'; checks: [] }) => void;
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: () => new Promise(resolve => { resolveSnapshot = resolve; }),
    });

    controller.destroy();
    resolveSnapshot({ status: 'ready', checks: [] });
    await Promise.resolve();
    await Promise.resolve();

    expect(container.childElementCount).toBe(0);
  });

  it('recovers from refresh errors by showing blocked status instead of staying in checking', async () => {
    const container = document.createElement('div');
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: async () => ({ status: 'ready', checks: [] }),
      onRefresh: async () => { throw new Error('network failed'); },
    });
    await new Promise<void>(resolve => setTimeout(resolve, 0));

    await controller.refresh(true);

    expect(container.querySelector<HTMLElement>('.claudian-cli-installation')?.dataset.state).toBe('blocked');
  });

  it('ignores stale snapshot results when a newer refresh finishes first', async () => {
    const container = document.createElement('div');
    let resolveFirst!: (snapshot: { status: 'blocked'; checks: [] }) => void;
    let call = 0;
    const controller = renderProviderReadinessPanel({
      container,
      providerName: 'Test',
      getSnapshot: () => {
        call += 1;
        if (call === 1) return new Promise(resolve => { resolveFirst = resolve; });
        return Promise.resolve({ status: 'ready', checks: [] });
      },
    });

    await controller.refresh();
    expect(container.querySelector<HTMLElement>('.claudian-cli-installation')?.dataset.state).toBe('ready');

    resolveFirst({ status: 'blocked', checks: [] });
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(container.querySelector<HTMLElement>('.claudian-cli-installation')?.dataset.state).toBe('ready');
  });
});

afterEach(() => { jest.useRealTimers(); });
