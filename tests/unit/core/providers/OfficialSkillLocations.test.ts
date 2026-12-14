import '@/providers';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';

it('keeps disabled Claude skills protected and distinguishes shared workspace locations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'omc-home-'));
  try {
    await writeFile(join(home, 'settings.json'), JSON.stringify({ skillOverrides: { knap: 'off' } }));
    const env = { HOME: home, CLAUDE_CONFIG_DIR: home, HERMES_HOME: home, CODEX_HOME: home };
    const claude = await ProviderRegistry.getOfficialSkillLocation('claude')!(env);
    expect(claude.root).toBe('.claude/skills');
    expect(claude.disabled).toContain('knap');
    for (const id of ['codex', 'antigravity', 'hermes']) {
      const location = await ProviderRegistry.getOfficialSkillLocation(id)!(env);
      expect(location.root).toBe('.agents/skills');
      expect(location.userRoots.some(dir => dir.startsWith(home))).toBe(true);
    }
    expect(ProviderRegistry.getOfficialSkillLocation('pi')).toBeUndefined();
  } finally { await rm(home, { recursive: true, force: true }); }
});
