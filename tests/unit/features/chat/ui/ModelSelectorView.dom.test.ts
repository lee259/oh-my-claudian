/** @jest-environment jsdom */

import { axe } from 'jest-axe';
import { h, render } from 'preact';
import { act } from 'preact/test-utils';

import { ModelSelectorView, type ModelSelectorViewProps } from '@/features/chat/ui/ModelSelectorView';
import { setLocale } from '@/i18n/i18n';

describe('ModelSelectorView browsing', () => {
  let container: HTMLDivElement;
  let props: ModelSelectorViewProps;

  const options = () => Array.from(container.querySelectorAll<HTMLButtonElement>('.claudian-model-option'));
  const click = async (selector: string) => {
    const button = container.querySelector<HTMLButtonElement>(selector);
    expect(button).not.toBeNull();
    await act(() => button!.click());
  };
  const search = async (query: string) => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input).not.toBeNull();
    await act(() => {
      input.value = query;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  beforeEach(async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    props = {
      id: 'model-picker',
      models: [
        { value: 'shared-id', label: 'Sonnet', providerId: 'claude', group: 'Claude' },
        { value: 'opus', label: 'Opus', providerId: 'claude', group: 'Claude' },
        { value: 'shared-id', label: 'GPT Sol', providerId: 'codex', group: 'Codex' },
      ],
      currentProviderId: 'claude',
      currentModel: 'shared-id',
      displayModelLabel: 'Sonnet',
      modelTitle: '',
      favoriteModels: [{ providerId: 'codex', model: 'shared-id' }],
      reasoningOptions: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
      reasoningValue: 'high',
      reasoningDefaultValue: 'low',
      reasoningLabel: 'Effort',
      serviceTier: null,
      onModelChange: jest.fn(),
      onFavoriteToggle: jest.fn(),
      onReasoningChange: jest.fn(),
      onServiceTierChange: jest.fn(),
    };
    await act(() => render(h(ModelSelectorView, props), container));
    await click('.claudian-model-btn');
  });

  afterEach(() => {
    setLocale('en');
    render(null, container);
    container.remove();
  });

  it('separates a model namespace without changing the full accessible name', async () => {
    const displayModelLabel = 'team/router/model-v2';
    await act(() => render(h(ModelSelectorView, { ...props, displayModelLabel }), container));
    const button = container.querySelector('.claudian-model-btn')!;
    expect(button.querySelector('.claudian-model-namespace')?.textContent).toBe('team/router/');
    expect(button.querySelector('.claudian-model-label')?.textContent).toBe(displayModelLabel);
    expect(button.getAttribute('aria-label')).toContain(displayModelLabel);
  });

  it('isolates optional context sizes and machine label variants for compact presentation', async () => {
    const displayModelLabel = 'router/engine-flash[1m]';
    await act(() => render(h(ModelSelectorView, { ...props, displayModelLabel }), container));
    const button = container.querySelector('.claudian-model-btn')!;
    expect(button.querySelector('.claudian-model-capacity')?.textContent).toBe('[1m]');
    expect(button.querySelector('.claudian-model-variant')?.textContent).toBe('-flash');
    expect(button.getAttribute('aria-label')).toContain(displayModelLabel);
    expect(button.textContent).toBe(displayModelLabel);
  });

  it('opens search directly and returns focus to the effort trigger on Escape', async () => {
    expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
    await click('.claudian-model-settings-trigger');
    const intercept = (event: KeyboardEvent) => event.stopPropagation();
    window.addEventListener('keydown', intercept, true);
    try {
      await act(() => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
    } finally {
      window.removeEventListener('keydown', intercept, true);
    }
    expect(document.activeElement).toBe(container.querySelector('.claudian-model-settings-trigger'));
    await click('.claudian-model-settings-trigger');
    await click('.claudian-model-label');
    expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
  });

  it('switches directly to controls and browses from a single centered target', async () => {
    await click('.claudian-model-settings-trigger');
    const browsing = () => !container.querySelector<HTMLElement>('.claudian-model-options')!.hidden;
    expect(browsing()).toBe(false);
    expect(container.querySelector('input[type="range"]')).not.toBeNull();
    await click('button.claudian-model-settings-name');
    expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
    expect(options()).toHaveLength(3);
    await click('.claudian-model-option');
    expect(browsing()).toBe(true);
    await act(() => render(h(ModelSelectorView, {
      ...props, currentProviderId: 'codex', displayModelLabel: 'GPT Sol',
    }), container));
    expect(browsing()).toBe(false);
    expect(document.activeElement).toBe(container.querySelector('button.claudian-model-settings-name'));
  });

  it.each(['.claudian-model-current-effort', '.claudian-model-current-caption span'])('opens the list from %s without changing settings', async target => {
    setLocale('zh-CN');
    await act(() => render(h(ModelSelectorView, {
      ...props, displayModelLabel: 'GPT-6.3 Astra',
      reasoningOptions: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }],
      reasoningValue: 'medium',
    }), container));
    await click('.claudian-model-settings-name');
    const caption = container.querySelector('.claudian-model-settings-name')!;
    expect(caption.tagName).toBe('BUTTON');
    expect(container.querySelector('.claudian-model-settings-back')).toBeNull();
    expect(container.querySelectorAll('.claudian-model-settings-heading button')).toHaveLength(1);
    expect(document.activeElement).toBe(caption);
    expect(caption.getAttribute('aria-label')).toContain('GPT-6.3 Astra');
    expect(caption.querySelector('.claudian-model-current-effort')?.textContent).toBe('中');
    expect(caption.querySelector('.claudian-model-current-caption')?.textContent).toBe('GPT-6.3 Astra');
    expect(caption.getAttribute('aria-label')).toContain('中');
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(() => {
      slider.value = '0';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(caption.querySelector('.claudian-model-current-effort')?.textContent).toBe('低');
    await click(target);
    expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
    expect(container.querySelector('.claudian-model-dropdown')?.getAttribute('data-view')).toBe('list');
    expect(props.onModelChange).not.toHaveBeenCalled();
    expect(props.onReasoningChange).not.toHaveBeenCalled();
  });

  it('localizes model browsing controls and empty search results', async () => {
    setLocale('zh-CN');
    await act(() => render(h(ModelSelectorView, { ...props }), container));
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input.placeholder).toBe('搜索模型');
    expect(input.getAttribute('aria-label')).toBe('搜索模型');
    expect(container.textContent).toContain('更快');
    await search('missing-model');
    expect(container.querySelector('.claudian-model-empty')?.textContent).toBe('没有匹配的模型。');
    expect(props.onModelChange).not.toHaveBeenCalled();
  });

  it('keeps global filters outside the scrollable provider list and can select the last provider', async () => {
    const extra = Array.from({ length: 9 }, (_, index) => ({ value: `model-${index}`, label: `Model ${index}`, providerId: `provider-${index}`, group: `Provider ${index}` }));
    await act(() => render(h(ModelSelectorView, { ...props, models: [...props.models, ...extra] }), container));
    const list = container.querySelector('.claudian-model-provider-list');
    expect(list?.querySelectorAll('[data-provider-filter]')).toHaveLength(11);
    expect(list?.querySelector('[data-provider-filter="favorites"]')).toBeNull();
    expect(list?.querySelector('[data-provider-filter="all"]')).toBeNull();
    await click('[data-provider-filter="provider-8"]');
    expect(options().map(option => option.textContent)).toEqual(['Model 8']);
  });

  it('switches from the full catalog to one bound list without inheriting draft filters', async () => {
    await click('[data-provider-filter="codex"]');
    await search('GPT');
    await act(() => render(h(ModelSelectorView, { ...props, providerBound: true }), container));
    expect(container.querySelector('.claudian-model-provider-rail')).toBeNull();
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.querySelector('.claudian-model-favorite')).toBeNull();
    expect(options().map(option => option.textContent)).toEqual(['Opus', 'Sonnet']);
    expect(options()[1].getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(options()[1]);
    await click('.claudian-model-option');
    expect(props.onModelChange).toHaveBeenCalledWith(props.models[1]);
  });

  it('keeps settings reachable in a short bound list and restores browsing on return', async () => {
    await act(() => render(h(ModelSelectorView, { ...props, providerBound: true }), container));
    await click('.claudian-model-bound-settings');
    expect(container.querySelector('.claudian-model-dropdown')?.getAttribute('data-view')).toBe('controls');
    await click('.claudian-model-settings-name');
    expect(document.activeElement).toBe(options()[1]);
    await act(() => { options()[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(document.activeElement).toBe(container.querySelector('.claudian-model-btn'));
  });

  it('retains search for more than six models and clears it when the catalog shrinks', async () => {
    const models = Array.from({ length: 7 }, (_, index) => ({ value: String(index), label: 'Option ' + index }));
    const bound = { ...props, providerBound: true, models, currentModel: '0' };
    await act(() => render(h(ModelSelectorView, bound), container));
    await search('Option 6');
    expect(options()).toHaveLength(1);
    await act(() => render(h(ModelSelectorView, { ...bound, models: models.slice(0, 6) }), container));
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(options()).toHaveLength(6);
    await act(() => render(h(ModelSelectorView, { ...props, models: [props.models[0]] }), container));
    expect(container.querySelector('[data-provider-filter="all"]')).toBeTruthy();
    expect(options()).toHaveLength(1);
  });

  it('browses all enabled models and only browses when a provider is clicked', async () => {
    expect(container.querySelector('[data-provider-filter="all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(options().map(option => option.textContent)).toEqual(['GPT Sol', 'Opus', 'Sonnet']);
    await click('[data-provider-filter="codex"]');
    expect(options().map(option => option.textContent)).toEqual(['GPT Sol']);
    expect(props.onModelChange).not.toHaveBeenCalled();
    expect(container.querySelector('.claudian-model-menu-footer')?.textContent).toContain('Sonnet');
    await click('.claudian-model-option');
    expect(props.onModelChange).toHaveBeenCalledWith(props.models[2]);
  });

  it('keeps reasoning and fast mode outside the model results scroller', async () => {
    const moreModels = Array.from({ length: 24 }, (_, index) => ({
      value: `model-${index}`, label: `Model ${index}`, providerId: 'codex', group: 'Codex',
    }));
    await act(() => render(h(ModelSelectorView, {
      ...props,
      models: [...props.models, ...moreModels],
      serviceTier: {
        fastValue: 'fast',
        options: [{ label: 'Standard', value: 'default' }, { label: 'Fast', value: 'fast' }],
        selectedValue: 'default',
      },
    }), container));
    const footer = container.querySelector('.claudian-model-menu-footer');
    expect(container.querySelector('.claudian-model-options')?.contains(footer)).toBe(false);
    await click('[role="switch"]');
    expect(props.onServiceTierChange).toHaveBeenCalledWith('fast');
    expect(footer?.textContent).toContain('Sonnet');
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(slider).not.toBeNull();
    expect(slider.min).toBe('0');
    expect(slider.max).toBe('1');
    expect(slider.step).toBe('1');
    expect(slider.value).toBe('1');
    expect(slider.getAttribute('aria-valuetext')).toBe('High');
    await act(() => { slider.value = '0'; slider.dispatchEvent(new Event('input', { bubbles: true })); });
    expect(slider.getAttribute('aria-valuetext')).toBe('Low');
    expect(props.onReasoningChange).not.toHaveBeenCalled();
    await act(() => { slider.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(props.onReasoningChange).toHaveBeenCalledWith('low');
    await search('opus');
    expect(container.querySelector('.claudian-model-menu-footer')?.textContent).toContain('Sonnet');
    await search('sonnet');
    expect(container.querySelector('.claudian-model-menu-footer')).not.toBeNull();
  });

  it('keeps an advertised toggle outside the slider and restores the prior model-specific choice', async () => {
    const returnPoints = new Map<string, string>();
    const options = [...props.reasoningOptions, { value: 'continuous', label: 'Continuous', effortStyle: 'infinity' as const }];
    const draw = async (value: string, provider = 'claude') => {
      await act(() => render(h(ModelSelectorView, {
        ...props, reasoningOptions: options, reasoningValue: value, currentProviderId: provider,
        reasoningReturnPoints: returnPoints,
      }), container));
    };
    await draw('high');
    expect(container.querySelector<HTMLInputElement>('input[type="range"]')?.max).toBe('1');
    expect(container.querySelector('.claudian-model-slider + .claudian-model-effort-toggle')).not.toBeNull();
    await click('.claudian-model-effort-toggle');
    expect(props.onReasoningChange).toHaveBeenLastCalledWith('continuous');
    await act(() => render(null, container));
    await draw('continuous');
    expect(container.querySelector('.claudian-thinking-current')?.getAttribute('data-effort')).toBe('infinity');
    expect(container.querySelector('.claudian-model-dropdown')?.getAttribute('data-effort')).toBe('infinity');
    expect(container.querySelector('.claudian-model-effort-toggle')?.getAttribute('aria-pressed')).toBe('true');
    await click('.claudian-model-effort-toggle');
    expect(props.onReasoningChange).toHaveBeenLastCalledWith('high');
    await draw('continuous', 'codex');
    await click('.claudian-model-effort-toggle');
    expect(props.onReasoningChange).toHaveBeenLastCalledWith('low');
    await act(() => render(h(ModelSelectorView, props), container));
    expect(container.querySelector('.claudian-model-effort-toggle')).toBeNull();
  });

  it('retains the slider preview while the setting is being saved', async () => {
    let finish!: () => void;
    props.onReasoningChange = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(() => render(h(ModelSelectorView, props), container));
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(() => {
      slider.value = '0';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(slider.value).toBe('0');
    expect(slider.getAttribute('aria-valuetext')).toBe('Low');
    await act(async () => {
      props = { ...props, reasoningValue: 'low' };
      render(h(ModelSelectorView, props), container);
      finish();
    });
    expect(slider.value).toBe('0');
    expect(container.querySelector('input[type="range"]')).toBe(slider);
  });

  it('does not let an earlier save interrupt a new drag', async () => {
    let finish!: () => void;
    props.onReasoningChange = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    await act(() => render(h(ModelSelectorView, props), container));
    const slider = container.querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(() => {
      slider.value = '0';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(() => {
      slider.value = '1';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      props = { ...props, reasoningValue: 'low' };
      render(h(ModelSelectorView, props), container);
      finish();
    });
    expect(slider.value).toBe('1');
    expect(slider.getAttribute('aria-valuetext')).toBe('High');
  });

  it('keeps the picker open and waits for the committed selection before changing its controls', async () => {
    await click('[data-provider-filter="codex"]');
    await click('.claudian-model-option');
    expect(container.querySelector('.claudian-model-dropdown')?.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('.claudian-model-menu-footer')?.textContent).toContain('Sonnet');
    // The owner publishes the successful provider switch and its native options.
    props = { ...props, currentProviderId: 'codex', currentModel: 'shared-id', displayModelLabel: 'GPT Sol',
      reasoningOptions: [{ value: 'medium', label: 'Medium' }, { value: 'xhigh', label: 'Extra high' }],
      reasoningValue: 'xhigh', serviceTier: {
        fastValue: 'fast',
        options: [
          { label: 'Standard', value: 'default' },
          { label: 'Fast', value: 'fast' },
        ],
        selectedValue: 'fast',
      } };
    await act(() => render(h(ModelSelectorView, props), container));
    expect(container.querySelector('.claudian-model-dropdown')?.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('.claudian-model-menu-footer')?.textContent).toContain('GPT Sol');
    expect(container.querySelector<HTMLInputElement>('input[type="range"]')?.getAttribute('aria-valuetext')).toBe('Extra high');
    expect(container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe('true');
    await click('[role="switch"]');
    expect(props.onServiceTierChange).toHaveBeenCalledWith('default');
    expect((await axe(container)).violations).toEqual([]);
  });

  it('renders every advertised service tier and selects the requested tier', async () => {
    props = {
      ...props,
      currentProviderId: 'codex',
      currentModel: 'shared-id',
      serviceTier: {
        fastValue: 'fast',
        options: [
          { label: 'Standard', value: 'default' },
          { label: 'Fast', value: 'fast' },
          { label: 'Ultrafast', value: 'ultrafast' },
        ],
        selectedValue: 'fast',
      },
    };
    await act(() => render(h(ModelSelectorView, props), container));
    await click('[data-provider-filter="codex"]');

    const tiers = Array.from(container.querySelectorAll<HTMLButtonElement>('.claudian-model-service-tier-option'));
    expect(tiers.map(tier => tier.getAttribute('aria-label'))).toEqual(['Standard', 'Fast', 'Ultrafast']);
    expect(tiers.map(tier => tier.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    await act(() => tiers[2]!.click());
    expect(props.onServiceTierChange).toHaveBeenCalledWith('ultrafast');
    expect((await axe(container)).violations).toEqual([]);
  });

  it('hides unsupported controls and closes when clicked outside', async () => {
    props = { ...props, reasoningOptions: [], serviceTier: null };
    await act(() => render(h(ModelSelectorView, props), container));
    expect(container.querySelector('.claudian-model-settings-trigger')).toBeNull();
    expect(container.querySelector('.claudian-model-menu-footer')).toBeNull();
    expect(container.querySelector<HTMLElement>('.claudian-model-options')?.hidden).toBe(false);
    await act(() => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })); });
    expect(container.querySelector('.claudian-model-dropdown')?.hasAttribute('hidden')).toBe(true);
  });

  it('searches labels and IDs inside the selected filter and can clear the query', async () => {
    await search('OPUS');
    expect(options()).toHaveLength(1);
    await click('[data-provider-filter="all"]');
    await search('shared-id');
    expect(options()).toHaveLength(2);
    await click('.claudian-model-search-clear');
    expect(options()).toHaveLength(3);
  });

  it('qualifies selection and favorites by provider even when IDs collide', async () => {
    await click('[data-provider-filter="all"]');
    expect(container.querySelectorAll('.claudian-model-option[aria-pressed="true"]')).toHaveLength(1);
    await click('[data-provider-filter="favorites"]');
    expect(options().map(option => option.textContent)).toEqual(['GPT Sol']);
    await click('.claudian-model-favorite');
    expect(props.onFavoriteToggle).toHaveBeenCalledWith(props.models[2]);
    expect(props.onModelChange).not.toHaveBeenCalled();
  });

  it('does not expose unavailable favorites or create synthetic model entries', async () => {
    props.favoriteModels = [{ providerId: 'pi', model: 'missing' }];
    await act(() => render(h(ModelSelectorView, props), container));
    await click('[data-provider-filter="favorites"]');
    expect(options()).toHaveLength(0);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('No favorite models');
    expect(container.querySelector('[data-provider-filter="pi"]')).toBeNull();
  });

  it('shows a search empty state and keeps the search input focused on clear', async () => {
    await search('no-such-model');
    expect(options()).toHaveLength(0);
    expect(container.querySelector('[role="status"]')?.textContent).toContain('No matching models');
    await click('.claudian-model-search-clear');
    expect(document.activeElement).toBe(container.querySelector('input[type="search"]'));
  });

  it('moves focus from search into the list and restores it on Escape', async () => {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    input.focus();
    await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(options()[0]);
    await act(() => { options()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(options()[2]);
    await act(() => { options()[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(container.querySelector('.claudian-model-dropdown')?.hasAttribute('hidden')).toBe(true);
    expect(document.activeElement).toBe(container.querySelector('.claudian-model-btn'));
  });

  it('shows all models again and clears the query when reopened', async () => {
    await click('[data-provider-filter="codex"]');
    await search('nothing');
    await click('.claudian-model-btn');
    await click('.claudian-model-btn');
    expect(options().map(option => option.textContent)).toEqual(['GPT Sol', 'Opus', 'Sonnet']);
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('');
  });

  it('keeps model browsing and favorite actions accessible', async () => {
    expect((await axe(container)).violations).toEqual([]);
  });

  it('scrolls the selected model into view on open and hides redundant bound heading when search is shown', async () => {
    const boundModels = Array.from({ length: 8 }, (_, index) => ({
      value: `model-${index}`,
      label: `Model ${index}`,
      providerId: 'claude' as const,
      group: 'Claude',
    }));
    const scrollIntoView = jest.fn();
    props = {
      ...props,
      providerBound: true,
      models: boundModels,
      currentModel: 'model-0',
      currentProviderId: 'claude',
      displayModelLabel: 'Model 0',
    };
    await act(() => render(h(ModelSelectorView, props), container));
    const selectedRow = container.querySelector<HTMLElement>('.claudian-model-row.selected')!;
    selectedRow.scrollIntoView = scrollIntoView;

    // Close and reopen to verify scrollIntoView runs when opening the list.
    await click('.claudian-model-btn');
    await click('.claudian-model-btn');

    expect(container.querySelector('.claudian-model-search')).not.toBeNull();
    expect(container.querySelector('.claudian-model-bound-heading')).toBeNull();
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
  });
});
