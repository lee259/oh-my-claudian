import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('slash command dropdown styles', () => {
  it('avoids backdrop filtering on the dropdown rule', () => {
    const css = readFileSync(
      path.resolve('src/style/features/slash-commands.css'),
      'utf8',
    );
    const dropdownRule = css.match(/\.claudian-slash-dropdown\s*{([^}]*)}/)?.[1];

    expect(dropdownRule).toBeDefined();
    expect(dropdownRule).toContain('background: var(--background-primary);');
    expect(dropdownRule).not.toContain('backdrop-filter');
    expect(dropdownRule).not.toContain('-webkit-backdrop-filter');
  });

  it('keeps keyboard selection in place and scrolls results independently of shortcuts', () => {
    const css = readFileSync(
      path.resolve('src/style/features/slash-commands.css'),
      'utf8',
    );

    const selectedRule = css.match(/\.claudian-slash-item\.selected\s*\{([^}]*)}/)?.[1];
    expect(selectedRule?.trim()).toBe('background: var(--background-modifier-hover);');
    expect(css).toMatch(/\.claudian-slash-scroll\s*\{[^}]*overflow-y:\s*auto;/);
    expect(css).toMatch(/\.claudian-slash-shortcuts\s*\{[^}]*flex:\s*none;/);
  });
});
