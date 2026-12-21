/** @jest-environment jsdom */

import '@/providers';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ConversationMeta, ProviderId } from '@/core/types';
import { ConversationController, type ConversationControllerDeps } from '@/features/chat/controllers/ConversationController';
import { ChatState } from '@/features/chat/state/ChatState';

HTMLElement.prototype.empty = function empty(): void {
  this.replaceChildren();
};

function createHarness(conversations: ConversationMeta[]) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const controller = new ConversationController({
    plugin: { getConversationList: () => conversations },
    state: new ChatState(),
    getMessagesEl: () => null,
  } as unknown as ConversationControllerDeps);
  const onSelectConversation = jest.fn();
  const render = (searchQuery?: string) => controller.renderHistoryDropdown(container, {
    searchQuery,
    onSelectConversation,
    preserveListState: true,
    sessionActionMode: 'mixed',
    getConversationStatus: () => ({ openState: 'closed', isRunning: true }),
  });
  return { container, onSelectConversation, render };
}

function conversation(providerId: ProviderId): ConversationMeta {
  return {
    id: providerId,
    providerId,
    title: `${providerId} conversation`,
    createdAt: 1000,
    lastActivityAt: 1000,
    messageCount: 1,
    preview: '',
    isArchived: providerId === 'omp',
  };
}

describe('ConversationController history provider icons', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    document.body.replaceChildren();
  });

  it.each<ProviderId>(['claude', 'codex', 'cursor', 'grok', 'omp', 'opencode', 'pi'])(
    'renders the %s model-selector logo with an accessible name and keeps it clickable',
    async providerId => {
      const { container, onSelectConversation, render } = createHarness([conversation(providerId)]);
      render();

      const icon = container.querySelector<HTMLElement>('.claudian-history-item-provider')!;
      expect(icon).not.toBeNull();
      expect(icon.getAttribute('role')).toBe('img');
      expect(icon.getAttribute('aria-label')).toBe(ProviderRegistry.getProviderDisplayName(providerId));
      expect(icon.getAttribute('title')).toBeNull();
      expect(icon.getAttribute('data-tooltip-position')).toBe('top');
      const svg = icon.querySelector('svg')!;
      expect(svg.getAttribute('viewBox')).toBe(
        ProviderRegistry.getChatUIConfig(providerId).getProviderIcon!()!.viewBox,
      );
      expect(svg.getAttribute('data-provider')).toBe(providerId);
      expect(svg.getAttribute('aria-hidden')).toBe('true');
      expect(icon.closest('.claudian-history-item-content')
        ?.querySelector('.claudian-history-item-title')?.textContent).toBe(`${providerId} conversation`);
      expect(container.querySelector('.claudian-history-item-icon')).not.toBeNull();
      expect(container.querySelector('.claudian-history-item')?.getAttribute('data-running')).toBe('true');

      icon.click();
      await Promise.resolve();
      expect(onSelectConversation).toHaveBeenCalledWith(providerId);
    },
  );

  it('refreshes the logo when provider metadata changes during a preserved render', () => {
    const metadata = conversation('claude');
    const { container, render } = createHarness([metadata]);
    render();
    const originalRenderKey = container.querySelector('.claudian-history-item')
      ?.getAttribute('data-history-render-key');

    metadata.providerId = 'codex';
    render();

    expect(container.querySelector('.claudian-history-item')?.getAttribute('data-history-render-key'))
      .not.toBe(originalRenderKey);
    expect(container.querySelector('.claudian-history-item-provider')?.getAttribute('aria-label'))
      .toBe('Codex');
  });

  it('keeps the title usable when a provider has no logo', () => {
    jest.spyOn(ProviderRegistry, 'getChatUIConfig').mockReturnValue({} as never);
    const { container, render } = createHarness([conversation('codex')]);
    render();

    expect(container.querySelector('.claudian-history-item-provider')).toBeNull();
    expect(container.querySelector('.claudian-history-item-title')?.textContent)
      .toBe('codex conversation');
  });

  it('keeps mixed history visible when a historical provider is no longer registered', () => {
    const { container, render } = createHarness([
      conversation('claude'),
      conversation('dsh' as ProviderId),
      conversation('codex'),
    ]);

    expect(render).not.toThrow();
    expect(container.querySelectorAll('.claudian-history-item')).toHaveLength(3);
    expect(container.querySelectorAll('.claudian-history-item-provider')).toHaveLength(2);
    expect(container.querySelector('[data-conversation-id="dsh"] .claudian-history-item-title')?.textContent)
      .toBe('dsh conversation');
    expect(container.querySelector('.claudian-history-render-staging')).toBeNull();
  });
});

it('marks forked conversations with an accessible origin badge', () => {
  const { container, render } = createHarness([{
    ...conversation('claude'),
    id: 'forked',
    origin: { kind: 'fork', sourceConversationId: 'source' },
  }]);

  render();

  const badge = container.querySelector('.claudian-history-item-origin');
  expect(badge?.getAttribute('aria-label')).toBe('Forked');
});

it('refreshes matched title ranges when the same session remains visible', () => {
  const { container, render } = createHarness([conversation('claude')]);
  render('claude');
  render('conversation');
  expect(container.querySelector('.claudian-history-search-match')?.textContent).toBe('conversation');
});

it('resolves the provider logo once per history render and keeps separate interactive rows', () => {
  const lookup = jest.spyOn(ProviderRegistry, 'getChatUIConfig');
  const { container, render } = createHarness([conversation('codex'), { ...conversation('codex'), id: 'second' }]);
  render();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(container.querySelectorAll('.claudian-history-item-provider svg')).toHaveLength(2);
  lookup.mockRestore();
});
