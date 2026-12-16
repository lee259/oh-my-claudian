import type { App, PaneType, TAbstractFile, TFile, WorkspaceLeaf } from 'obsidian';
import { Keymap, Notice } from 'obsidian';

import { t } from '@/i18n/i18n';

export function linkPaneIntent(event: MouseEvent | KeyboardEvent): PaneType | boolean {
  return Keymap.isModEvent(event) || ('button' in event && event.button === 1 ? 'tab' : false);
}

/** Reveal an existing vault item without leaking host errors or changing chip state. */
export async function revealVaultItem(app: App, target: TAbstractFile | null): Promise<void> {
  if (!target) return;
  try {
    await Promise.all(app.workspace.getLeavesOfType('file-explorer').map(async leaf => {
      const view = leaf.view as unknown as { revealInFolder?: (item: TAbstractFile) => void | Promise<void> };
      await view.revealInFolder?.(target);
    }));
  } catch {
    new Notice(t('chat.composer.contextRevealFailed'));
  }
}

function findMarkdownEditor({ workspace }: App, path: string): WorkspaceLeaf | undefined {
  // Read the saved path without loading deferred editors or selecting a sidebar view.
  const editors = workspace.getLeavesOfType('markdown').filter(leaf => {
    const root = leaf.getRoot();
    return root !== workspace.leftSplit && root !== workspace.rightSplit
      && leaf.getViewState().state?.file === path;
  });
  const recent = workspace.getMostRecentLeaf?.();
  return recent && editors.includes(recent) ? recent : editors[0];
}

/** Open an ordinary vault link, retaining Obsidian's heading/block resolution. */
export async function openVaultLink(
  app: App,
  target: string,
  pane: PaneType | boolean = 'tab',
  sourcePath = '',
): Promise<void> {
  try {
    if (!pane) {
      const [linkPath] = target.split('#', 1);
      const path = linkPath ? app.metadataCache?.getFirstLinkpathDest(linkPath, sourcePath)?.path : sourcePath;
      const editor = path && findMarkdownEditor(app, path);
      if (editor) {
        const subpath = target.slice(linkPath.length);
        await app.workspace.revealLeaf(editor);
        editor.setEphemeralState({ focus: true, ...(subpath ? { subpath } : {}) });
        return;
      }
    }
    await app.workspace.openLinkText(target, sourcePath, pane || 'tab');
  } catch {
    new Notice(t('chat.composer.fileOpenFailed'));
  }
}

/** Opens an indexed vault file without any name or heading lookup. */
export async function openIndexedVaultFile(
  app: App,
  file: TFile,
  pane: PaneType | boolean,
  line?: number,
): Promise<void> {
  try {
    const { workspace } = app;
    const editor = !pane && findMarkdownEditor(app, file.path);
    if (editor) {
      await workspace.revealLeaf(editor);
      editor.setEphemeralState({ focus: true, ...(line === undefined ? {} : { line }) });
      return;
    }
    const leaf = workspace.getLeaf(pane || 'tab');
    await leaf.openFile(file, line === undefined ? undefined : { eState: { line } });
  } catch {
    new Notice(t('chat.composer.fileOpenFailed'));
  }
}
