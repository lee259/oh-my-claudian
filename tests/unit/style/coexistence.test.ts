import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function buildStyles(...args: string[]): string {
  execFileSync(process.execPath, ['scripts/build-css.mjs', ...args], {
    cwd: process.cwd(),
    stdio: 'ignore',
  });

  return readFileSync(path.resolve('styles.css'), 'utf8');
}

describe('Generated coexistence styles', () => {
  it('scopes chat selectors in the built stylesheet', () => {
    const css = buildStyles();

    expect(css).toContain('.oh-my-claudian-root .claudian-input-container');
    expect(css).toContain('.oh-my-claudian-root .claudian-message-user');
    expect(css).not.toContain('claudian-session-sidebar');
    expect(css).not.toMatch(/(?:^|})\.claudian-input-container\s*\{/);
    expect(css).not.toMatch(/(?:^|})\.claudian-message-user\s*\{/);
    expect(css).not.toContain('.oh-my-claudian-root .claudian-project-links');
    expect(css).toMatch(/\.claudian-project-links\s*\{/);
  });

  it('compacts production styles and keeps the development output readable', () => {
    let production: string;
    let development: string;
    try {
      production = buildStyles('production');
    } finally {
      development = buildStyles();
    }

    expect(development).toContain('/* Claudian Plugin Styles */');
    expect(production.includes('/* Claudian Plugin Styles */')).toBe(false);
    expect(Buffer.byteLength(production)).toBeLessThan(Buffer.byteLength(development));
    expect(development).toContain('.oh-my-claudian-root .claudian-input-container');
    expect(production).toContain('.omc-root .claudian-input-container');
    expect(production).toContain('.omc-root .claudian-message-user');
    expect(production).toContain('.oh-my-claudian-root.claudian-container');
    expect(production).not.toContain('.oh-my-claudian-root .claudian-input-container');
  });
});
