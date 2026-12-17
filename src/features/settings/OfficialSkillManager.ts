import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { getHiddenProviderCommandSet } from '@/core/providers/commands/hiddenCommands';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import type { ProviderId } from '@/core/providers/types';
import {
  catalogDigest, getOfficialPackage, inspectOfficialSkill, installOfficialSkill,
  type LocalSkill, officialBlobHash, type OfficialCatalog, officialNames, type SkillName, type SkillRoot,
} from '@/core/skills/OfficialSkills';
import type { SettingsFeatureHost } from '@/features/settings/SettingsFeatureHost';
import { findCliBinaryPath } from '@/utils/cliBinaryLocator';
import { parseEnvironmentVariables } from '@/utils/env';
import { getVaultPath } from '@/utils/path';

const dependencies: Partial<Record<SkillName, string>> = {
  'obsidian-cli': 'obsidian', 'obsidian-headless': 'ob', defuddle: 'defuddle', knap: 'knap',
};

export interface SkillRow extends LocalSkill {
  name: SkillName;
  root: SkillRoot;
  users: string[];
  userHashes?: string[];
  disabled: boolean;
  command?: string;
  found?: boolean;
}

export function actionFor(row: SkillRow, catalog: OfficialCatalog, checked: boolean) {
  if (row.disabled) return null;
  if (row.status === 'missing') return row.users.length ? 'copy' : 'install';
  if (row.status === 'managed' && checked && row.digest !== catalogDigest(catalog, row.name)) return 'update';
  return null;
}

export class OfficialSkillManager {
  constructor(private readonly host: SettingsFeatureHost) {}

  providers() {
    return ProviderRegistry.getRegisteredProviderIds()
      .filter(id => ProviderRegistry.getOfficialSkillLocation(id))
      .map(id => ({ id, label: ProviderRegistry.getProviderDisplayName(id) }));
  }

  initialProvider() {
    const ids = this.providers().map(p => p.id);
    const active = this.activeProvider();
    return active && ids.includes(active) ? active :
      ids.find(id => ProviderRegistry.isEnabled(id, this.host.settings)) ?? ids[0];
  }

  activeProvider() {
    return this.host.getView?.()?.getActiveTab()?.providerId;
  }

  async list(id: ProviderId): Promise<SkillRow[]> {
    const resolve = ProviderRegistry.getOfficialSkillLocation(id);
    if (!resolve) throw new Error('Unsupported provider');
    const env = { ...process.env, ...parseEnvironmentVariables(this.host.getActiveEnvironmentVariables(id)) };
    const { root, userRoots, disabled } = await resolve(env, getVaultPath(this.host.app) ?? undefined);
    const hidden = getHiddenProviderCommandSet(this.host.settings, id);
    const files = this.host.storage.getAdapter();
    return Promise.all(officialNames.map(async name => {
      const local = await inspectOfficialSkill(files, root, name);
      const users: string[] = [];
      const userHashes: string[] = [];
      for (const dir of new Set(userRoots)) {
        const file = join(dir, name, 'SKILL.md');
        try {
          const info = await stat(file);
          if (info.isFile()) {
            users.push(file);
            userHashes.push(info.size <= 256 * 1024 ? officialBlobHash(await readFile(file, 'utf8')) : '');
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      const command = dependencies[name];
      return {
        ...local, name, root, users, userHashes, command,
        disabled: hidden.has(name) || !!disabled?.includes(name)
          || ProviderRegistry.getOfficialSkillCommands(id, name).some(key => hidden.has(key.toLowerCase())),
        found: command ? !!findCliBinaryPath(command, env.PATH) : undefined,
      };
    }));
  }

  async discover(id: ProviderId, signal: AbortSignal): Promise<Map<string, string> | null> {
    const view = this.host.getView();
    const tab = view?.getActiveTab();
    const manager = view?.getTabManager();
    if (!tab || tab.providerId !== id || !manager?.getProviderCommandDiscovery) throw new Error('No active tab');
    const result = await manager.getProviderCommandDiscovery(tab.id, signal);
    if (view?.getActiveTab() !== tab || tab.providerId !== id) throw new Error('Tab changed');
    if (result.status === 'requires-session') return null;
    if (result.status === 'empty') return new Map();
    if (result.status !== 'ready') throw new Error('Discovery unavailable');
    const hidden = getHiddenProviderCommandSet(this.host.settings, id);
    const visible = new Map<string, string>();
    for (const name of officialNames) {
      if (hidden.has(name)) continue;
      for (const key of ProviderRegistry.getOfficialSkillCommands(id, name)) {
        if (hidden.has(key.toLowerCase())) continue;
        const entry = result.items.find(item => item.providerId === id && item.name === key
          && item.userInvocable !== false && item.scope !== 'builtin');
        if (!entry) continue;
        visible.set(name, entry.insertPrefix + entry.name);
        break;
      }
    }
    return visible;
  }

  async install(id: ProviderId, row: SkillRow, catalog: OfficialCatalog): Promise<void> {
    const pkg = await getOfficialPackage(catalog, row.name);
    const current = (await this.list(id)).find(entry => entry.name === row.name);
    if (!current || current.root !== row.root || current.disabled || current.status !== row.status
      || current.digest !== row.digest || current.users.join('\n') !== row.users.join('\n')
      || !actionFor(current, catalog, true)) throw new Error('Skill changed');
    await installOfficialSkill(this.host.storage.getAdapter(), row.root, pkg, row.digest);
  }
}
