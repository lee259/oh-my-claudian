/** @jest-environment jsdom */

import '@/providers';

import { getByRole } from '@testing-library/dom';
import { setIcon } from 'obsidian';

import type { ProviderId } from '@/core/types';
import {
  createWelcomeElement,
  refreshWelcomeContent,
  renderWelcomeContent,
  unmountWelcomeElement,
} from '@/features/chat/rendering/WelcomeRenderer';

const PROVIDER_SUMMARY = {
  displayName: 'Codex',
  capabilities: {
    providerId: 'codex' as const,
    supportsNativeHistory: false,
    supportsPlanMode: true,
    supportsRewind: false,
    supportsFork: true,
    supportsProviderCommands: false,
    supportsImageAttachments: true,
    supportsInstructionMode: false,
    supportsMcpTools: false,
    supportsTurnSteer: false,
    reasoningControl: 'none' as const,
  },
};

describe('Welcome', () => {
  it('keeps recent conversations visible when a historical provider is no longer registered', () => {
    const parentEl = document.createElement('div');
    const welcomeEl = createWelcomeElement(parentEl, undefined, undefined, {
      getConversations: () => ['claude', 'dsh', 'codex'].map(providerId => ({
        id: providerId,
        providerId: providerId as ProviderId,
        title: `${providerId} conversation`,
        createdAt: 1000,
        lastActivityAt: 1000,
        messageCount: 1,
        preview: '',
      })),
    });

    expect(welcomeEl.querySelectorAll('.claudian-home-conversation')).toHaveLength(3);
    expect(welcomeEl.querySelectorAll('.claudian-home-conversation-provider')).toHaveLength(2);
    expect(welcomeEl.querySelectorAll('.claudian-home-conversation-title')[1]?.textContent)
      .toBe('dsh conversation');
  });

  it('shows an accessible loading animation while a recent conversation runs', () => {
    const setIconMock = jest.mocked(setIcon);
    setIconMock.mockClear();
    const onStopConversation = jest.fn();
    const onOpenConversation = jest.fn();
    const welcome = createWelcomeElement(document.createElement('div'), undefined, undefined, {
      getConversations: () => [{ id: 'running', providerId: 'codex', title: 'Running task',
        createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' }],
      isConversationRunning: () => true,
      onStopConversation,
      onOpenConversation,
    });
    const status = welcome.querySelector('.claudian-home-conversation-loading');
    expect(status?.textContent).toBe('');
    expect(status?.getAttribute('aria-label')).toBe('Running');
    expect(setIconMock).toHaveBeenCalledWith(status, 'loader-2');
    expect(welcome.querySelector('.claudian-home-conversation-open')?.getAttribute('aria-label'))
      .toBe('Running task · Running');
    (welcome.querySelector('.claudian-home-conversation-stop') as HTMLButtonElement).click();
    expect(onStopConversation).toHaveBeenCalledWith('running');
    expect(onOpenConversation).not.toHaveBeenCalled();
  });

  it('offers project links on an empty welcome surface', () => {
    const welcomeEl = createWelcomeElement(document.createElement('div'), 'Hello');
    const links = [...welcomeEl.querySelectorAll<HTMLAnchorElement>('.claudian-project-links a')];

    expect(links.map(link => link.textContent)).toEqual(['Docs', 'Feedback', 'Star']);
    expect(links[0]?.getAttribute('href')).toBe('https://github.com/lee259/oh-my-claudian#readme');
    expect(links[1]?.getAttribute('href')).toBe('https://github.com/lee259/oh-my-claudian/issues');
    expect(links[2]?.getAttribute('href')).toBe('https://github.com/lee259/oh-my-claudian');
    expect(links[2]?.querySelector('.claudian-project-link-icon')).not.toBeNull();
  });

  it('offers project links on the home surface', () => {
    const welcomeEl = createWelcomeElement(document.createElement('div'), undefined, undefined, {
      getConversations: () => [],
    });

    expect(welcomeEl.querySelectorAll('.claudian-project-links a')).toHaveLength(3);
  });

  it('renders Oh My Claudian branding before the dynamic greeting', () => {
    const parentEl = document.createElement('div');

    const welcomeEl = createWelcomeElement(parentEl, 'Good morning');

    expect(welcomeEl.classList.contains('claudian-welcome')).toBe(true);
    expect(welcomeEl.children).toHaveLength(3);
    expect(welcomeEl.children[0].classList.contains('claudian-welcome-brand')).toBe(true);
    expect(welcomeEl.children[0].classList.contains('claudian-welcome-text')).toBe(true);
    expect(welcomeEl.children[0].textContent).toBe('Oh My Claudian');
    expect(welcomeEl.children[1].classList.contains('claudian-welcome-greeting')).toBe(true);
    expect(welcomeEl.children[1].classList.contains('claudian-welcome-text')).toBe(true);
    expect(welcomeEl.children[1].textContent).toBe('Good morning');
    expect(welcomeEl.children[2].classList.contains('claudian-project-links')).toBe(true);
  });

  it('replaces existing welcome content instead of duplicating branding', () => {
    const welcomeEl = document.createElement('div');

    renderWelcomeContent(welcomeEl, 'Hello');
    renderWelcomeContent(welcomeEl, 'Welcome back');

    expect(welcomeEl.children).toHaveLength(3);
    expect(welcomeEl.querySelectorAll('.claudian-welcome-brand')).toHaveLength(1);
    expect(welcomeEl.querySelector('.claudian-welcome-greeting')?.textContent)
      .toBe('Welcome back');
  });

  it('unmounts the welcome subtree and ignores refresh until it is mounted again', () => {
    const welcome = document.createElement('div');
    let title = 'First conversation';
    const options = { getConversations: () => [{ id: 'one', providerId: 'codex' as const,
      title, createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' }] };
    renderWelcomeContent(welcome, 'Hello', undefined, options);
    expect(welcome.querySelector('.claudian-home-conversation-title')?.textContent).toBe(title);
    unmountWelcomeElement(welcome);
    expect(welcome.childElementCount).toBe(0);
    title = 'Updated conversation';
    refreshWelcomeContent(welcome);
    expect(welcome.childElementCount).toBe(0);
    renderWelcomeContent(welcome, 'Welcome back', undefined, options);
    expect(welcome.querySelector('.claudian-home-conversation-title')?.textContent).toBe(title);
    unmountWelcomeElement(welcome);
  });

  it('can render the brand before a greeting is available', () => {
    const parentEl = document.createElement('div');

    const welcomeEl = createWelcomeElement(parentEl);

    expect(welcomeEl.children).toHaveLength(2);
    expect(welcomeEl.children[0].textContent).toBe('Oh My Claudian');
    expect(welcomeEl.children[1].classList.contains('claudian-project-links')).toBe(true);
  });

  it('shows a quiet provider label without cluttering the empty conversation with a capability matrix', () => {
    const parentEl = document.createElement('div');

    const welcomeEl = createWelcomeElement(parentEl, undefined, PROVIDER_SUMMARY);

    expect(welcomeEl.querySelector('.claudian-welcome-provider-name')?.textContent).toBe('Codex');
    expect(welcomeEl.querySelector('.claudian-welcome-capability-line--supported')).toBeNull();
    expect(welcomeEl.querySelector('.claudian-welcome-capability-line--unsupported')).toBeNull();
  });

  it('renders the recent-conversation home surface from a lazy provider', () => {
    const parentEl = document.createElement('div');
    const onOpenConversation = jest.fn();
    const now = Date.now();
    const conversations = [
      {
        id: 'older',
        providerId: 'codex' as const,
        title: 'Older conversation',
        createdAt: 1,
        lastActivityAt: 1,
        messageCount: 1,
        preview: '',
        isArchived: false,
      },
      {
        id: 'recent',
        providerId: 'codex' as const,
        title: 'Recent conversation',
        createdAt: 2,
        lastActivityAt: now,
        messageCount: 1,
        preview: '',
        isArchived: false,
        titleGenerationStatus: 'pending' as const,
      },
    ];
    const onArchiveConversation = jest.fn((conversationId: string) => {
      const conversation = conversations.find(item => item.id === conversationId);
      if (conversation) conversation.isArchived = true;
    });

    const welcomeEl = createWelcomeElement(parentEl, 'Good morning', undefined, {
      getConversations: () => conversations,
      onOpenConversation,
      onArchiveConversation,
    });

    expect(welcomeEl.hasClass('claudian-welcome--home')).toBe(true);
    expect(welcomeEl.querySelector('.claudian-home-header')).toBeNull();
    expect(welcomeEl.querySelector('.claudian-home-greeting')?.textContent).toBe('Good morning');
    const recent = welcomeEl.querySelector<HTMLElement>('.claudian-home-conversation');
    if (!recent) throw new Error('Missing recent conversation row');
    expect(recent?.querySelector('.claudian-home-conversation-title')?.textContent)
      .toBe('Recent conversation');
    const providerLogo = recent?.querySelector<HTMLElement>('.claudian-home-conversation-provider');
    expect(providerLogo?.getAttribute('aria-label')).toBe('Codex');
    expect(getByRole(recent, 'img', { name: 'Codex' })).toBe(providerLogo);
    expect(providerLogo?.getAttribute('data-tooltip-position')).toBe('top');
    expect(providerLogo?.hasAttribute('title')).toBe(false);
    expect(providerLogo?.querySelector('svg')?.getAttribute('data-provider')).toBe('codex');
    expect(recent?.querySelector('.claudian-home-conversation-time')?.textContent)
      .toBe(new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(0, 'second'));
    expect(recent?.querySelector('.claudian-home-conversation-loading'))
      .toBeTruthy();
    expect(recent?.querySelector('.claudian-home-conversation-loading')?.getAttribute('aria-label'))
      .toBe('Generating title...');

    providerLogo?.click();
    expect(onOpenConversation).toHaveBeenCalledWith('recent');

    const archiveButton = recent?.querySelector<HTMLElement>('.claudian-home-conversation-archive');
    expect(archiveButton?.getAttribute('aria-label')).toBe('Archive');
    archiveButton?.click();
    expect(onArchiveConversation).toHaveBeenCalledWith('recent');
    expect(onOpenConversation).toHaveBeenCalledTimes(1);
    refreshWelcomeContent(welcomeEl);
    expect(welcomeEl.querySelector('.claudian-home-conversation-title')?.textContent)
      .toBe('Older conversation');
  });

  it('removes the title spinner when lazy conversation status finishes', () => {
    const parentEl = document.createElement('div');
    const conversations = [{
      id: 'recent',
      providerId: 'codex' as const,
      title: 'Recent conversation',
      createdAt: 2,
      lastActivityAt: Date.now(),
      messageCount: 1,
      preview: '',
      isArchived: false,
      titleGenerationStatus: 'pending' as 'pending' | undefined,
    }];
    const welcomeEl = createWelcomeElement(parentEl, undefined, undefined, {
      getConversations: () => conversations,
    });

    expect(welcomeEl.querySelector('.claudian-home-conversation-loading')).not.toBeNull();

    conversations[0].titleGenerationStatus = undefined;
    refreshWelcomeContent(welcomeEl);

    expect(welcomeEl.querySelector('.claudian-home-conversation-loading')).toBeNull();
  });

  it('uses live session status rather than title generation status for home loading', () => {
    const parentEl = document.createElement('div');
    const conversations = [{
      id: 'recent',
      providerId: 'codex' as const,
      title: 'Recent conversation',
      createdAt: 2,
      lastActivityAt: Date.now(),
      messageCount: 1,
      preview: '',
      isArchived: false,
      titleGenerationStatus: 'pending' as const,
    }];
    let isRunning = false;
    const welcomeEl = createWelcomeElement(parentEl, undefined, undefined, {
      getConversations: () => conversations,
      isConversationRunning: () => isRunning,
    } as any);

    expect(welcomeEl.querySelector('.claudian-home-conversation-loading')).toBeNull();

    isRunning = true;
    refreshWelcomeContent(welcomeEl);
    expect(welcomeEl.querySelector('.claudian-home-conversation-loading')).not.toBeNull();
    expect(welcomeEl.querySelector('.claudian-home-conversation-time')).toBeNull();

    isRunning = false;
    refreshWelcomeContent(welcomeEl);
    expect(welcomeEl.querySelector('.claudian-home-conversation-loading')).toBeNull();
    expect(welcomeEl.querySelector('.claudian-home-conversation-time')).not.toBeNull();
  });

  it('formats recent activity with minute and hour granularity', () => {
    const parentEl = document.createElement('div');
    const now = Date.now();
    const welcomeEl = createWelcomeElement(parentEl, undefined, undefined, {
      getConversations: () => [
        {
          id: 'minutes-ago',
          providerId: 'codex',
          title: 'Minutes ago',
          createdAt: 1,
          lastActivityAt: now - (5 * 60_000),
          messageCount: 1,
          preview: '',
        },
        {
          id: 'hours-ago',
          providerId: 'codex',
          title: 'Hours ago',
          createdAt: 2,
          lastActivityAt: now - (2 * 3_600_000),
          messageCount: 1,
          preview: '',
        },
        {
          id: 'days-ago',
          providerId: 'codex',
          title: 'Days ago',
          createdAt: 3,
          lastActivityAt: now - (2 * 86_400_000),
          messageCount: 1,
          preview: '',
        },
      ],
    });

    const times = [...welcomeEl.querySelectorAll('.claudian-home-conversation-time')]
      .map(element => element.textContent);
    expect(times).toEqual([
      '5m',
      '2h',
      '2d',
    ]);
  });

  it('surfaces conversations linked to the active note above recent sessions without duplication', () => {
    const parentEl = document.createElement('div');
    const now = Date.now();
    const welcomeEl = createWelcomeElement(parentEl, undefined, undefined, {
      getActiveNotePath: () => 'notes/2026-review.md',
      getConversations: () => [
        {
          id: 'recent-other',
          providerId: 'codex',
          title: 'Other note session',
          currentNote: 'notes/other.md',
          createdAt: 1,
          lastActivityAt: now - 60_000,
          messageCount: 2,
          preview: '',
        },
        {
          id: 'linked-older',
          providerId: 'claude',
          title: 'Draft self review',
          currentNote: 'notes/2026-review.md',
          createdAt: 2,
          lastActivityAt: now - 120_000,
          messageCount: 4,
          preview: '',
        },
        {
          id: 'recent-third',
          providerId: 'codex',
          title: 'Weekly sync',
          createdAt: 3,
          lastActivityAt: now - 180_000,
          messageCount: 1,
          preview: '',
        },
      ],
    });

    const related = welcomeEl.querySelector('.claudian-home-related');
    expect(related?.getAttribute('data-note-path')).toBe('notes/2026-review.md');
    expect(related?.querySelector('.claudian-home-section-name')?.textContent).toBe('2026-review.md');

    const titles = [...welcomeEl.querySelectorAll('.claudian-home-conversation-title')]
      .map(el => el.textContent);
    expect(titles).toEqual([
      'Draft self review',
      'Other note session',
      'Weekly sync',
    ]);
  });
});

it('shows nonzero activity counts only and opens the matching history filter', () => {
  const onFilterHistory = jest.fn();
  const counts = { running: 0, waiting: 0, failed: 0, unread: 0 };
  const welcome = createWelcomeElement(document.createElement('div'), undefined, undefined, {
    getConversations: () => [], getActivityCounts: () => counts, onFilterHistory,
  });
  expect(welcome.querySelector('.claudian-session-summary')).toBeNull();
  counts.waiting = 2;
  refreshWelcomeContent(welcome);
  const actions = welcome.querySelectorAll<HTMLButtonElement>('.claudian-session-summary button');
  expect(actions).toHaveLength(1);
  expect(actions[0].textContent).toContain('2');
  expect(actions[0].querySelector('.claudian-obsidian-icon')).not.toBeNull();
  actions[0].click();
  expect(onFilterHistory).toHaveBeenCalledWith('waiting');
});

it('shows task counts only on the idle owner and clears them on completion', () => {
  let count = 2;
  let running = false;
  const welcome = createWelcomeElement(document.createElement('div'), undefined, undefined, {
    getConversations: () => ['owner', 'other'].map(id => ({
      id, title: id, providerId: 'claude', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '',
    })),
    getBackgroundTaskCount: id => id === 'owner' ? count : 0,
    isConversationRunning: id => id === 'owner' && running,
    onStopConversation: jest.fn(),
  });
  const markers = () => welcome.querySelectorAll('[data-attention="background"]');
  expect(markers()).toHaveLength(1);
  expect(markers()[0].closest('button')?.getAttribute('aria-label')).toContain('owner · Running tasks (2)');
  expect(welcome.querySelector('.claudian-home-conversation-stop')).toBeNull();
  running = true;
  refreshWelcomeContent(welcome);
  expect(markers()).toHaveLength(0);
  running = false;
  count = 0;
  refreshWelcomeContent(welcome);
  expect(markers()).toHaveLength(0);
});

it('labels blocked and failed home rows instead of showing them as still running or idle', () => {
  const welcome = createWelcomeElement(document.createElement('div'), undefined, undefined, {
    getConversations: () => ['waiting', 'failed'].map(id => ({
      id, title: id, providerId: 'claude', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '',
    })),
    getConversationActivity: item => item.id === 'waiting' ? 'waiting' : 'failed',
    isConversationRunning: id => id === 'waiting',
    getBackgroundTaskCount: () => 2,
  });
  expect(welcome.querySelector('.claudian-home-conversation-loading')).toBeNull();
  expect(welcome.querySelector('[data-attention="background"]')).toBeNull();
  expect(welcome.querySelector('[data-activity="waiting"]')?.textContent).toBe('Needs input');
  expect(welcome.querySelector('[data-activity="failed"]')?.textContent).toBe('Failed');
});

it('identifies a timed request in the home summary and opens the waiting queue', () => {
  const onFilterHistory = jest.fn();
  const welcome = createWelcomeElement(document.createElement('div'), undefined, undefined, {
    getConversations: () => [], getActivityCounts: () => ({ waiting: 1, running: 0, failed: 0, unread: 0 }),
    hasTimedRequest: () => true, onFilterHistory,
  });
  const button = welcome.querySelector<HTMLButtonElement>('[data-activity="waiting"]')!;
  expect(button.textContent).toContain('Timed request');
  button.click();
  expect(onFilterHistory).toHaveBeenCalledWith('waiting');
});
