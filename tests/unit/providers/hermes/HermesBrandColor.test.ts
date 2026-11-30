import * as fs from 'node:fs';
import * as path from 'node:path';

describe('Hermes brand color', () => {
  const variablesCss = fs.readFileSync(path.join(process.cwd(), 'src/style/base/variables.css'), 'utf8');
  const defaultColors = variablesCss.match(/\.claudian-settings \{([^}]+)\}/)?.[1];
  const lightColors = variablesCss.match(/body\.theme-light \.claudian-settings \{([^}]+)\}/)?.[1];
  const activeColors = variablesCss.match(/\[data-provider="hermes"\] \{([^}]+)\}/)?.[1];

  it.each(['claudian', 'oh-my-claudian'])('uses Hermes gold for the %s brand in both themes', prefix => {
    expect(defaultColors).toContain(`--${prefix}-brand-hermes: #FFD700;`);
    expect(defaultColors).toContain(`--${prefix}-brand-hermes-rgb: 255, 215, 0;`);
    expect(lightColors).toContain(`--${prefix}-brand-hermes: #8B6508;`);
    expect(lightColors).toContain(`--${prefix}-brand-hermes-rgb: 139, 101, 8;`);
    expect(activeColors).toContain(`--${prefix}-brand: var(--${prefix}-brand-hermes);`);
    expect(activeColors).toContain(`--${prefix}-brand-rgb: var(--${prefix}-brand-hermes-rgb);`);
  });
});
