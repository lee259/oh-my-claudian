import * as fs from 'node:fs';
import * as path from 'node:path';

describe('Model selector popover styles', () => {
  const css = fs.readFileSync(
    path.join(process.cwd(), 'src/style/toolbar/model-selector.css'),
    'utf8',
  );

  it('uses a fixed preferred width that shrinks to the composer', () => {
    expect(css).toMatch(
      /\.claudian-model-dropdown\s*\{[\s\S]*?width:\s*min\(300px, calc\(100cqi - 16px\)\);[\s\S]*?max-width:\s*min\(300px, calc\(100cqi - 16px\)\);/,
    );
  });

  it('keeps the same width when switching between controls and the model list', () => {
    const controls = css.match(/\.claudian-model-dropdown\[data-view="controls"\]\s*\{([^}]*)\}/)?.[1];
    expect(controls).toBeDefined();
    expect(controls).not.toMatch(/width: /);
  });

  it('uses the compact 240px tier for bound-conversation model pickers in both views', () => {
    const bound = css.match(/\.claudian-model-dropdown\[data-bound="true"\]\s*\{([^}]*)\}/)?.[1];
    expect(bound).toBeDefined();
    expect(bound).toContain('width: min(240px, calc(100cqi - 16px));');
  });

  it('keeps the model centered and Fast on the right without a back control', () => {
    const controls = '.claudian-model-dropdown[data-view="controls"]';
    expect(css).not.toContain('.claudian-model-settings-back');
    expect(css.split(controls + ' .claudian-model-service-tier {')[1]?.split('}')[0]).toContain('grid-area: 1 / 3');
    const target = controls + ' button.claudian-model-settings-name';
    expect(css).toContain(target + ':enabled:hover');
    expect(css).toContain(target + ':enabled:active');
    expect(css.split(target + ' {')[1]?.split('}')[0]).not.toContain('background:');
    expect(css.split('.claudian-service-tier-indicator svg {')[1].split('}')[0]).toContain('fill: currentColor');
  });

  it('keeps the popover height independent of filtered content and bounds it to the viewport', () => {
    expect(css).toMatch(
      /\.claudian-model-dropdown\s*\{[^}]*?\sheight:\s*min\(360px, 60vh\);/,
    );
    expect(css).toMatch(
      /\.claudian-model-options\s*\{[^}]*?min-height:\s*0;[^}]*?overflow-y:\s*auto;/,
    );
  });

  it('gives the provider list the same scroll area for every filter', () => {
    const providerList = css.match(/\.claudian-model-provider-list\s*\{([^}]*)\}/)?.[1];
    expect(providerList).toMatch(/\bflex:\s*1 1 auto;/);
    expect(providerList).toMatch(/min-height:\s*0;[^}]*overflow-y:\s*auto;/);
    expect(providerList).not.toMatch(/max-height:/);
    expect(css).not.toMatch(/\[data-provider-filter[^\n{]*\.claudian-model-provider-list\s*\{/);
  });

  it('anchors the popover to the composer when the composer is narrow', () => {
    expect(css).toMatch(
      /@container \(max-width: 480px\)\s*\{[\s\S]*?\.claudian-model-selector\s*\{\s*position:\s*static;[\s\S]*?\.claudian-model-dropdown\s*\{[\s\S]*?inset-inline-start:\s*8px;[\s\S]*?width:\s*min\(300px, calc\(100cqi - 16px\)\);/,
    );
  });
});

it('keeps provider filters reachable above the full-width model list on narrow sidebars', () => {
  const css = fs.readFileSync(path.join(process.cwd(), 'src/style/toolbar/model-selector.css'), 'utf8');
  const narrow = css.split('@container (max-width: 260px)').at(-1)!;
  expect(narrow).toMatch(/\.claudian-model-provider-rail\s*\{[^}]*flex-direction: row;/);
  expect(narrow).toMatch(/\.claudian-model-provider-list\s*\{[^}]*overflow-x: auto;/);
});
