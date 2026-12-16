import type { App, PaneType, TAbstractFile, TFile } from 'obsidian';
import { Notice } from 'obsidian';

import { t } from '@/i18n/i18n';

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

/** Open an ordinary vault link, retaining Obsidian's heading/block resolution. */
export async function openVaultLink(
  app: App,
  target: string,
  pane: PaneType | boolean = 'tab',
  sourcePath = '',
): Promise<void> {
  try {
    await app.workspace.openLinkText(target, sourcePath, pane);
  } catch {
    new Notice(t('chat.composer.fileOpenFailed'));
  }
}

/** Opens the file resolved by a vault URL without any name or heading lookup. */
export async function openIndexedVaultFile(
  app: App,
  file: TFile,
  pane: PaneType | boolean,
  line?: number,
): Promise<void> {
  try {
    const { workspace } = app;
    if (!pane) {
      // Read the saved path without loading deferred editors or selecting a sidebar view.
      const editors = workspace.getLeavesOfType('markdown').filter(leaf => {
        const root = leaf.getRoot();
        return root !== workspace.leftSplit && root !== workspace.rightSplit
          && leaf.getViewState().state?.file === file.path;
      });
      const recent = workspace.getMostRecentLeaf?.();
      const editor = recent && editors.includes(recent) ? recent : editors[0];
      if (editor) {
        await workspace.revealLeaf(editor);
        editor.setEphemeralState({ focus: true, ...(line === undefined ? {} : { line }) });
        return;
      }
    }
    const leaf = workspace.getLeaf(pane || 'tab');
    await leaf.openFile(file, line === undefined ? undefined : { eState: { line } });
  } catch {
    new Notice(t('chat.composer.fileOpenFailed'));
  }
}
