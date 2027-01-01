import * as fs from 'node:fs';
import * as path from 'node:path';

function readStyle(relativePath: string): string {
  return fs.readFileSync(path.join(process.cwd(), 'src/style', relativePath), 'utf8');
}

describe('Oh My Claudian design system invariants', () => {
  const inputCss = readStyle('components/input.css');
  const messagesCss = readStyle('components/messages.css');
  const thinkingCss = readStyle('toolbar/thinking-selector.css');
  const modelSelectorCss = readStyle('toolbar/model-selector.css');
  const zenCss = readStyle('features/zen-mode.css');

  describe('color channel ownership', () => {
    it('uses --oh-my-claudian-brand for session-scoped accents across bubbles, send CTA, slider, and usage bar', () => {
      expect(messagesCss).toMatch(
        /\.oh-my-claudian-root \.claudian-message-user > \.claudian-message-content\s*\{[\s\S]*?background:\s*rgba\(var\(--oh-my-claudian-brand-rgb\), 0\.16\);/,
      );
      expect(inputCss).toMatch(
        /\.oh-my-claudian-root \.claudian-input-toolbar > \[data-toolbar-slot="send"\] > \.claudian-input-send-button\s*\{[\s\S]*?background:\s*var\(--oh-my-claudian-brand\);/,
      );
      expect(inputCss).toMatch(
        /\.claudian-context-action-usage-fill\s*\{[\s\S]*?background:\s*var\(--oh-my-claudian-brand\);/,
      );
      expect(thinkingCss).toMatch(
        /\.claudian-model-slider-fill\s*\{[\s\S]*?background:\s*var\(--oh-my-claudian-brand\);/,
      );
      expect(modelSelectorCss).toMatch(
        /\.claudian-model-current-effort\s*\{[\s\S]*?color:\s*var\(--oh-my-claudian-brand\);/,
      );
    });

    it('reserves --interactive-accent for focus rings instead of competing with provider brand on slider fills', () => {
      const sliderFill = thinkingCss.match(/\.claudian-model-slider-fill\s*\{([^}]*)\}/)?.[1] ?? '';
      expect(sliderFill).not.toContain('--interactive-accent');
    });
  });

  describe('sidebar and Zen surface parity', () => {
    it('keeps Zen user message bubbles identical to normal sidebar bubbles', () => {
      expect(zenCss).not.toMatch(/\.claudian-message-user\s*>\s*\.claudian-message-content\s*\{/);
    });

    it('keeps Zen Send/Stop button colors unified with the shared composer rules', () => {
      expect(zenCss).not.toMatch(/\.claudian-input-send-button\s*\{/);
      expect(zenCss).not.toMatch(/\.claudian-input-stop-button\s*\{/);
      expect(inputCss).toMatch(/\.oh-my-claudian-root \.claudian-input-toolbar\s*\{[^}]*--claudian-send-size:\s*26px;/);
    });

    it('stretches the expanded Zen toolbar full-width only when tools are open', () => {
      expect(zenCss).toMatch(
        /\.claudian-zen-surface-slot\[data-tools="true"\] \.claudian-active-input-slot \.claudian-input-toolbar\s*\{[^}]*width:\s*100%;/,
      );
      expect(zenCss).not.toMatch(
        /\.claudian-zen-surface-slot:is\(\[data-stacked="true"\], \[data-tools="true"\]\) \.claudian-active-input-slot \.claudian-input-toolbar\s*\{/,
      );
    });

    it('avoids clamping unstacked Zen toolbar width against its own auto grid track and keeps the status group non-shrinking', () => {
      const unstacked = zenCss.match(
        /\.claudian-zen-surface-slot\[data-tools="false"\] \.claudian-active-input-slot \.claudian-input-toolbar\s*\{([^}]*)\}/,
      )?.[1] ?? '';
      expect(unstacked).not.toMatch(/max-width:\s*calc\(100%\s*-/);
      expect(zenCss).toMatch(
        /\.claudian-zen-surface-slot\[data-tools="false"\]\[data-stacked="true"\] \.claudian-active-input-slot \.claudian-input-toolbar\s*\{[^}]*max-width:\s*calc\(100% - 58px\);/,
      );
      expect(zenCss).toMatch(
        /\.claudian-zen \.claudian-input-toolbar-status-group\s*\{[^}]*flex:\s*none;/,
      );
    });

    it('keeps selection-only context chips hidden in compact Zen mode until the Zen capsule has focus', () => {
      expect(zenCss).toMatch(
        /\.claudian-zen:not\(:focus-within\)\s+\.claudian-zen-surface-slot\[data-tools="false"\]\s+\.claudian-active-input-slot\s+\.claudian-context-row:not\(:has\(\[data-context-slot\]:not\(\[data-context-slot\$="-selection"\]\)\)\)/,
      );
    });
  });

  describe('composer toolbar anchor invariants', () => {
    it('never reorders the Add context button past the Send slot', () => {
      expect(inputCss).not.toMatch(/\.claudian-context-actions\[data-overflow="true"\]\s*\{[^}]*order:\s*1;/);
    });

    it('anchors sidebar popovers above the input wrapper instead of covering the textarea', () => {
      expect(inputCss).toMatch(
        /\.oh-my-claudian-root:not\(\.claudian-zen-surface\)\s+\.claudian-input-toolbar\s*\{[^}]*position:\s*static;/,
      );
      expect(inputCss).toMatch(
        /\.oh-my-claudian-root:not\(\.claudian-zen-surface\)\s+\.claudian-context-actions\s*\{[^}]*position:\s*static;/,
      );
    });

    it('keeps the Send slot mounted when disabled so toolbar items never jump on input', () => {
      expect(inputCss).not.toMatch(/\[data-toolbar-slot="send"\]:has\(\.claudian-input-send-button:disabled\)/);
    });
  });

  describe('composer popover scale and surface consistency', () => {
    const contextFooterCss = readStyle('components/context-footer.css');
    const permissionCss = readStyle('toolbar/permission-toggle.css');

    it('uses the 240px compact tier and shared surface for utility and bound model popovers without view-switch width jumps', () => {
      expect(modelSelectorCss).toMatch(/\.claudian-model-dropdown\[data-bound="true"\]\s*\{[^}]*width:\s*min\(240px, calc\(100cqi - 16px\)\);/);
      const controls = modelSelectorCss.match(/\.claudian-model-dropdown\[data-view="controls"\]\s*\{([^}]*)\}/)?.[1] ?? '';
      expect(controls).not.toMatch(/width:\s*/);
      expect(contextFooterCss).toMatch(/\.claudian-context-popover\s*\{[^}]*max-width:\s*min\(240px, calc\(100cqi - 16px\)\);[^}]*border-radius:\s*12px;[^}]*background:\s*var\(--background-secondary\);[^}]*box-shadow:\s*var\(--shadow-s\);/);
      expect(inputCss).toMatch(/\.claudian-context-actions-menu\s*\{[^}]*max-width:\s*min\(240px, calc\(100cqi - 16px\)\);[^}]*border-radius:\s*12px;/);
    });

    it('uses the 300px rich-list tier and 12px radius for list popovers', () => {
      expect(modelSelectorCss).toMatch(/\.claudian-model-dropdown\s*\{[^}]*width:\s*min\(300px, calc\(100cqi - 16px\)\);[^}]*border-radius:\s*12px;/);
      expect(permissionCss).toMatch(/\.claudian-permission-mode-popover\s*\{[^}]*width:\s*min\(300px, calc\(100cqi - 16px\)\);[^}]*border-radius:\s*12px;/);
    });
  });

  describe('Obsidian tooltip hygiene', () => {
    it('does not attach aria-label directly to the Zen panel root container', () => {
      const zenPanelTsx = fs.readFileSync(
        path.join(process.cwd(), 'src/features/chat/zen/ZenModePanel.tsx'),
        'utf8',
      );
      expect(zenPanelTsx).not.toMatch(/this\.root\.setAttribute\('aria-label'/);
      expect(zenPanelTsx).toMatch(/this\.root\.setAttribute\('aria-labelledby'/);
    });

    it('does not attach aria-label directly to settings group or tablist containers', () => {
      const settingsGroupsTs = fs.readFileSync(
        path.join(process.cwd(), 'src/shared/settings/SettingsGroups.ts'),
        'utf8',
      );
      const settingsTs = fs.readFileSync(
        path.join(process.cwd(), 'src/features/settings/ClaudianSettings.ts'),
        'utf8',
      );
      expect(settingsGroupsTs).not.toMatch(/group\.setAttribute\('aria-label'/);
      expect(settingsGroupsTs).toMatch(/group\.setAttribute\('aria-labelledby'/);
      expect(settingsTs).not.toMatch(/tabBar\.setAttribute\('aria-label'/);
      expect(settingsTs).toMatch(/tabBar\.setAttribute\('aria-labelledby'/);
    });

    it('does not set a duplicate native title attribute on the Send button', () => {
      const controlsTs = fs.readFileSync(
        path.join(process.cwd(), 'src/features/chat/tabs/TabProviderControls.ts'),
        'utf8',
      );
      expect(controlsTs).not.toMatch(/sendButtonEl\.setAttribute\('title'/);
    });

    it('uses aria-labelledby instead of aria-label on listbox, search bar, and resizer containers', () => {
      const dropdownTs = fs.readFileSync(
        path.join(process.cwd(), 'src/shared/components/SelectableDropdown.ts'),
        'utf8',
      );
      const findTs = fs.readFileSync(
        path.join(process.cwd(), 'src/features/chat/ui/ConversationFind.ts'),
        'utf8',
      );
      const transcriptTs = fs.readFileSync(
        path.join(process.cwd(), 'src/features/chat/ui/SubagentTranscriptPanel.ts'),
        'utf8',
      );
      expect(dropdownTs).not.toMatch(/element\.setAttribute\('aria-label'/);
      expect(dropdownTs).toMatch(/element\.setAttribute\('aria-labelledby'/);
      expect(findTs).toMatch(/role:\s*'search',\s*'aria-labelledby'/);
      expect(transcriptTs).not.toMatch(/grip\.setAttribute\('aria-label'/);
      expect(transcriptTs).toMatch(/grip\.setAttribute\('aria-labelledby'/);
    });
  });

  describe('loading spinner animations', () => {
    it('keeps every spin animation looping infinitely', () => {
      const styleRoot = path.join(process.cwd(), 'src/style');
      const cssFiles: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(fullPath);
          else if (entry.isFile() && entry.name.endsWith('.css')) cssFiles.push(fullPath);
        }
      };
      walk(styleRoot);

      const nonInfiniteSpinners: string[] = [];
      for (const file of cssFiles) {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        lines.forEach((line, index) => {
          if (/animation:\s*[^;]*\b(?:claudian-)?(?:official-)?spin\b[^;]*;/.test(line) && !/\binfinite\b/.test(line)) {
            nonInfiniteSpinners.push(`${path.relative(styleRoot, file)}:${index + 1}: ${line.trim()}`);
          }
        });
      }

      expect(nonInfiniteSpinners).toEqual([]);
    });
  });
});
