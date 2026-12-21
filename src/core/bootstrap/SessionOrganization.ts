export interface SessionGroup {
  id: string;
  name: string;
  members: string[];
}

export interface SessionOrganization {
  mode: 'recent' | 'project' | 'note';
  groups: SessionGroup[];
  collapsed: string[];
  recent: string[];
  homeSummary: boolean;
}

function uniqueStrings(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value): value is string => typeof value === 'string' && !!value.trim()))];
}

export function normalizeSessionOrganization(raw: unknown): SessionOrganization {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const groups: SessionGroup[] = [];
  const assigned = new Set<string>();
  const ids = new Set<string>();
  const candidates: unknown[] = Array.isArray(data.groups) ? data.groups : [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const group = candidate as Record<string, unknown>;
    if (typeof group.id !== 'string' || !group.id || ids.has(group.id)
      || typeof group.name !== 'string' || !group.name.trim()) continue;
    ids.add(group.id);
    const members = uniqueStrings(group.members).filter(id => !assigned.has(id));
    for (const id of members) assigned.add(id);
    groups.push({ id: group.id, name: group.name.trim().slice(0, 64), members });
  }
  return {
    mode: data.mode === 'project' || data.mode === 'note' ? data.mode : 'recent',
    groups,
    collapsed: uniqueStrings(data.collapsed),
    recent: uniqueStrings(data.recent).slice(0, 10),
    homeSummary: data.homeSummary !== false,
  };
}
