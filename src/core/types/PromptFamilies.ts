import type { ConversationMeta } from './chat';

/** Only explicit prompt edits share placement. Manual forks start their own family. */
export class PromptFamilies {
  private readonly roots = new Map<string, string>();
  private readonly groups = new Map<string, ConversationMeta[]>();

  constructor(rows: readonly ConversationMeta[]) {
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const row of rows) {
      const path = new Set<string>();
      let node = row;
      while (!this.roots.has(node.id) && node.origin?.kind === 'fork' && node.origin.editTurn) {
        if (path.has(node.id)) break;
        path.add(node.id);
        const parent = byId.get(node.origin.sourceConversationId ?? '');
        if (!parent || parent.providerId !== node.providerId) break;
        node = parent;
      }
      const root = this.root(node.id);
      for (const id of path) this.roots.set(id, root);
      this.roots.set(row.id, root);
      const group = this.groups.get(root) ?? [];
      group.push(row);
      this.groups.set(root, group);
    }
  }

  root(id: string): string { return this.roots.get(id) ?? id; }

  members(id: string): readonly ConversationMeta[] {
    return this.groups.get(this.root(id)) ?? [];
  }
}
