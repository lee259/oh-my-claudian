/** @jest-environment jsdom */

import { h, render } from 'preact';

import { GeneralGettingStartedView } from '@/shared/settings/GeneralGettingStartedView';

describe('GeneralGettingStartedView', () => {
  it('renders ordered steps and an accessible chat action', () => {
    const onOpenChat = jest.fn();
    const container = document.createElement('div');

    render(h(GeneralGettingStartedView, {
      steps: ['Choose a provider.', 'Check readiness.', 'Open chat.'],
      actionLabel: 'Open chat',
      actionDescription: 'Start a conversation.',
      onOpenChat,
    }), container);

    expect(container.querySelector('ol')?.className).toBe('claudian-getting-started-steps');
    expect([...container.querySelectorAll('li')].map(item => item.textContent)).toEqual([
      'Choose a provider.',
      'Check readiness.',
      'Open chat.',
    ]);

    const button = container.querySelector('button');
    expect(button?.type).toBe('button');
    expect(button?.textContent).toBe('Open chat');
    expect(container.querySelector('.claudian-getting-started-action-description')?.textContent)
      .toBe('Start a conversation.');

    button?.click();
    expect(onOpenChat).toHaveBeenCalledTimes(1);
  });

  it('renders documentation, feedback, and star links', () => {
    const container = document.createElement('div');

    render(h(GeneralGettingStartedView, {
      steps: ['Choose a provider.'],
      actionLabel: 'Open chat',
      actionDescription: 'Start a conversation.',
      onOpenChat: jest.fn(),
    }), container);

    const links = [...container.querySelectorAll<HTMLAnchorElement>('.claudian-project-links a')];

    expect(links.map(link => ({
      label: link.textContent,
      href: link.getAttribute('href'),
      target: link.getAttribute('target'),
      rel: link.getAttribute('rel'),
    }))).toEqual([
      {
        label: 'Docs',
        href: 'https://github.com/lee259/oh-my-claudian#readme',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      {
        label: 'Feedback',
        href: 'https://github.com/lee259/oh-my-claudian/issues',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
      {
        label: 'Star',
        href: 'https://github.com/lee259/oh-my-claudian',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    ]);
    expect(links[2]?.querySelector('.claudian-project-link-icon')).not.toBeNull();
  });
});
