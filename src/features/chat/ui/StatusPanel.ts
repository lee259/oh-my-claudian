import { Notice } from 'obsidian';
import { h } from 'preact';

import type { TodoItem } from '../../../core/tools/todo';
import type { ToolActivityInfo } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { createPreactRoot, type PreactRoot } from '../../../shared/ui/PreactRoot';
import type { OpenSubagentTranscriptDetail } from '../OpenSubagentTranscriptEvent';
import { type PanelBashOutput, StatusPanelView } from './StatusPanelView';

export type { PanelBashOutput } from './StatusPanelView';

export interface StatusPanelCallbacks {
  onExpandedChange?: (expanded: boolean) => void;
}

const MAX_BASH_OUTPUTS = 50;

/**
 * StatusPanel - persistent bottom panel for live tool activity, todos, and command output.
 */
export class StatusPanel {
  private readonly callbacks?: StatusPanelCallbacks;
  private containerEl: HTMLElement | null = null;
  private hostEl: HTMLElement | null = null;
  private root: PreactRoot | null = null;

  // Live tool activity
  private currentToolActivities: Map<string, ToolActivityInfo> = new Map();
  private openSubagentTranscriptHandler: ((detail: OpenSubagentTranscriptDetail) => void) | null = null;

  // Bash output section
  private isBashExpanded = true;
  private currentBashOutputs: Map<string, PanelBashOutput> = new Map();
  private bashEntryExpanded: Map<string, boolean> = new Map();
  private bashScrollTick = 0;

  // Todo section
  private isTodoExpanded = false;
  private currentTodos: TodoItem[] | null = null;

  constructor(callbacks?: StatusPanelCallbacks) {
    this.callbacks = callbacks;
  }

  /**
   * Mount the panel into the messages container.
   * Appends to the end of the messages area.
   */
  mount(containerEl: HTMLElement): void {
    this.containerEl = containerEl;
    this.mountHost();
    this.render();
  }

  /** Connects the live subagent activity row to the owning conversation view. */
  setSubagentTranscriptHandler(
    handler: ((detail: OpenSubagentTranscriptDetail) => void) | null,
  ): void {
    this.openSubagentTranscriptHandler = handler;
    if (this.currentToolActivities.size > 0) {
      this.render();
    }
  }

  /**
   * Remount the panel to restore state after conversation changes.
   * Re-creates the panel host and re-renders current state.
   */
  remount(): void {
    if (!this.containerEl) return;
    this.isTodoExpanded = false;
    this.unmountHost();
    this.mountHost();
    this.render();
  }

  /** Show or update one currently executing tool or background agent. */
  updateToolActivity(info: ToolActivityInfo): void {
    if (!this.root) return;
    this.currentToolActivities.set(info.id, info);
    this.render();
    this.scrollToBottom();
  }

  /** Remove a completed tool or background agent from the live activity row. */
  removeToolActivity(id: string): void {
    if (!this.currentToolActivities.delete(id)) return;
    this.render();
  }

  clearToolActivities(): void {
    if (this.currentToolActivities.size === 0) return;
    this.currentToolActivities.clear();
    this.render();
  }

  /**
   * Update the panel with new todo items.
   * Called by ChatState.onTodosChanged callback when TodoWrite tool is used.
   * Passing null or empty array hides the panel.
   */
  updateTodos(todos: TodoItem[] | null): void {
    if (!this.root) return;
    this.currentTodos = todos;
    this.render();
    if (todos && todos.length > 0) {
      this.scrollToBottom();
    }
  }

  addBashOutput(info: PanelBashOutput): void {
    this.currentBashOutputs.set(info.id, info);
    while (this.currentBashOutputs.size > MAX_BASH_OUTPUTS) {
      const oldest = this.currentBashOutputs.keys().next().value;
      if (!oldest) break;
      this.currentBashOutputs.delete(oldest);
      this.bashEntryExpanded.delete(oldest);
    }
    this.bashScrollTick++;
    this.render();
    if (this.isBashExpanded) this.scrollToBottom();
  }

  updateBashOutput(id: string, updates: Partial<Omit<PanelBashOutput, 'id' | 'command'>>): void {
    const existing = this.currentBashOutputs.get(id);
    if (!existing) return;
    this.currentBashOutputs.set(id, { ...existing, ...updates });
    this.bashScrollTick++;
    this.render();
    if (this.isBashExpanded) this.scrollToBottom();
  }

  clearBashOutputs(): void {
    this.currentBashOutputs.clear();
    this.bashEntryExpanded.clear();
    this.render();
  }

  /** Collapses expandable sections without firing expansion callbacks. */
  collapse(): void {
    if (!this.isTodoExpanded && !this.isBashExpanded) return;
    this.isTodoExpanded = false;
    this.isBashExpanded = false;
    this.render();
  }

  /**
   * Destroy the panel.
   */
  destroy(): void {
    this.currentBashOutputs.clear();
    this.bashEntryExpanded.clear();
    this.currentToolActivities.clear();
    this.unmountHost();
    this.containerEl = null;
    this.currentTodos = null;
    this.isTodoExpanded = false;
    this.isBashExpanded = true;
    this.bashScrollTick = 0;
  }

  private mountHost(): void {
    if (!this.containerEl) return;
    this.hostEl = this.containerEl.createDiv({ cls: 'claudian-status-panel-host' });
    this.root = createPreactRoot(this.hostEl);
  }

  private unmountHost(): void {
    this.root?.unmount();
    this.root = null;
    this.hostEl?.remove();
    this.hostEl = null;
  }

  private scrollToBottom(): void {
    if (this.containerEl) {
      this.containerEl.scrollTop = this.containerEl.scrollHeight;
    }
  }

  private readonly handleToggleTodos = (): void => {
    this.isTodoExpanded = !this.isTodoExpanded;
    this.render();
    this.scrollToBottom();
    this.callbacks?.onExpandedChange?.(this.isTodoExpanded);
  };

  private readonly handleToggleBashSection = (): void => {
    this.isBashExpanded = !this.isBashExpanded;
    this.render();
    this.callbacks?.onExpandedChange?.(this.isBashExpanded);
  };

  private readonly handleToggleBashEntry = (id: string): void => {
    const current = this.bashEntryExpanded.get(id) ?? true;
    this.bashEntryExpanded.set(id, !current);
    this.render();
  };

  private readonly handleCopyLatestBashOutput = (sourceEl: HTMLElement | null): void => {
    void this.copyLatestBashOutput(sourceEl);
  };

  private async copyLatestBashOutput(sourceEl: HTMLElement | null): Promise<void> {
    const latest = Array.from(this.currentBashOutputs.values()).at(-1);
    if (!latest) return;

    const output = latest.output?.trim() || (latest.status === 'running' ? t('chat.bangBash.running') : '');
    const text = output ? `$ ${latest.command}\n${output}` : `$ ${latest.command}`;
    try {
      const clipboard = sourceEl?.ownerDocument.defaultView?.navigator.clipboard
        ?? this.hostEl?.ownerDocument.defaultView?.navigator.clipboard
        ?? navigator.clipboard;
      await clipboard.writeText(text);
    } catch {
      new Notice(t('chat.bangBash.copyFailed'));
    }
  }

  private render(): void {
    if (!this.root) return;
    const activities = Array.from(this.currentToolActivities.values());
    const latestActivity = activities.at(-1) ?? null;

    this.root.render(h(StatusPanelView, {
      latestActivity,
      activityCount: activities.length,
      canOpenSubagent: Boolean(this.openSubagentTranscriptHandler),
      onOpenSubagentTranscript: this.openSubagentTranscriptHandler ?? undefined,
      bashOutputs: Array.from(this.currentBashOutputs.values()),
      isBashExpanded: this.isBashExpanded,
      bashEntryExpanded: new Map(this.bashEntryExpanded),
      bashScrollTick: this.bashScrollTick,
      onToggleBashSection: this.handleToggleBashSection,
      onToggleBashEntry: this.handleToggleBashEntry,
      onCopyLatestBashOutput: this.handleCopyLatestBashOutput,
      onClearBashOutputs: () => this.clearBashOutputs(),
      todos: this.currentTodos ?? [],
      isTodoExpanded: this.isTodoExpanded,
      onToggleTodos: this.handleToggleTodos,
    }));
  }
}
