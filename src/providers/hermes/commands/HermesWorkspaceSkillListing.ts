import { parse } from 'yaml';

import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';

/** Read workspace skill metadata without taking ownership of the packages. */
export async function listHermesWorkspaceSkills(files: VaultFileAdapter): Promise<{ name: string; description: string }[]> {
  const root = '.agents/skills';
  if (!await files.verifyManagedPath('.agents', { expectedType: 'folder', allowMissing: true })
    || !await files.verifyManagedPath(root, { expectedType: 'folder', allowMissing: true })) return [];
  const listing = await files.listManagedFolder(root);
  const skills: { name: string; description: string }[] = [];
  for (const folder of listing.folders.sort()) {
    const match = /^\.agents\/skills\/([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(folder);
    if (!match || match[1].length > 64) continue;
    try {
      const markdown = await files.readManagedFile(`${folder}/SKILL.md`);
      const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\s*\r?\n|\s*$)/u.exec(markdown);
      const metadata: unknown = frontmatter ? parse(frontmatter[1]) : null;
      if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
      const value = metadata as Record<string, unknown>;
      if (value.name !== match[1] || typeof value.description !== 'string' || !value.description.trim()) continue;
      skills.push({ name: match[1], description: value.description.trim() });
    } catch { /* Ignore inaccessible, unsafe, or malformed individual packages. */ }
  }
  return skills;
}
