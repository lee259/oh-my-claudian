import type { App, EventRef, ItemView } from 'obsidian';

import { t } from '@/i18n/i18n';

import type { CanvasSelectionContext } from '../../../utils/canvas';
import type { ComposerContextTray } from '../ui/ComposerContextTray';
import { VisibilityGatedPoller } from './VisibilityGatedPoller';

const CANVAS_POLL_INTERVAL = 250;

type CanvasSelectionNode = { id?: unknown; text?: unknown; file?: { path?: unknown }; label?: unknown };

function cardLabel(node: CanvasSelectionNode): string {
  for (const value of [node.text, node.file?.path, node.label, node.id]) {
    if (typeof value === 'string' && value.trim()) {
      const line = value.trim().split(/\r?\n/, 1)[0];
      return line.length > 120 ? line.slice(0, 119) + '…' : line;
    }
  }
  return '';
}

type CanvasViewLike = ItemView & {
  canvas?: {
    selection?: Set<CanvasSelectionNode>;
  };
  file?: {
    path?: unknown;
  };
};

export class CanvasSelectionController {
  private app: App;
  private contextTray: ComposerContextTray;
  private inputEl: HTMLElement;
  private onVisibilityChange: (() => void) | null;
  private onUserSelectionChanged: (() => void) | null;
  private storedSelection: CanvasSelectionContext | null = null;
  private sourceView: CanvasViewLike | null = null;
  private readonly poller: VisibilityGatedPoller;
  private started = false;
  private workspaceEventRefs: EventRef[] = [];

  constructor(
    app: App,
    contextTray: ComposerContextTray,
    inputEl: HTMLElement,
    onVisibilityChange?: () => void,
    onUserSelectionChanged?: () => void,
  ) {
    this.app = app;
    this.contextTray = contextTray;
    this.inputEl = inputEl;
    this.onVisibilityChange = onVisibilityChange ?? null;
    this.onUserSelectionChanged = onUserSelectionChanged ?? null;
    this.poller = new VisibilityGatedPoller({
      ownerDocument: inputEl.ownerDocument,
      ownerWindow: inputEl.ownerDocument.defaultView ?? window,
      intervalMs: CANVAS_POLL_INTERVAL,
      poll: () => this.poll(),
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.registerWorkspaceEvents();
    this.syncActiveCanvasPolling();
  }

  stop(): void {
    this.started = false;
    this.releaseWorkspaceEvents();
    this.poller.stop();
    this.clear();
  }

  private registerWorkspaceEvents(): void {
    if (this.workspaceEventRefs.length > 0) return;
    const workspace = this.app.workspace as typeof this.app.workspace & {
      on?: (event: 'active-leaf-change' | 'layout-change', callback: () => void) => EventRef;
    };
    if (!workspace.on) return;
    this.workspaceEventRefs = [
      workspace.on('active-leaf-change', () => this.syncActiveCanvasPolling()),
      workspace.on('layout-change', () => this.syncActiveCanvasPolling()),
    ];
  }

  private releaseWorkspaceEvents(): void {
    const workspace = this.app.workspace as typeof this.app.workspace & {
      offref?: (ref: EventRef) => void;
    };
    if (workspace.offref) {
      for (const ref of this.workspaceEventRefs) workspace.offref(ref);
    }
    this.workspaceEventRefs = [];
  }

  private syncActiveCanvasPolling(): void {
    if (!this.started) return;
    if (this.getCanvasView()) {
      this.poller.start();
      return;
    }
    this.poller.stop();
    this.clearWhenCanvasIsUnavailable();
  }

  private poll(): void {
    const canvasView = this.getCanvasView();
    if (!canvasView) {
      this.clearWhenCanvasIsUnavailable();
      return;
    }

    const canvas = canvasView.canvas;
    if (!canvas?.selection) return;

    const selection = canvas.selection;
    const canvasPath = canvasView.file?.path;
    if (typeof canvasPath !== 'string' || !canvasPath) return;

    const nodes = [...selection].filter((node): node is CanvasSelectionNode & { id: string } =>
      typeof node.id === 'string' && node.id.length > 0);
    const nodeIds = nodes.map(node => node.id);

    if (nodeIds.length > 0) {
      const sameSelection = this.sourceView === canvasView && this.storedSelection
        && this.storedSelection.canvasPath === canvasPath
        && this.storedSelection.nodeIds.length === nodeIds.length
        && this.storedSelection.nodeIds.every(id => nodeIds.includes(id));

      if (!sameSelection) {
        this.sourceView = canvasView;
        this.storedSelection = { canvasPath, nodeIds };
        this.updateIndicator(nodes);
        this.onUserSelectionChanged?.();
      }
    } else if (!this.inputEl.contains(this.getActiveElement())
      || this.sourceView !== canvasView || this.storedSelection?.canvasPath !== canvasPath) {
      this.clearSelection();
    }
  }

  private getActiveElement(): Element | null {
    return this.inputEl.ownerDocument?.activeElement ?? null;
  }

  private clearWhenCanvasIsUnavailable(): void {
    const activeView = this.app.workspace.getMostRecentLeaf?.()?.view;
    const activeElement = this.getActiveElement();
    const ownInputHandoff = !!activeElement && this.inputEl.contains(activeElement)
      && activeView?.containerEl?.contains(this.inputEl)
      && this.sourceView?.file?.path === this.storedSelection?.canvasPath
      && this.app.workspace.getLeavesOfType('canvas').some(leaf => leaf.view === this.sourceView);
    if (!ownInputHandoff) this.clearSelection();
  }

  private getCanvasView(): CanvasViewLike | null {
    const activeLeaf = this.app.workspace.getMostRecentLeaf?.();
    const activeView = activeLeaf?.view as CanvasViewLike | undefined;
    if (activeView?.getViewType?.() === 'canvas' && activeView.file) {
      return activeView;
    }

    return null;
  }

  private updateIndicator(nodes: CanvasSelectionNode[] = []): void {
    if (this.storedSelection) {
      const { nodeIds, canvasPath } = this.storedSelection;
      const count = nodeIds.length;
      const countLabel = t(count === 1 ? 'chat.composer.canvasNode' : 'chat.composer.canvasNodes', { count });
      const label = `${canvasPath.split('/').pop()} · ${countLabel}`;
      const remove = () => {
        this.clear();
        this.onUserSelectionChanged?.();
      };
      this.contextTray.setItems('canvas-selection', [{
        id: 'canvas-selection',
        kind: 'selection',
        label,
        icon: 'network',
        ariaLabel: label,
        preview: {
          heading: canvasPath,
          content: nodes.map(cardLabel).join('\n'),
          deleteLabel: t('common.remove'),
          onDelete: remove,
        },
        onRemove: remove,
      }]);
    } else {
      this.contextTray.clearItems('canvas-selection');
    }
    this.updateContextRowVisibility();
  }

  updateContextRowVisibility(): void {
    this.onVisibilityChange?.();
  }

  getContext(): CanvasSelectionContext | null {
    if (!this.storedSelection) return null;
    return {
      canvasPath: this.storedSelection.canvasPath,
      nodeIds: [...this.storedSelection.nodeIds],
    };
  }

  hasSelection(): boolean {
    return this.storedSelection !== null;
  }

  private clearSelection(): void {
    if (!this.storedSelection) return;
    this.clear();
    this.onUserSelectionChanged?.();
  }

  clear(): void {
    this.sourceView = null;
    this.storedSelection = null;
    this.updateIndicator();
  }
}
