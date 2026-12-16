import type { TFile } from 'obsidian';
import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';
import { isImeKeyEvent } from '@/utils/keyboard';

import { buildExternalContextDisplayEntries } from '../../utils/externalContext';
import { type ExternalContextFile, externalContextScanner } from '../../utils/externalContextScanner';
import { extractMcpMentions } from '../../utils/mcp';
import { positionFixedPanel } from '../components/positionFixedPanel';
import { SelectableDropdown } from '../components/SelectableDropdown';
import { appendMcpIcon } from '../icons';
import { formatVaultFileMention } from './formatMention';
import {
  type AgentMentionProvider,
  type FolderMentionItem,
  type MentionItem,
} from './types';

// Obsidian mutates TFile objects on rename. Share only validated search strings across pickers.
const fileSearchKeys = new WeakMap<readonly TFile[], Array<{
  name: string;
  path: string;
  lowerName: string;
  lowerPath: string;
}>>();

export type { AgentMentionProvider };

export interface MentionDropdownOptions {
  fixed?: boolean;
}

export interface MentionDropdownCallbacks {
  onMcpMentionChange?: (servers: Set<string>) => void;
  onAgentMentionSelect?: (agentId: string) => void;
  getMentionedMcpServers: () => Set<string>;
  setMentionedMcpServers: (mentions: Set<string>) => boolean;
  addMentionedMcpServer: (name: string) => void;
  getExternalContexts: () => string[];
  getCachedVaultFolders: () => Array<Pick<FolderMentionItem, 'name' | 'path'>>;
  getCachedVaultFiles: () => TFile[];
  getFolderRecencies?: () => ReadonlyMap<string, number>;
}

export interface McpMentionProvider {
  ensureLoaded?: () => Promise<void>;
  getContextSavingServers: () => Array<{ name: string }>;
  isLoaded?: () => boolean;
}

export class MentionDropdownController {
  private containerEl: HTMLElement;
  private inputEl: ComposerInputElement | HTMLInputElement;
  private callbacks: MentionDropdownCallbacks;
  private dropdown: SelectableDropdown<MentionItem>;
  private mentionStartIndex = -1;
  private selectedMentionIndex = 0;
  private readonly folderSearchKeys: Array<{
    name: string;
    rawPath: string;
    path: string;
    lowerName: string;
    lowerPath: string;
  }> = [];
  private filteredMentionItems: MentionItem[] = [];
  private filteredContextFiles: ExternalContextFile[] = [];
  private activeContextFilter: { folderName: string; contextRoot: string } | null = null;
  private activeAgentFilter = false;
  private mcpManager: McpMentionProvider | null = null;
  private mcpLoadPromise: Promise<void> | null = null;
  private loadedMcpServices = new WeakSet<object>();
  private agentService: AgentMentionProvider | null = null;
  private agentLoadPromise: Promise<void> | null = null;
  private loadedAgentServices = new WeakSet<object>();
  private activeMentionSearchText: string | null = null;
  private fixed: boolean;
  private debounceTimer: number | null = null;
  /** Trigger the user dismissed with Escape, retained while they keep typing it. */
  private dismissedMention: { atIndex: number; text: string } | null = null;
  /** Last unmatched spaced query at its trigger; growing it cannot start matching a name. */
  private rejectedSpacedQuery: { atIndex: number; text: string } | null = null;
  private destroyed = false;
  private composing = false;
  private readonly compositionStartHandler = () => {
    this.composing = true;
    this.hide();
  };
  private readonly compositionEndHandler = () => {
    this.composing = false;
    this.handleInputChange();
  };

  constructor(
    containerEl: HTMLElement,
    inputEl: ComposerInputElement | HTMLInputElement,
    callbacks: MentionDropdownCallbacks,
    options: MentionDropdownOptions = {}
  ) {
    this.containerEl = containerEl;
    this.inputEl = inputEl;
    this.callbacks = callbacks;
    this.fixed = options.fixed ?? false;
    this.inputEl.addEventListener('compositionstart', this.compositionStartHandler);
    this.inputEl.addEventListener('compositionend', this.compositionEndHandler);

    this.dropdown = new SelectableDropdown<MentionItem>(this.containerEl, {
      listClassName: 'claudian-mention-dropdown claudian-panel claudian-panel--popup',
      itemClassName: 'claudian-mention-item claudian-panel-option',
      emptyClassName: 'claudian-mention-empty claudian-panel-message',
      accessibility: { inputEl: this.inputEl, label: t('common.inputSuggestions') },
      fixed: this.fixed,
      fixedClassName: 'claudian-mention-dropdown-fixed claudian-panel--fixed',
    });
  }

  setMcpManager(manager: McpMentionProvider | null): void {
    this.mcpManager = manager;
    this.mcpLoadPromise = null;
  }

  setAgentService(service: AgentMentionProvider | null): void {
    if (this.agentService !== service && this.dropdown.isVisible()) {
      this.hide();
    }
    this.agentService = service;
    this.agentLoadPromise = null;
  }

  preScanExternalContexts(): void {
    const externalContexts = this.callbacks.getExternalContexts() || [];
    if (externalContexts.length === 0) return;

    window.setTimeout(() => {
      try {
        externalContextScanner.scanPaths(externalContexts);
      } catch {
        // Pre-scan is best-effort, ignore failures
      }
    }, 0);
  }

  isVisible(): boolean {
    return this.dropdown.isVisible();
  }

  hide(): void {
    this.clearDebounce();
    this.dropdown.hide();
    this.folderSearchKeys.length = 0;
    this.mentionStartIndex = -1;
    this.activeMentionSearchText = null;
  }

  containsElement(el: Node): boolean {
    return this.dropdown.getElement()?.contains(el) ?? false;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.activeMentionSearchText = null;
    this.mentionStartIndex = -1;
    this.agentLoadPromise = null;
    this.mcpLoadPromise = null;
    this.agentService = null;
    this.mcpManager = null;
    this.inputEl.removeEventListener('compositionstart', this.compositionStartHandler);
    this.inputEl.removeEventListener('compositionend', this.compositionEndHandler);
    this.folderSearchKeys.length = 0;
    this.dropdown.destroy();
  }

  updateMcpMentionsFromText(text: string): void {
    if (!this.mcpManager) return;

    const validNames = new Set(
      this.mcpManager.getContextSavingServers().map(s => s.name)
    );

    const newMentions = extractMcpMentions(text, validNames);
    const changed = this.callbacks.setMentionedMcpServers(newMentions);

    if (changed) {
      this.callbacks.onMcpMentionChange?.(newMentions);
    }
  }

  handleInputChange(): void {
    this.clearDebounce();
    if (this.destroyed || this.composing) return;
    const text = this.inputEl.value;
    if (this.dismissedMention && text[this.dismissedMention.atIndex] !== '@') {
      this.dismissedMention = null;
    }
    if (this.rejectedSpacedQuery && text[this.rejectedSpacedQuery.atIndex] !== '@') {
      this.rejectedSpacedQuery = null;
    }
    this.updateMcpMentionsFromText(text);

    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      this.refreshQuery(true);
    }, 0);
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
  }

  private refreshQuery(deferExternalScan = false): void {
    if (this.destroyed || this.composing) return;
    const text = this.inputEl.value;

    const cursorPos = this.inputEl.selectionStart || 0;
    const textBeforeCursor = text.substring(0, cursorPos);
    const lastAtIndex = textBeforeCursor.lastIndexOf('@');

    if (lastAtIndex === -1) {
      this.hide();
      return;
    }

    const charBeforeAt = lastAtIndex > 0 ? textBeforeCursor[lastAtIndex - 1] : ' ';
    if (!/\s/.test(charBeforeAt) && lastAtIndex !== 0) {
      this.hide();
      return;
    }

    const searchText = textBeforeCursor.substring(lastAtIndex + 1);
    if ((this.inputEl as ComposerInputElement).isChipRange?.(lastAtIndex, cursorPos)) {
      this.hide();
      return;
    }
    if (/[\r\n]/.test(searchText)) {
      this.hide();
      return;
    }
    this.mentionStartIndex = lastAtIndex;
    this.activeMentionSearchText = searchText;
    this.showMentionDropdown(searchText, deferExternalScan);
  }

  handleKeydown(e: KeyboardEvent): boolean {
    if (this.composing || isImeKeyEvent(e)) return false;
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    // Caret-only moves fire no input event; revalidate the trigger once the selection has moved.
    if (this.dropdown.isVisible()
      && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End')) {
      window.setTimeout(() => { if (!this.destroyed) this.refreshQuery(); }, 0);
    }
    if (e.shiftKey && (e.key === 'Tab' || e.key === 'Enter')) {
      this.hide();
      return false;
    }
    const pendingQuery = this.debounceTimer !== null;
    // Resolve the latest text before accepting a keyboard choice from older results.
    if (pendingQuery && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      this.clearDebounce();
      if (e.key !== 'Escape' || !this.dropdown.isVisible()) this.refreshQuery();
    }
    if (!this.dropdown.isVisible()) return false;

    if (['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown'].includes(e.key) && !this.hasCurrentQuery()) {
      this.hide();
      return false;
    }

    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && this.filteredMentionItems.length === 0) return false;
    if (e.key === 'Tab' && this.filteredMentionItems.length === 0) {
      this.hide();
      return false;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.dropdown.moveSelection(1);
      this.selectedMentionIndex = this.dropdown.getSelectedIndex();
      return true;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.dropdown.moveSelection(-1);
      this.selectedMentionIndex = this.dropdown.getSelectedIndex();
      return true;
    }
    // Check !e.isComposing for IME support (Chinese, Japanese, Korean, etc.)
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) {
      e.preventDefault();
      this.selectMentionItem();
      return true;
    }
    if (e.key === 'Escape' && !e.isComposing) {
      e.preventDefault();
      // If in secondary menu, return to first level instead of closing
      if (this.activeContextFilter || this.activeAgentFilter) {
        this.returnToFirstLevel();
        return true;
      }
      if (this.mentionStartIndex >= 0) {
        this.dismissedMention = { atIndex: this.mentionStartIndex, text: this.activeMentionSearchText ?? '' };
      }
      this.hide();
      return true;
    }

    return false;
  }

  private showMentionDropdown(searchText: string, deferExternalScan = false): void {
    if (this.destroyed) return;
    if (this.dismissedMention) {
      const dismissed = this.dismissedMention;
      if (this.mentionStartIndex === dismissed.atIndex && searchText.startsWith(dismissed.text)) {
        this.hide();
        return;
      }
      this.dismissedMention = null;
    }
    if (this.rejectedSpacedQuery) {
      const rejected = this.rejectedSpacedQuery;
      if (this.mentionStartIndex === rejected.atIndex && searchText.startsWith(rejected.text)) {
        this.hide();
        return;
      }
      this.rejectedSpacedQuery = null;
    }
    this.ensureAgentServiceLoaded();
    this.ensureMcpServiceLoaded();
    const searchLower = searchText.toLowerCase();
    this.filteredMentionItems = [];
    this.filteredContextFiles = [];

    const externalContexts = this.callbacks.getExternalContexts() || [];
    const contextEntries = buildExternalContextDisplayEntries(externalContexts);

    const isFilterSearch = searchText.includes('/');
    let fileSearchText = searchLower;

    if (isFilterSearch && searchLower.startsWith('agents/')) {
      this.activeAgentFilter = true;
      this.activeContextFilter = null;
      const agentSearchText = searchText.substring('agents/'.length).toLowerCase();

      if (this.agentService) {
        const matchingAgents = this.agentService.searchAgents(agentSearchText);
        for (const agent of matchingAgents) {
          this.filteredMentionItems.push({
            type: 'agent',
            id: agent.id,
            name: agent.name,
            description: agent.description,
            source: agent.source,
          });
        }
      }

      this.selectedMentionIndex = 0;
      this.renderMentionDropdown();
      return;
    }

    if (isFilterSearch) {
      const matchingContext = contextEntries
        .filter(entry => searchLower.startsWith(`${entry.displayNameLower}/`))
        .sort((a, b) => b.displayNameLower.length - a.displayNameLower.length)[0];

      if (matchingContext) {
        const prefixLength = matchingContext.displayName.length + 1;
        fileSearchText = searchText.substring(prefixLength).toLowerCase();
        this.activeContextFilter = {
          folderName: matchingContext.displayName,
          contextRoot: matchingContext.contextRoot,
        };
      } else {
        this.activeContextFilter = null;
      }
    }

    if (this.activeContextFilter && isFilterSearch) {
      if (deferExternalScan) {
        this.debounceTimer = window.setTimeout(() => {
          this.debounceTimer = null;
          this.refreshQuery();
        }, 100);
        return;
      }
      const contextFiles = externalContextScanner.scanPaths([this.activeContextFilter.contextRoot]);
      this.filteredContextFiles = contextFiles
        .filter(file => {
          const relativePath = file.relativePath.replace(/\\/g, '/');
          const pathLower = relativePath.toLowerCase();
          const nameLower = file.name.toLowerCase();
          return pathLower.includes(fileSearchText) || nameLower.includes(fileSearchText);
        })
        .sort((a, b) => {
          const aNameMatch = a.name.toLowerCase().startsWith(fileSearchText);
          const bNameMatch = b.name.toLowerCase().startsWith(fileSearchText);
          if (aNameMatch && !bNameMatch) return -1;
          if (!aNameMatch && bNameMatch) return 1;
          return b.mtime - a.mtime;
        });

      for (const file of this.filteredContextFiles) {
        const relativePath = file.relativePath.replace(/\\/g, '/');
        this.filteredMentionItems.push({
          type: 'context-file',
          name: relativePath,
          absolutePath: file.path,
          contextRoot: file.contextRoot,
          folderName: this.activeContextFilter.folderName,
        });
      }

      const firstVaultItemIndex = this.filteredMentionItems.length;
      const vaultItemCount = this.appendVaultItems(searchLower);

      if (this.hideIfNoResults()) {
        return;
      }

      if (this.filteredContextFiles.length === 0 && vaultItemCount > 0) {
        this.selectedMentionIndex = firstVaultItemIndex;
      } else {
        this.selectedMentionIndex = 0;
      }

      this.renderMentionDropdown();
      return;
    }

    this.activeContextFilter = null;
    this.activeAgentFilter = false;

    if (this.mcpManager) {
      const mcpServers = this.mcpManager.getContextSavingServers();

      for (const server of mcpServers) {
        if (server.name.toLowerCase().includes(searchLower)) {
          this.filteredMentionItems.push({
            type: 'mcp-server',
            name: server.name,
          });
        }
      }
    }

    if (this.agentService) {
      const hasAgents = this.agentService.searchAgents('').length > 0;
      if (hasAgents && 'agents'.includes(searchLower)) {
        this.filteredMentionItems.push({
          type: 'agent-folder',
          name: 'Agents',
        });
      }
    }

    if (contextEntries.length > 0) {
      const matchingFolders = new Set<string>();
      for (const entry of contextEntries) {
        if (entry.displayNameLower.includes(searchLower) && !matchingFolders.has(entry.displayName)) {
          matchingFolders.add(entry.displayName);
          this.filteredMentionItems.push({
            type: 'context-folder',
            name: entry.displayName,
            contextRoot: entry.contextRoot,
            folderName: entry.displayName,
          });
        }
      }
    }

    const firstVaultItemIndex = this.filteredMentionItems.length;
    const vaultItemCount = this.appendVaultItems(searchLower);

    if (this.hideIfNoResults()) {
      return;
    }

    this.selectedMentionIndex = vaultItemCount > 0 ? firstVaultItemIndex : 0;

    this.renderMentionDropdown();
  }

  private ensureAgentServiceLoaded(): void {
    const service = this.agentService;
    if (
      !service?.ensureLoaded
      || service.isLoaded?.() === true
      || this.loadedAgentServices.has(service)
      || this.agentLoadPromise
    ) {
      return;
    }

    const promise = service.ensureLoaded();
    this.agentLoadPromise = promise;
    void promise.then(() => {
      this.loadedAgentServices.add(service);
      if (
        !this.destroyed
        &&
        this.agentService === service
        && this.debounceTimer === null
        && this.activeMentionSearchText !== null
        && this.mentionStartIndex >= 0
      ) {
        this.showMentionDropdown(this.activeMentionSearchText);
      }
    }).catch(() => {
      // Keep cached agent entries available if a lazy scan fails.
    }).finally(() => {
      if (this.agentLoadPromise === promise) {
        this.agentLoadPromise = null;
      }
    });
  }

  private ensureMcpServiceLoaded(): void {
    const service = this.mcpManager;
    if (
      this.destroyed
      || !service?.ensureLoaded
      || service.isLoaded?.() === true
      || this.loadedMcpServices.has(service)
      || this.mcpLoadPromise
    ) {
      return;
    }

    const promise = service.ensureLoaded();
    this.mcpLoadPromise = promise;
    void promise.then(() => {
      this.loadedMcpServices.add(service);
      if (
        !this.destroyed
        && this.mcpManager === service
        && this.debounceTimer === null
        && this.activeMentionSearchText !== null
        && this.mentionStartIndex >= 0
      ) {
        this.showMentionDropdown(this.activeMentionSearchText);
      }
    }).catch(() => {
      // Keep cached MCP entries available if a lazy load fails.
    }).finally(() => {
      if (this.mcpLoadPromise === promise) {
        this.mcpLoadPromise = null;
      }
    });
  }

  private appendVaultItems(searchLower: string): number {
    type ScoredItem =
      | { type: 'folder'; name: string; path: string; startsWithQuery: boolean; mtime: number }
      | { type: 'file'; name: string; path: string; file: TFile; startsWithQuery: boolean; mtime: number };

    const compare = (a: ScoredItem, b: ScoredItem): number => {
      if (a.startsWithQuery !== b.startsWithQuery) return a.startsWithQuery ? -1 : 1;
      if (a.mtime !== b.mtime) return b.mtime - a.mtime;
      if (a.type !== b.type) return a.type === 'file' ? -1 : 1;
      return a.path.localeCompare(b.path);
    };

    const allFiles = this.callbacks.getCachedVaultFiles();

    // Derive folder mtime from the most recently modified file within each folder
    const fallbackRecencies = new Map<string, number>();
    const folderMtimeMap = this.callbacks.getFolderRecencies?.() ?? fallbackRecencies;
    if (!this.callbacks.getFolderRecencies) {
      for (const f of allFiles) {
        const parts = f.path.split('/');
        for (let i = 1; i < parts.length; i++) {
          const folderPath = parts.slice(0, i).join('/');
          const existing = fallbackRecencies.get(folderPath) ?? 0;
          if (f.stat.mtime > existing) {
            fallbackRecencies.set(folderPath, f.stat.mtime);
          }
        }
      }
    }

    // A candidate below the retained cutoff can never re-enter the top results.
    const retain = (items: ScoredItem[], item: ScoredItem, limit: number) => {
      if (items.length >= limit && compare(item, items[limit - 1]) >= 0) return;
      items.push(item);
      if (items.length === limit || items.length === limit * 2) {
        items.sort(compare);
        items.length = limit;
      }
    };

    const folderLimit = 50;
    const scoredFolders: ScoredItem[] = [];
    // Folder snapshots are copied per query. Reuse strings only while both source fields match.
    const folders = this.callbacks.getCachedVaultFolders();
    this.folderSearchKeys.length = folders.length;
    for (let i = 0; i < folders.length; i++) {
      const { name, path: rawPath } = folders[i];
      let keys = this.folderSearchKeys[i];
      if (!keys || keys.name !== name || keys.rawPath !== rawPath) {
        const path = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
        keys = { name, rawPath, path, lowerName: name.toLowerCase(), lowerPath: path.toLowerCase() };
        this.folderSearchKeys[i] = keys;
      }
      const { path, lowerName, lowerPath } = keys;
      if (!path || (!lowerName.includes(searchLower) && !lowerPath.includes(searchLower))) continue;
      retain(scoredFolders, {
        type: 'folder',
        name,
        path,
        startsWithQuery: lowerName.startsWith(searchLower),
        mtime: folderMtimeMap.get(path) ?? 0,
      }, folderLimit);
    }

    const fileLimit = 100;
    const scoredFiles: ScoredItem[] = [];
    let index = searchLower ? fileSearchKeys.get(allFiles) : undefined;
    if (searchLower && !index) {
      index = new Array(allFiles.length);
      fileSearchKeys.set(allFiles, index);
    }
    if (index && index.length > allFiles.length) index.length = allFiles.length;
    for (let i = 0; i < allFiles.length; i++) {
      const file = allFiles[i];
      const { name, path } = file;
      let startsWithQuery = true;
      if (index) {
        let keys = index[i];
        if (!keys || keys.name !== name || keys.path !== path) {
          keys = { name, path, lowerName: name.toLowerCase(), lowerPath: path.toLowerCase() };
          index[i] = keys;
        }
        if (!keys.lowerName.includes(searchLower) && !keys.lowerPath.includes(searchLower)) continue;
        startsWithQuery = keys.lowerName.startsWith(searchLower);
      }

      retain(scoredFiles, {
        type: 'file',
        name,
        path,
        file,
        startsWithQuery,
        mtime: file.stat.mtime,
      }, fileLimit);
    }
    const merged = [
      ...scoredFolders.sort(compare).slice(0, folderLimit),
      ...scoredFiles.sort(compare).slice(0, fileLimit),
    ].sort(compare);

    for (const item of merged) {
      if (item.type === 'folder') {
        this.filteredMentionItems.push({ type: 'folder', name: item.name, path: item.path });
      } else {
        this.filteredMentionItems.push({ type: 'file', name: item.name, path: item.path, file: item.file });
      }
    }

    return merged.length;
  }

  private hideIfNoResults(): boolean {
    if (this.filteredMentionItems.length > 0) return false;

    // A space can belong to a filename, but an unmatched phrase is ordinary prose.
    if (!/\s/.test(this.activeMentionSearchText ?? '')) return false;

    this.rejectedSpacedQuery = { atIndex: this.mentionStartIndex, text: this.activeMentionSearchText ?? '' };
    this.hide();
    return true;
  }

  private renderMentionDropdown(): void {
    this.dropdown.render({
      items: this.filteredMentionItems,
      selectedIndex: this.selectedMentionIndex,
      emptyText: t('common.mentionNoMatches'),
      getItemClass: (item) => {
        switch (item.type) {
          case 'mcp-server': return 'mcp-server';
          case 'folder': return 'vault-folder';
          case 'agent': return 'agent';
          case 'agent-folder': return 'agent-folder';
          case 'context-file': return 'context-file';
          case 'context-folder': return 'context-folder';
          default: return undefined;
        }
      },
      renderItem: (item, itemEl) => {
        const iconEl = itemEl.createSpan({ cls: 'claudian-mention-icon claudian-panel-icon', attr: { 'aria-hidden': 'true' } });
        switch (item.type) {
          case 'mcp-server':
            appendMcpIcon(iconEl);
            break;
          case 'agent':
          case 'agent-folder':
            setIcon(iconEl, 'bot');
            break;
          case 'context-file':
            setIcon(iconEl, 'file-text');
            break;
          case 'folder':
          case 'context-folder':
            setIcon(iconEl, 'folder');
            break;
          default:
            setIcon(iconEl, 'file-text');
        }

        const textEl = itemEl.createSpan({ cls: 'claudian-mention-text' });

        switch (item.type) {
          case 'mcp-server':
            textEl.createSpan({ cls: 'claudian-mention-name' }).setText(`@${item.name}`);
            textEl.createSpan({ cls: 'claudian-mention-desc' }).setText('MCP');
            break;
          case 'agent-folder':
            textEl.createSpan({
              cls: 'claudian-mention-name claudian-mention-name-agent-folder',
            }).setText(`@${item.name}/`);
            break;
          case 'agent': {
            // Show ID (which is namespaced for plugin agents) for consistency with inserted text
            textEl.createSpan({
              cls: 'claudian-mention-name claudian-mention-name-agent',
            }).setText(`@${item.id}`);
            if (item.description) {
              textEl.createSpan({ cls: 'claudian-mention-agent-desc' }).setText(item.description);
            }
            break;
          }
          case 'context-folder':
            textEl.createSpan({
              cls: 'claudian-mention-name claudian-mention-name-folder',
            }).setText(`@${item.name}/`);
            textEl.createSpan({ cls: 'claudian-mention-desc' }).setText(item.contextRoot);
            itemEl.setAttribute('title', item.contextRoot);
            break;
          case 'context-file': {
            const slash = item.name.lastIndexOf('/');
            textEl.createSpan({
              cls: 'claudian-mention-name claudian-mention-name-context',
            }).setText(`@${item.name.slice(slash + 1)}`);
            textEl.createSpan({ cls: 'claudian-mention-desc' }).setText(
              `${item.folderName}/${item.name.slice(0, slash + 1)}`,
            );
            itemEl.setAttribute('title', item.absolutePath);
            break;
          }
          case 'folder':
            textEl.createSpan({
              cls: 'claudian-mention-name claudian-mention-name-folder',
            }).setText(`@${item.name}/`);
            if (item.path !== item.name) {
              textEl.createSpan({ cls: 'claudian-mention-desc' }).setText(`${item.path}/`);
            }
            itemEl.setAttribute('title', `${item.path}/`);
            break;
          default: {
            const path = item.path || item.name;
            const slash = path.lastIndexOf('/');
            textEl.createSpan({ cls: 'claudian-mention-name' }).setText(`@${item.name}`);
            if (slash >= 0) {
              textEl.createSpan({ cls: 'claudian-mention-desc' }).setText(path.slice(0, slash + 1));
            }
            itemEl.setAttribute('title', path);
          }
        }

        const actionEl = itemEl.createSpan({ cls: 'claudian-mention-action' });
        actionEl.setAttribute('aria-hidden', 'true');
        if (item.type === 'context-folder' || item.type === 'agent-folder') {
          actionEl.addClass('claudian-mention-action--browse');
          setIcon(actionEl, 'chevron-right');
        } else {
          setIcon(actionEl, 'corner-down-left');
        }
      },
      onItemClick: (item, index, e) => {
        // A click can arrive before the debounced search catches up with typing.
        if (this.debounceTimer !== null) {
          e.stopPropagation();
          this.clearDebounce();
          this.refreshQuery();
          return;
        }
        if (!this.hasCurrentQuery()) {
          this.hide();
          return;
        }
        // Stop propagation for folder items to prevent document click handler
        // from hiding dropdown (since dropdown is re-rendered with new DOM)
        if (item.type === 'context-folder' || item.type === 'agent-folder') {
          e.stopPropagation();
        }
        this.selectedMentionIndex = index;
        this.selectMentionItem();
      },
      onItemHover: (_item, index) => {
        this.selectedMentionIndex = index;
      },
    });

    const panel = this.dropdown.getElement();
    if (this.fixed && panel) positionFixedPanel(this.inputEl, panel, panel);
  }

  private insertReplacement(beforeAt: string, replacement: string, afterCursor: string): void {
    const replace = (this.inputEl as ComposerInputElement).replaceText;
    // Leave existing whitespace untouched and place the caret after the first separator.
    const insertion = replacement.endsWith(' ') && /^[ \t]/.test(afterCursor) ? replacement.slice(0, -1) : replacement;
    if (replace) replace(beforeAt.length, this.inputEl.selectionStart ?? beforeAt.length, insertion);
    else this.inputEl.value = beforeAt + insertion + afterCursor;
    this.inputEl.selectionStart = this.inputEl.selectionEnd = beforeAt.length + replacement.length;
  }

  private returnToFirstLevel(): void {
    const text = this.inputEl.value;
    const beforeAt = text.substring(0, this.mentionStartIndex);
    const cursorPos = this.inputEl.selectionStart || 0;
    const afterCursor = text.substring(cursorPos);

    this.insertReplacement(beforeAt, '@', afterCursor);

    this.activeContextFilter = null;
    this.activeAgentFilter = false;

    this.activeMentionSearchText = '';
    this.showMentionDropdown('');
  }

  // A mouse selection or caret move can leave the menu open without an input event.
  private hasCurrentQuery(): boolean {
    const { value, selectionStart, selectionEnd } = this.inputEl;
    const start = this.mentionStartIndex;
    return start >= 0 && selectionStart !== null && selectionStart === selectionEnd
      && this.activeMentionSearchText !== null
      && value.slice(start, selectionStart) === `@${this.activeMentionSearchText}`;
  }

  private selectMentionItem(): void {
    if (this.filteredMentionItems.length === 0) return;

    const selectedIndex = this.dropdown.getSelectedIndex();
    this.selectedMentionIndex = selectedIndex;
    const selectedItem = this.filteredMentionItems[selectedIndex];
    if (!selectedItem) return;

    const text = this.inputEl.value;
    const beforeAt = text.substring(0, this.mentionStartIndex);
    const cursorPos = this.inputEl.selectionStart || 0;
    const afterCursor = text.substring(cursorPos);

    switch (selectedItem.type) {
      case 'mcp-server': {
        const replacement = `@${selectedItem.name} `;
        this.insertReplacement(beforeAt, replacement, afterCursor);
        this.callbacks.addMentionedMcpServer(selectedItem.name);
        this.callbacks.onMcpMentionChange?.(this.callbacks.getMentionedMcpServers());
        break;
      }
      case 'agent-folder':
        this.insertReplacement(beforeAt, '@Agents/', afterCursor);
        this.activeAgentFilter = true;
        this.activeMentionSearchText = 'Agents/';
        this.inputEl.focus();
        this.showMentionDropdown('Agents/');
        return;
      case 'agent': {
        const replacement = `@${selectedItem.id} (agent) `;
        this.insertReplacement(beforeAt, replacement, afterCursor);
        this.callbacks.onAgentMentionSelect?.(selectedItem.id);
        break;
      }
      case 'context-folder': {
        const replacement = `@${selectedItem.name}/`;
        this.insertReplacement(beforeAt, replacement, afterCursor);
        this.inputEl.focus();
        this.handleInputChange();
        return;
      }
      case 'context-file': {
        // Keep the resolvable mention in the input; send-time resolution maps it to the absolute path.
        const mentionPath = selectedItem.folderName
          ? `${selectedItem.folderName}/${selectedItem.name}`
          : selectedItem.name;
        this.insertReplacement(beforeAt, `@${mentionPath} `, afterCursor);
        break;
      }
      // Vault suggestions already carry vault-relative paths. Keep literal names such as R&amp;D.md.
      case 'folder': {
        this.insertReplacement(beforeAt, `@${selectedItem.path}/ `, afterCursor);
        break;
      }
      default: {
        const filePath = selectedItem.file?.path ?? selectedItem.path;
        this.insertReplacement(beforeAt, formatVaultFileMention(filePath), afterCursor);
        break;
      }
    }

    this.hide();
    this.inputEl.dispatchEvent(new Event('claudian:mention-inserted'));
    this.inputEl.focus();
  }
}
