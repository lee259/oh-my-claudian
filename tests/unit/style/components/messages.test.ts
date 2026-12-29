/** @jest-environment jsdom */

import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('Message styles', () => {
  it('rotates work and phase chevrons with their disclosure state', () => {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const header = document.body.appendChild(document.createElement('button'));
    try {
      for (const kind of ['completed-work', 'activity-phase']) {
        header.className = `claudian-${kind}-header`;
        header.innerHTML = `<span class="claudian-${kind}-indicator"></span>`;
        header.setAttribute('aria-expanded', 'true');
        expect(getComputedStyle(header.firstElementChild!).transform).toBe('rotate(90deg)');
        header.setAttribute('aria-expanded', 'false');
        expect(getComputedStyle(header.firstElementChild!).transform).not.toBe('rotate(90deg)');
      }
    } finally { header.remove(); style.remove(); }
  });

  it('condenses plain command rows and keeps the error status', () => {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = readFileSync(path.resolve('src/style/components/activity-rows.css'), 'utf8');
    const host = document.body.appendChild(document.createElement('div'));
    host.className = 'claudian-messages';
    host.innerHTML = `<div class="claudian-activity-phase-details"><div class="claudian-tool-call claudian-tool-call-bash">
      <div class="claudian-tool-header claudian-tool-header--command"><span class="claudian-tool-icon"></span>
        <span class="claudian-tool-name" title="Bash">Bash</span>
        <span class="claudian-tool-summary">pwd</span>
        <span class="claudian-tool-status status-error">Error</span></div></div></div>`;
    const name = host.querySelector('.claudian-tool-name')!;
    try {
      expect(getComputedStyle(name).display).toBe('none');
      expect(getComputedStyle(host.querySelector('.claudian-tool-icon')!).display).toBe('none');
      expect(getComputedStyle(host.querySelector('.claudian-tool-status')!).display).not.toBe('none');
      name.parentElement!.classList.remove('claudian-tool-header--command');
      expect(getComputedStyle(name).display).not.toBe('none');
    } finally { host.remove(); style.remove(); }
  });

  it('keeps a consistent gap between thinking and tool rows in expanded activity', () => {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = ['messages.css', 'activity-rows.css']
      .map(file => readFileSync(path.resolve('src/style/components', file), 'utf8'))
      .join('\n');
    const messages = document.body.appendChild(document.createElement('div'));
    messages.className = 'claudian-messages';
    const details = messages.appendChild(document.createElement('div'));
    details.className = 'claudian-activity-phase-details';
    const rows = ['thinking-block', 'tool-call', 'tool-call', 'thinking-block'].map(type => {
      const row = details.appendChild(document.createElement('div'));
      row.className = `claudian-${type}`;
      return row;
    });

    try {
      const firstRow = getComputedStyle(rows[0]);
      expect(Number.parseFloat(firstRow.marginBlockStart || firstRow.marginBlock)).toBe(0);
      expect(rows.slice(1).map(row => getComputedStyle(row).marginBlockStart))
        .toEqual(['8px', '8px', '8px']);
    } finally {
      messages.remove();
      style.remove();
    }
  });

  it('keeps long activity phase summaries on one line with an ellipsis', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);
    const label = document.createElement('span');
    label.className = 'claudian-activity-phase-label';
    document.body.appendChild(label);

    try {
      const computed = window.getComputedStyle(label);
      expect(computed.whiteSpace).toBe('nowrap');
      expect(computed.overflow).toBe('hidden');
      expect(computed.textOverflow).toBe('ellipsis');
      expect(computed.minWidth).toBe('0');
    } finally {
      label.remove();
      style.remove();
    }
  });

  it('keeps the active phase heading above its tool rows without pulsing', () => {
    const style = document.createElement('style');
    style.textContent = ['messages.css', 'activity-rows.css']
      .map(file => readFileSync(path.resolve('src/style/components', file), 'utf8'))
      .join('\n');
    document.head.appendChild(style);
    const styleText = style.textContent;
    const messages = document.createElement('div');
    messages.className = 'claudian-messages';
    const phase = document.createElement('div');
    phase.className = 'claudian-activity-phase';
    phase.innerHTML = '<button class="claudian-activity-phase-header"><span class="claudian-activity-phase-label">In progress</span></button><div class="claudian-activity-phase-details"><div class="claudian-tool-call"><div class="claudian-tool-header">Read index.md</div></div></div>';
    messages.appendChild(phase);
    document.body.appendChild(messages);
    const label = phase.querySelector('.claudian-activity-phase-label')!;

    try {
      expect(styleText).toContain('font-size: calc(15 * var(--claudian-font-px));');
      expect(styleText).toContain('font-weight: var(--font-semibold);');
      expect(styleText).toContain('font-size: calc(14 * var(--claudian-font-px));');
      expect(window.getComputedStyle(label).animation).toBe('');
      phase.dataset.active = 'true';
      expect(window.getComputedStyle(label).color).toBe('var(--text-normal)');
      expect(window.getComputedStyle(label).animation).toBe('');
      phase.removeAttribute('data-active');
      expect(window.getComputedStyle(label).animation).toBe('');
    } finally {
      messages.remove();
      style.remove();
    }
  });

  it('uses the same action spacing and timestamp typography for both message roles', () => {
    const style = document.createElement('style');
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    document.head.appendChild(style);
    const messages = ['user', 'assistant'].map(role => {
      const message = document.createElement('div');
      message.className = `claudian-message claudian-message-${role}`;
      message.innerHTML = '<div class="claudian-message-action-row claudian-message-actions"><button>Copy</button><span class="claudian-message-timestamp">11:34</span></div>';
      document.body.appendChild(message);
      return message;
    });

    try {
      const [user, assistant] = messages.map(message => ({
        row: window.getComputedStyle(message.firstElementChild!),
        timestamp: window.getComputedStyle(message.querySelector('.claudian-message-timestamp')!),
        button: window.getComputedStyle(message.querySelector('button')!),
      }));
      expect(user.row.gap).toBe(assistant.row.gap);
      for (const property of ['color', 'font-size', 'line-height', 'font-variant-numeric', 'margin-inline-start']) {
        expect(user.timestamp.getPropertyValue(property)).toBe(assistant.timestamp.getPropertyValue(property));
      }
      expect(user.button.color).toBe('var(--text-muted)');
      expect(assistant.button.color).toBe(user.button.color);
    } finally {
      messages.forEach(message => message.remove());
      style.remove();
    }
  });

  it('lets expanded streaming work grow in the chat scroll container', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const historyRule = css.match(/\.claudian-streaming-work-history\s*{[^}]*}/)?.[0];

    expect(historyRule).toBeDefined();
    expect(historyRule).not.toMatch(/(?:max-height|overflow(?:-y)?|overscroll-behavior(?:-y)?):/);
  });

  it('keeps ordered-list markers readable in user messages', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(
      /\.claudian-message-user ol\s*{[^}]*list-style-position:\s*inside;/,
    );
    expect(css).toMatch(
      /\.claudian-message-user ol > li::marker\s*{\s*color:\s*inherit;\s*}/,
    );
  });

  it('keeps folded narration selectable outside message content', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(
      /\.claudian-completed-work-history,\s*\.claudian-streaming-work-history\s*{[^}]*user-select:\s*text;[^}]*-webkit-user-select:\s*text;/,
    );
  });

  it('applies the Oh My Claudian brand surface to user message content only', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(
      /\.oh-my-claudian-root \.claudian-message-user > \.claudian-message-content\s*\{[\s\S]*?background:\s*rgba\(var\(--oh-my-claudian-brand-rgb\), 0\.16\);/,
    );
  });

  it('keeps user message actions outside layout containment', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    const messageRule = css.match(/\.claudian-message\s*{[^}]*}/)?.[0];
    expect(messageRule).not.toContain('content-visibility: auto;');

    const userRule = css.match(/\.claudian-message-user\s*{[^}]*}/)?.[0];
    expect(userRule).not.toContain('content-visibility: auto;');
    expect(userRule).not.toContain('contain-intrinsic-size:');

    const assistantRule = css.match(/\.claudian-message-assistant\s*{[^}]*}/)?.[0];
    expect(assistantRule).toContain('flex-shrink: 0;');
  });

  it('preserves whitespace for plain-text performance fallback', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(
      /\.claudian-streaming-plain-text\s*{[^}]*white-space:\s*pre-wrap;/,
    );
  });

  it('styles the transcript render-window control as a quiet action', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const rule = css.match(/\.claudian-render-window-more\s*{[^}]*}/)?.[0];

    expect(rule).toContain('border: 0;');
    expect(rule).toContain('background: transparent;');
    expect(rule).toContain('color: var(--text-muted);');
  });

  it('uses a responsive centered assistant column on wide views', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const assistantRule = css.match(/\.claudian-message-assistant\s*{[^}]*}/)?.[0];

    expect(assistantRule).toContain('width: min(100%, 960px);');
    expect(assistantRule).toContain('max-width: 100%;');
    expect(assistantRule).toContain('align-self: center;');
    expect(assistantRule).not.toContain('max-width: 72ch;');
  });

  it.each([
    ['Windows', 'mod-windows'],
    ['macOS', 'mod-macos'],
    ['Linux', 'mod-linux'],
  ])('does not skip offscreen assistant layout on %s', (_platform, platformClass) => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);
    document.body.className = platformClass;
    const message = document.createElement('div');
    message.className = 'claudian-message claudian-message-assistant';
    document.body.appendChild(message);

    try {
      const computed = window.getComputedStyle(message);
      expect(['', 'visible']).toContain(computed.getPropertyValue('content-visibility'));
      expect(['', 'none']).toContain(computed.getPropertyValue('contain-intrinsic-size'));
    } finally {
      message.remove();
      style.remove();
      document.body.className = '';
    }
  });

  it('keeps a full-width clickable header above bounded scrollable thought text', () => {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const phase = document.body.appendChild(document.createElement('div'));
    phase.className = 'claudian-activity-phase';
    phase.dataset.kind = 'think';
    phase.innerHTML = '<button class="claudian-activity-phase-header" aria-expanded="true"><span class="claudian-activity-phase-label">Reasoning</span></button><div class="claudian-activity-phase-details">Thought</div>';
    try {
      expect(getComputedStyle(phase.children[0]).width).toBe('100%');
      expect(getComputedStyle(phase.children[1]).overflowY).toBe('auto');
      expect(getComputedStyle(phase.querySelector('span')!).position).not.toBe('absolute');
    } finally { phase.remove(); style.remove(); }
  });

  it('keeps timeline targets aligned and the keyboard outline inside clipped message content', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    expect(css).toMatch(/button\.claudian-activity-phase-header:focus-visible\s*\{[^}]*outline-offset:\s*-2px;/);
    expect(css).toMatch(/\.claudian-activity-phase-error\s*\{[^}]*order:\s*1;/);
    expect(css).toMatch(/\.claudian-activity-phase-indicator\s*\{[^}]*order:\s*2;/);
    expect(css).toMatch(/\.claudian-message-user > \.claudian-message-actions\s*\{[^}]*inset-block-end:\s*0;/);
  });

  it('keeps user action rows out of bubble sizing and reveals them on hover', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(/\.claudian-message-user\s*{[^}]*padding:\s*0;/);
    expect(css).toMatch(/\.claudian-message-user\s*{[^}]*padding-block-end:\s*30px;[^}]*margin-block-end:\s*0;/);
    expect(css).toMatch(/\.claudian-message-user > \.claudian-message-content\s*{[^}]*padding:\s*10px 14px;/);
    expect(css).toMatch(/\.claudian-message-action-row\s*{[^}]*display:\s*flex;[^}]*margin-top:\s*4px;/);
    expect(css).toMatch(/\.claudian-message-user > \.claudian-message-actions\s*{[^}]*position:\s*absolute;[^}]*inset-inline-end:\s*0;/);
    expect(css).not.toContain('.claudian-message-user::after');
    expect(css).toMatch(/\.claudian-message-actions\s*{[^}]*pointer-events:\s*none;/);
    expect(css).toMatch(
      /\.claudian-message:hover > \.claudian-message-actions,[\s\S]*?\.claudian-message-actions:focus-within\s*{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
  });

  it('scopes message button resets to outrank mobile theme chrome', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const actionButton = '.claudian-message-action-row.claudian-message-actions button';
    const copyButton = ':is(.claudian-text-block, .claudian-message-actions) button.claudian-text-copy-btn';

    for (const selector of [actionButton, copyButton]) {
      expect(css).toContain(`${selector} {`);
      expect(css).toContain(`${selector}:active {`);
      expect(css).toContain(`${selector}:disabled {`);
    }
  });

  it('replaces a recent-conversation timestamp with its archive action in place', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(
      /\.claudian-home-conversation-archive\s*{[^}]*position:\s*absolute;[^}]*inset-inline-end:\s*8px;[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/,
    );
    expect(css).toMatch(
      /\.claudian-home-conversation:hover \.claudian-home-conversation-archive,[\s\S]*?\.claudian-home-conversation:focus-within \.claudian-home-conversation-archive\s*{[^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/,
    );
    expect(css).toMatch(
      /\.claudian-home-conversation:hover \.claudian-home-conversation-time,[\s\S]*?\.claudian-home-conversation:focus-within \.claudian-home-conversation-time\s*{[^}]*opacity:\s*0;/,
    );
  });

  it('keeps the running row fixed when hover or keyboard focus reveals stop', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(/\.claudian-home-conversation-open\s*{[^}]*justify-content:\s*flex-start;/);
    expect(css).toMatch(/\.claudian-home-conversation-loading svg\s*{[^}]*animation: spin 1s linear infinite;/);
    expect(css).toMatch(/\.claudian-home-conversation-loading--running\s*{[^}]*flex-basis:\s*30px;/);
    expect(css).toMatch(
      /\.claudian-home-conversation:hover \.claudian-home-conversation-loading,[\s\S]*?\.claudian-home-conversation:focus-within \.claudian-home-conversation-loading\s*{[^}]*opacity:\s*0;/,
    );
  });

  it('gives the transcript bottom breathing room above the composer', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');

    expect(css).toMatch(/\.claudian-messages\s*{[^}]*padding:\s*16px 0 20px;/);
  });
});

describe('Message table overflow', () => {
  it('clips message overflow while keeping code blocks scrollable and table cells wrappable', () => {
    const css = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const codeCss = readFileSync(path.resolve('src/style/components/code.css'), 'utf8');
    const messageRule = [...css.matchAll(/\.claudian-message-content\s*{[^}]*}/g)]
      .map(match => match[0])
      .find(rule => rule.includes('overflow-x: clip;'));
    const codeBlockRule = codeCss.match(/\.claudian-message-content pre\s*{[^}]*}/)?.[0];
    const cellRule = css.match(/\.claudian-message-content th,\s*\.claudian-message-content td\s*{[^}]*}/)?.[0];

    expect(messageRule).toContain('overflow-x: clip;');
    expect(codeBlockRule).toContain('overflow-x: auto;');
    expect(cellRule).toContain('overflow-wrap: break-word;');
    expect(cellRule).toContain('white-space: normal;');
  });
});

describe('Chat type scale', () => {
  it('scales message and secondary text with the note font size', () => {
    const messages = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const variables = readFileSync(path.resolve('src/style/base/variables.css'), 'utf8');
    const thinking = readFileSync(path.resolve('src/style/components/thinking.css'), 'utf8');

    expect(variables).toContain('--claudian-font-px: calc(var(--font-text-size) / 16 * var(--claudian-chat-font-scale, 1))');
    expect(messages).toMatch(/\.claudian-message-content\s*\{[^}]*font-size:\s*var\(--font-text-size\)/);
    expect(thinking).toContain('calc(12 * var(--claudian-font-px))');
  });
});

describe('live work status', () => {
  it('uses the same compact header before and after completion', () => {
    const style = document.head.appendChild(document.createElement('style'));
    style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
    const root = document.body.appendChild(document.createElement('div'));
    root.className = 'omc-root claudian-messages';
    root.innerHTML = `
      <div class="claudian-completed-work-status">
        <span class="claudian-completed-work-error"><svg></svg></span>
        <span class="claudian-completed-work-label">In progress</span>
      </div>
      <div class="claudian-completed-work-status claudian-streaming-work-fold">
        <button class="claudian-streaming-work-header"><span class="claudian-completed-work-label">In progress</span></button>
      </div>
      <button class="claudian-activity-phase-header">Ran two commands</button>
      <button class="claudian-completed-work-header">Completed</button>`;
    try {
      const css = (selector: string) => getComputedStyle(root.querySelector(selector)!);
      const heading = css('.claudian-completed-work-header').fontSize;
      expect(heading).toContain('--claudian-font-px');
      expect(css('.claudian-completed-work-status > .claudian-completed-work-label').fontSize).toBe(heading);
      expect(css('.claudian-streaming-work-header').fontSize).toBe(heading);
      expect(css('.claudian-completed-work-status').gap).toBe('6px');
      expect(css('.claudian-completed-work-error svg').width).toContain('--claudian-font-px');
      expect(css('.claudian-streaming-work-header').cursor).toBe('pointer');
    } finally { root.remove(); style.remove(); }
  });
});

it('scrolls only display math in a narrow reply or versioned prompt', () => {
  const style = document.head.appendChild(document.createElement('style'));
  style.textContent = readFileSync(path.resolve('src/style/components/messages.css'), 'utf8');
  const content = document.body.appendChild(document.createElement('div'));
  content.className = 'claudian-message-content';
  try {
    const math = content.appendChild(document.createElement('span'));
    math.className = 'math math-inline';
    expect(getComputedStyle(math).overflowX).not.toBe('auto');
    math.className = 'math math-block';
    expect(getComputedStyle(math).display).toBe('block');
    expect(getComputedStyle(math).overflowX).toBe('auto');
  } finally {
    content.remove();
    style.remove();
  }
});
