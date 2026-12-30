import * as fs from 'fs';
import { type App, Notice } from 'obsidian';
import * as os from 'os';
import * as path from 'path';
import { createRef, h, type Ref } from 'preact';

import type { QuotaSource } from '@/core/providers/AccountQuota';

import type { McpServerManager } from '../../../core/mcp/McpServerManager';
import type {
  ProviderCapabilities,
  ProviderChatUIConfig,
  ProviderId,
  ProviderModeSelectorConfig,
  ProviderUIOption,
} from '../../../core/providers/types';
import type {
  StoredChatModelSelection,
  UsageInfo,
} from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { createPreactRoot, type PreactRoot } from '../../../shared/ui/PreactRoot';
import {
  cancelScheduledAnimationFrame,
  scheduleAnimationFrame,
  type ScheduledAnimationFrame,
} from '../../../utils/animationFrame';
import { filterValidPaths, findConflictingPath, getFolderName, isDuplicatePath, isValidDirectoryPath, validateDirectoryPath, validateFilePath } from '../../../utils/externalContext';
import { expandHomePath, normalizePathForFilesystem } from '../../../utils/path';
import { toggleServiceTier } from '../actions/toggleServiceTier';
import type { ComposerContextTray } from './ComposerContextTray';
import { ContextUsageMeterView, type UsageControls } from './ContextUsageMeterView';
import { ExternalContextSelectorView } from './ExternalContextSelectorView';
import { type InputToolbarSlot, InputToolbarView } from './InputToolbarView';
import { McpSessionModal } from './McpSessionModal';
import { type ModelControls, ModelSelectorView } from './ModelSelectorView';
import type { PermissionModeMenuOption } from './PermissionModeMenuView';
import type { WorkingContextFile } from './workingContextSummary';

interface ElectronOpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

interface ElectronRemoteApi {
  dialog: {
    showOpenDialog(options: { properties: string[]; title: string }): Promise<ElectronOpenDialogResult>;
  };
}

let nextPermissionModeMenuId = 0;

function runToolbarAction(action: () => Promise<void>, failureMessage: string): Promise<void> {
  return action().catch(() => {
    new Notice(failureMessage);
  });
}

function localizePathValidationError(error: string | undefined): string {
  switch (error) {
    case 'Path does not exist':
      return t('chat.composer.externalContextPathNotFound');
    case 'Permission denied':
      return t('chat.composer.externalContextPermissionDenied');
    case 'Path exists but is not a directory':
      return t('chat.composer.externalContextPathNotDirectory');
    case 'Path exists but is not a file':
      return t('chat.composer.externalContextPathNotFile');
    default: {
      const prefix = 'Cannot access path: ';
      if (error?.startsWith(prefix)) {
        return t('chat.composer.externalContextCannotAccessPath', { error: error.slice(prefix.length) });
      }
      return error ?? '';
    }
  }
}

export interface ToolbarSettings {
  model: string;
  thinkingBudget: string;
  effortLevel: string;
  serviceTier: string;
  permissionMode: string;
  [key: string]: unknown;
}

export interface ToolbarCallbacks {
  getQuotaSources?: () => QuotaSource[];
  reasoningReturnPoints?: Map<string, string>;
  isProviderBound?: () => boolean;
  getModelProvider?: () => { id: ProviderId; label: string };
  getFavoriteModels?: () => StoredChatModelSelection[];
  onFavoriteModelToggle?: (model: ProviderUIOption) => Promise<void>;
  onModelChange: (model: string, providerId?: ProviderId) => Promise<void>;
  onModeChange: (mode: string) => Promise<void>;
  onThinkingBudgetChange: (budget: string) => Promise<void>;
  onEffortLevelChange: (effort: string) => Promise<void>;
  onServiceTierChange: (serviceTier: string) => Promise<void>;
  onPermissionModeChange: (mode: string) => Promise<void>;
  onAddContext?: () => void;
  onAddPdf?: () => void;
  onExternalFilesSelected?: (paths: string[]) => void;
  onContextPathActivate?: (path: string) => void;
  onCloseContextActionsMenu?: () => void;
  getSettings: () => ToolbarSettings;
  getEnvironmentVariables?: () => string;
  getUIConfig: () => ProviderChatUIConfig;
  getCapabilities: () => ProviderCapabilities;
}

export interface PermissionModeMenuHandle {
  updateDisplay: () => void;
  setVisible: (visible: boolean) => void;
  canCycle?: () => boolean;
  cycleMode?: (onSelect?: (mode: string) => void) => boolean;
}

export class ModelSelector {
  private readonly root: PreactRoot;
  private readonly callbacks: ToolbarCallbacks;
  private readonly menuId = `claudian-model-menu-${++nextPermissionModeMenuId}`;

  constructor(parentEl: HTMLElement, callbacks: ToolbarCallbacks, private readonly controlsRef?: Ref<ModelControls | null>) {
    this.callbacks = callbacks;
    this.root = createPreactRoot(parentEl);
    this.updateDisplay();
  }

  destroy(): void {
    this.root.unmount();
  }

  updateDisplay(): void {
    const settings = this.callbacks.getSettings();
    const uiConfig = this.callbacks.getUIConfig();
    const models = uiConfig.getModelOptions({
      ...settings,
      environmentVariables: this.callbacks.getEnvironmentVariables?.(),
    });
    const provider = this.callbacks.getModelProvider?.();
    const currentProviderId = provider?.id ?? models.find(model => model.value === settings.model)?.providerId;
    const pickerModels = provider ? models.map(model => ({
      ...model,
      providerId: model.providerId ?? provider.id,
      group: model.group ?? provider.label,
    })) : models;
    const currentModel = settings.model;
    const displayModel = models.find(model => model.value === currentModel
      && (!currentProviderId || (model.providerId ?? currentProviderId) === currentProviderId));
    const displayModelLabel = displayModel?.label
      ?? (currentModel
        ? t('chat.modelPicker.modelUnavailable')
        : t('chat.modelPicker.chooseModel'));

    const adaptiveReasoning = uiConfig.isAdaptiveReasoningModel(currentModel, settings);
    const reasoningOptions = this.callbacks.getCapabilities().reasoningControl === 'none'
      ? []
      : uiConfig.getReasoningOptions(currentModel, settings);
    const reasoningValue = adaptiveReasoning ? settings.effortLevel : settings.thinkingBudget;
    const serviceTier = uiConfig.getServiceTierToggle?.(settings) ?? null;

    this.root.render(h(ModelSelectorView, {
      controlsRef: this.controlsRef,
      id: this.menuId,
      models: pickerModels,
      providerBound: this.callbacks.isProviderBound?.() ?? false,
      currentProviderId,
      favoriteModels: this.callbacks.getFavoriteModels?.() ?? [],
      onFavoriteToggle: this.callbacks.onFavoriteModelToggle ? model => runToolbarAction(async () => {
        try {
          await this.callbacks.onFavoriteModelToggle?.(model);
        } finally {
          this.updateDisplay();
        }
      }, t('chat.modelPicker.favoriteUpdateFailed')) : undefined,
      currentModel,
      displayModelLabel,
      providerIcon: displayModel?.providerIcon ?? uiConfig.getProviderIcon?.() ?? undefined,
      modelTitle: displayModel ? '' : t('chat.modelPicker.chooseModelTitle'),
      reasoningReturnPoints: this.callbacks.reasoningReturnPoints,
      reasoningOptions,
      reasoningValue,
      reasoningDefaultValue: uiConfig.getDefaultReasoningValue(currentModel, settings),
      reasoningLabel: adaptiveReasoning
        ? t('chat.modelPicker.effort')
        : t('chat.modelPicker.thinkingBudget'),
      serviceTier,
      onModelChange: model => runToolbarAction(async () => {
        await this.callbacks.onModelChange(model.value, model.providerId);
        this.updateDisplay();
      }, t('chat.modelPicker.modelChangeFailed')),
      onReasoningChange: value => runToolbarAction(async () => {
        try {
          if (adaptiveReasoning) await this.callbacks.onEffortLevelChange(value);
          else await this.callbacks.onThinkingBudgetChange(value);
        } finally {
          this.updateDisplay();
        }
      }, t('chat.modelPicker.reasoningChangeFailed')),
      onServiceTierChange: serviceTierValue => runToolbarAction(async () => {
        await this.callbacks.onServiceTierChange(serviceTierValue);
        this.updateDisplay();
      }, t('chat.modelPicker.serviceTierChangeFailed')),
    }));
  }

  renderOptions(): void {
    this.updateDisplay();
  }
}

export class ModeSelector {
  private container: HTMLElement;
  private labelEl: HTMLElement | null = null;
  private toggleEl: HTMLButtonElement | null = null;
  private callbacks: ToolbarCallbacks;

  constructor(parentEl: HTMLElement, callbacks: ToolbarCallbacks) {
    this.callbacks = callbacks;
    this.container = parentEl.createDiv({ cls: 'claudian-mode-selector' });
    this.render();
  }

  private getSelectorConfig(): ProviderModeSelectorConfig | null {
    return this.callbacks.getUIConfig().getModeSelector?.(this.callbacks.getSettings()) ?? null;
  }

  private render() {
    this.container.empty();

    this.labelEl = this.container.createSpan({ cls: 'claudian-mode-label' });
    this.toggleEl = this.container.createEl('button', {
      cls: 'claudian-toggle-switch',
      attr: { type: 'button', role: 'switch', 'aria-checked': 'false' },
    });

    this.toggleEl.addEventListener('click', () => {
      void runToolbarAction(() => this.toggle(), t('chat.composer.modeChangeFailed'));
    });

    this.updateDisplay();
  }

  /** Resolves the active/inactive option pair for a two-option toggle. */
  private resolveOptionPair(
    selectorConfig: ProviderModeSelectorConfig,
  ): { active: ProviderUIOption; inactive: ProviderUIOption } {
    const [first, second] = selectorConfig.options;
    const active = selectorConfig.activeValue
      ? selectorConfig.options.find((option) => option.value === selectorConfig.activeValue) ?? second
      : second;
    const inactive = active.value === first.value ? second : first;
    return { active, inactive };
  }

  updateDisplay() {
    if (!this.toggleEl || !this.labelEl) {
      return;
    }

    const selectorConfig = this.getSelectorConfig();
    if (!selectorConfig || selectorConfig.options.length !== 2) {
      this.container.addClass('claudian-hidden');
      return;
    }

    this.container.removeClass('claudian-hidden');
    const { active, inactive } = this.resolveOptionPair(selectorConfig);
    const currentOption = selectorConfig.options.find((option) => option.value === selectorConfig.value)
      ?? selectorConfig.options[0];
    const isActive = currentOption.value === active.value;

    this.labelEl.setText(currentOption.label || selectorConfig.label);
    this.labelEl.toggleClass('active', isActive);
    this.toggleEl.setAttribute('aria-checked', String(isActive));
    this.toggleEl.setAttribute('aria-label', selectorConfig.label || currentOption.label);
    if (isActive) {
      this.toggleEl.addClass('active');
    } else {
      this.toggleEl.removeClass('active');
    }

    const titleParts = [`${inactive.label} <-> ${active.label}`];
    if (currentOption.description) {
      titleParts.push(currentOption.description);
    }
    this.container.setAttribute('title', titleParts.join('\n'));
  }

  renderOptions() {
    this.updateDisplay();
  }

  private async toggle() {
    const selectorConfig = this.getSelectorConfig();
    if (!selectorConfig || selectorConfig.options.length !== 2) {
      return;
    }

    const { active, inactive } = this.resolveOptionPair(selectorConfig);
    const nextValue = selectorConfig.value === active.value ? inactive.value : active.value;
    await this.callbacks.onModeChange(nextValue);
    this.updateDisplay();
  }
}

export class ThinkingBudgetSelector {
  private disposed = false;

  constructor(
    _parentEl: HTMLElement,
    _callbacks: ToolbarCallbacks,
    private readonly modelSelector?: ModelSelector,
  ) {}

  destroy(): void {
    this.disposed = true;
  }

  updateDisplay(): void {
    if (!this.disposed) this.modelSelector?.updateDisplay();
  }
}

export class ServiceTierToggle {
  private disposed = false;

  constructor(
    _parentEl: HTMLElement,
    private readonly callbacks: ToolbarCallbacks,
    private readonly modelSelector?: ModelSelector,
  ) {}

  updateDisplay(): void {
    if (!this.disposed) this.modelSelector?.updateDisplay();
  }

  async toggle(): Promise<boolean> {
    const toggled = await toggleServiceTier(this.callbacks);
    if (toggled) this.updateDisplay();
    return toggled;
  }
}

export type AddExternalContextResult =
  | { success: true; normalizedPath: string }
  | { success: false; error: string };

export class ExternalContextSelector {
  private readonly root: PreactRoot;
  private dropdownOpen = false;
  private callbacks: ToolbarCallbacks;
  private contextTray: ComposerContextTray | null = null;
  /**
   * Current external context paths. May contain:
   * - Persistent paths only (new sessions via clearExternalContexts)
   * - Restored session paths (loaded sessions via setExternalContexts)
   * - Mixed paths during active sessions
   */
  private externalContextPaths: string[] = [];
  /** Paths that persist across all sessions (stored in settings). */
  private persistentPaths: Set<string> = new Set();
  private onChangeCallback: ((paths: string[]) => void) | null = null;
  private onPersistenceChangeCallback: ((paths: string[]) => void) | null = null;

  constructor(
    parentEl: HTMLElement,
    callbacks: ToolbarCallbacks,
  ) {
    this.callbacks = callbacks;
    this.root = createPreactRoot(parentEl);
    this.render();
  }

  setOnChange(callback: (paths: string[]) => void): void {
    this.onChangeCallback = callback;
  }

  setOnPersistenceChange(callback: (paths: string[]) => void): void {
    this.onPersistenceChangeCallback = callback;
  }

  getExternalContexts(): string[] {
    return [...this.externalContextPaths];
  }

  setContextTray(contextTray: ComposerContextTray): void {
    if (this.contextTray && this.contextTray !== contextTray) {
      this.contextTray.clearItems('external-contexts');
    }
    this.contextTray = contextTray;
    this.renderContextTrayItems();
  }

  getPersistentPaths(): string[] {
    return [...this.persistentPaths];
  }

  setPersistentPaths(paths: string[]): void {
    // Validate paths - remove non-existent directories
    const validPaths = filterValidPaths(paths);
    const invalidPaths = paths.filter(p => !validPaths.includes(p));

    this.persistentPaths = new Set(validPaths);
    // Merge persistent paths into external context paths
    this.mergePersistentPaths();
    this.updateDisplay();

    // If invalid paths were removed, notify user and save updated list
    if (invalidPaths.length > 0) {
      const pathNames = invalidPaths.map(p => this.shortenPath(p)).join(', ');
      new Notice(t('chat.composer.externalContextInvalidPathsRemoved', {
        count: invalidPaths.length,
        paths: pathNames,
      }), 5000);
      this.onPersistenceChangeCallback?.([...this.persistentPaths]);
    }
  }

  togglePersistence(path: string): void {
    if (this.persistentPaths.has(path)) {
      this.persistentPaths.delete(path);
    } else {
      // Validate path still exists before persisting
      if (!isValidDirectoryPath(path)) {
        new Notice(t('chat.composer.externalContextCannotPersist', { path: this.shortenPath(path) }), 4000);
        return;
      }
      this.persistentPaths.add(path);
    }
    this.onPersistenceChangeCallback?.([...this.persistentPaths]);
    this.render();
  }

  private mergePersistentPaths(): void {
    const pathSet = new Set(this.externalContextPaths);
    for (const path of this.persistentPaths) {
      pathSet.add(path);
    }
    this.externalContextPaths = [...pathSet];
  }

  /**
   * Restore exact external context paths from a saved conversation.
   * Does NOT merge with persistent paths - preserves the session's historical state.
   * Use clearExternalContexts() for new sessions to start with current persistent paths.
   */
  setExternalContexts(paths: string[]): void {
    this.externalContextPaths = [...paths];
    this.updateDisplay();
  }

  /**
   * Remove a path from external contexts (and persistent paths if applicable).
   * Exposed for testing the remove button behavior.
   */
  removePath(pathStr: string): void {
    this.externalContextPaths = this.externalContextPaths.filter(p => p !== pathStr);
    // Also remove from persistent paths if it was persistent
    if (this.persistentPaths.has(pathStr)) {
      this.persistentPaths.delete(pathStr);
      this.onPersistenceChangeCallback?.([...this.persistentPaths]);
    }
    this.onChangeCallback?.(this.externalContextPaths);
    this.updateDisplay();
  }

  /**
   * Add an external context path programmatically (e.g., from /add-dir command).
   * Validates the path and handles duplicates/conflicts.
   * @param pathInput - Path string (supports ~/ expansion)
   * @returns Result with success status and normalized path, or error message on failure
   */
  addExternalContext(pathInput: string): AddExternalContextResult {
    const trimmed = pathInput?.trim();
    if (!trimmed) {
      return { success: false, error: t('chat.composer.externalContextNoPath') };
    }

    // Strip surrounding quotes if present (e.g., "/path/with spaces")
    let cleanPath = trimmed;
    if ((cleanPath.startsWith('"') && cleanPath.endsWith('"')) ||
        (cleanPath.startsWith("'") && cleanPath.endsWith("'"))) {
      cleanPath = cleanPath.slice(1, -1);
    }

    // Expand home directory and normalize path
    const expandedPath = expandHomePath(cleanPath);
    const normalizedPath = normalizePathForFilesystem(expandedPath);

    if (!path.isAbsolute(normalizedPath)) {
      return { success: false, error: t('chat.composer.externalContextPathMustBeAbsolute') };
    }

    // Validate path exists and is a directory with specific error messages
    const validation = validateDirectoryPath(normalizedPath);
    if (!validation.valid) {
      return {
        success: false,
        error: t('chat.composer.externalContextPathValidation', {
          reason: localizePathValidationError(validation.error),
          path: pathInput,
        }),
      };
    }

    // Check for duplicate (normalized comparison for cross-platform support)
    if (isDuplicatePath(normalizedPath, this.externalContextPaths)) {
      return { success: false, error: t('chat.composer.externalContextAlreadyAdded') };
    }

    // Check for nested/overlapping paths
    const conflict = findConflictingPath(normalizedPath, this.externalContextPaths);
    if (conflict) {
      return { success: false, error: this.formatConflictMessage(normalizedPath, conflict) };
    }

    // Add the path
    this.externalContextPaths = [...this.externalContextPaths, normalizedPath];
    this.onChangeCallback?.(this.externalContextPaths);
    this.updateDisplay();

    return { success: true, normalizedPath };
  }

  /**
   * Clear session-only external context paths (call on new conversation).
   * Uses persistent paths from settings if provided, otherwise falls back to local cache.
   * Validates paths before using them (silently filters invalid during session init).
   */
  clearExternalContexts(persistentPathsFromSettings?: string[]): void {
    // Use settings value if provided (most up-to-date), otherwise use local cache
    if (persistentPathsFromSettings) {
      // Validate paths - silently filter during session initialization (not user action)
      const validPaths = filterValidPaths(persistentPathsFromSettings);
      this.persistentPaths = new Set(validPaths);
    }
    this.externalContextPaths = [...this.persistentPaths];
    this.updateDisplay();
  }

  closeDropdown(): void {
    this.setDropdownOpen(false);
  }

  private setDropdownOpen(open: boolean): void {
    this.dropdownOpen = open && this.externalContextPaths.length > 0;
    this.render();
  }

  private async openContextPicker() {
    try {
      // Access Electron's dialog through remote
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron remote is exposed only at runtime in Obsidian's renderer.
      const { remote } = require('electron') as { remote?: ElectronRemoteApi };
      if (!remote) {
        throw new Error('Electron remote API is unavailable');
      }
      const result = await remote.dialog.showOpenDialog({
        properties: ['openFile', 'openDirectory', 'multiSelections'],
        title: t('chat.composer.externalContextPickerTitle'),
      });

      if (!result.canceled && result.filePaths.length > 0) {
        const selectedFiles = new Set<string>();
        for (const selectedPath of result.filePaths) {
          const normalizedPath = normalizePathForFilesystem(selectedPath);
          try {
            const stats = fs.statSync(normalizedPath);
            if (stats.isDirectory()) {
              const added = this.addExternalContext(normalizedPath);
              if (!added.success) new Notice(added.error, 5000);
            } else if (stats.isFile()) {
              const validation = validateFilePath(normalizedPath);
              if (validation.valid) selectedFiles.add(normalizedPath);
              else new Notice(t('chat.composer.externalContextPathValidation', {
                reason: localizePathValidationError(validation.error),
                path: selectedPath,
              }), 5000);
            } else {
              new Notice(t('chat.composer.externalContextSelectedPathNotFileOrFolder', { path: selectedPath }), 5000);
            }
          } catch {
            new Notice(t('chat.composer.externalContextCannotAccessSelectedPath', { path: selectedPath }), 5000);
          }
        }
        if (selectedFiles.size > 0) {
          this.callbacks.onExternalFilesSelected?.([...selectedFiles]);
        }
      }
    } catch {
      new Notice(t('chat.composer.externalContextOpenPickerFailed'), 5000);
    }
  }

  /** Formats a conflict error message for display. */
  private formatConflictMessage(newPath: string, conflict: { path: string; type: 'parent' | 'child' }): string {
    const shortNew = this.shortenPath(newPath);
    const shortExisting = this.shortenPath(conflict.path);
    return conflict.type === 'parent'
      ? t('chat.composer.externalContextNestedPath', { path: shortNew, existing: shortExisting })
      : t('chat.composer.externalContextContainsExistingPath', { path: shortNew, existing: shortExisting });
  }

  destroy(): void {
    this.contextTray?.clearItems('external-contexts');
    this.contextTray = null;
    this.root.unmount();
  }

  /** Shorten path for display (replace home dir with ~) */
  private shortenPath(fullPath: string): string {
    try {
      const homeDir = os.homedir();
      const normalize = (value: string) => value.replace(/\\/g, '/');
      const normalizedFull = normalize(fullPath);
      const normalizedHome = normalize(homeDir);
      const compareFull = process.platform === 'win32'
        ? normalizedFull.toLowerCase()
        : normalizedFull;
      const compareHome = process.platform === 'win32'
        ? normalizedHome.toLowerCase()
        : normalizedHome;
      if (compareFull === compareHome) return '~';
      const homePrefix = compareHome.endsWith('/') ? compareHome : `${compareHome}/`;
      if (compareFull.startsWith(homePrefix)) {
        const remainder = normalizedFull.slice(normalizedHome.length).replace(/^\/+/, '');
        return `~/${remainder}`;
      }
    } catch {
      // Fall through to return full path
    }
    return fullPath;
  }

  updateDisplay() {
    if (this.externalContextPaths.length === 0) this.dropdownOpen = false;
    this.render();
  }

  refreshLocale(): void {
    this.render();
  }

  private render(): void {
    this.renderContextTrayItems();
    const entries = this.externalContextPaths.map((contextPath) => {
      const normalizedPath = contextPath.replace(/\\/g, '/').replace(/\/+$/, '');
      return {
        path: contextPath,
        name: getFolderName(contextPath),
        parentPath: this.shortenPath(path.dirname(normalizedPath)),
        persistent: this.persistentPaths.has(contextPath),
      };
    });
    this.root.render(h(ExternalContextSelectorView, {
      addFilesAndFoldersLabel: t('chat.composer.externalFilesAndFolders'),
      manageLabel: t('chat.composer.manageExternalFolders'),
      managerTitle: t('chat.composer.externalContextManagerTitle'),
      managerDescription: t('chat.composer.externalContextManagerDescription'),
      entries,
      managerOpen: this.dropdownOpen,
      acrossSessionsLabel: t('chat.composer.externalContextAcrossSessions'),
      thisConversationLabel: t('chat.composer.externalContextThisConversation'),
      persistLabel: t('chat.composer.persistExternalFolder'),
      sessionOnlyLabel: t('chat.composer.makeExternalFolderSessionOnly'),
      removeLabel: t('chat.composer.removeExternalFolder'),
      emptyLabel: t('chat.composer.externalContextNoFolders'),
      onPickFilesAndFolders: () => {
        this.setDropdownOpen(false);
        this.callbacks.onCloseContextActionsMenu?.();
        void this.openContextPicker();
      },
      onToggleManager: () => this.setDropdownOpen(!this.dropdownOpen),
      onTogglePersistence: (contextPath: string) => this.togglePersistence(contextPath),
      onRemove: (contextPath: string) => this.removePath(contextPath),
    }));
  }

  private renderContextTrayItems(): void {
    if (!this.contextTray) return;
    this.contextTray.setItems('external-contexts', this.externalContextPaths.map((contextPath) => {
      const label = getFolderName(contextPath);
      return {
        id: contextPath,
        kind: 'folder' as const,
        label,
        icon: 'folder',
        title: contextPath,
        ariaLabel: `${t('chat.composer.externalContextManagerTitle')}: ${label}`,
        removeLabel: t('chat.composer.removeExternalFolder'),
        onActivate: () => this.callbacks.onContextPathActivate?.(contextPath),
        onRemove: () => this.removePath(contextPath),
      };
    }));
  }
}

/** Owns the optional session picker and the current conversation's MCP selections. */
export class McpServerSelector {
  private mcpManager: McpServerManager | null = null;
  private enabledServers = new Set<string>();
  private onChangeCallback: ((enabled: Set<string>) => void) | null = null;
  private destroyed = false;
  private modal: McpSessionModal | null = null;

  destroy(): void {
    this.destroyed = true;
    this.closeModal();
  }

  setMcpManager(manager: McpServerManager | null): void {
    if (manager !== this.mcpManager) this.closeModal();
    this.mcpManager = manager;
    if (!manager && this.enabledServers.size > 0) {
      this.enabledServers.clear();
      this.onChangeCallback?.(this.enabledServers);
    }
    this.pruneEnabledServers();
    if (!manager || manager.isLoaded?.() !== false) return;
    const load = manager.ensureLoaded?.();
    if (load === undefined) return;
    void load.then(() => {
      if (!this.destroyed && this.mcpManager === manager) this.pruneEnabledServers();
    }).catch(() => {
      // Keep persisted selections when configuration loading fails.
    });
  }

  canOpen(): boolean {
    return !this.destroyed && this.mcpManager !== null;
  }

  open(app: App, onSelectionChanged?: (enabled: Set<string>) => void): void {
    const manager = this.mcpManager;
    if (this.destroyed || !manager) return;
    this.closeModal();
    this.modal = new McpSessionModal(
      app,
      manager,
      () => !this.destroyed && this.mcpManager === manager,
      name => this.enabledServers.has(name),
      (name, selected) => {
        if (selected) this.enabledServers.add(name);
        else this.enabledServers.delete(name);
        const enabled = this.getEnabledServers();
        this.onChangeCallback?.(enabled);
        onSelectionChanged?.(enabled);
      },
    );
    this.modal.open();
  }

  setOnChange(callback: (enabled: Set<string>) => void): void {
    this.onChangeCallback = callback;
  }

  getEnabledServers(): Set<string> {
    this.pruneEnabledServers();
    return new Set(this.enabledServers);
  }

  addMentionedServers(names: Set<string>): void {
    for (const name of names) this.enabledServers.add(name);
    this.pruneEnabledServers();
  }

  clearEnabled(): void {
    this.closeModal();
    this.enabledServers.clear();
  }

  setEnabledServers(names: string[]): void {
    this.closeModal();
    this.enabledServers = new Set(names);
    this.pruneEnabledServers();
  }

  closeModal(): void {
    this.modal?.close();
    this.modal = null;
  }

  private pruneEnabledServers(): void {
    if (!this.mcpManager || this.mcpManager.isLoaded?.() === false) return;
    const activeNames = new Set(this.mcpManager.getServers().filter(server => server.enabled).map(server => server.name));
    let changed = false;
    for (const name of this.enabledServers) {
      if (!activeNames.has(name)) {
        this.enabledServers.delete(name);
        changed = true;
      }
    }
    if (changed) this.onChangeCallback?.(this.enabledServers);
  }
}

export class ContextUsageMeter {
  private readonly root: PreactRoot;
  private usage: UsageInfo | null = null;
  private visible = false;
  private files: WorkingContextFile[] = [];
  private lastFilesSignature = '';
  private onOpenFile: ((path: string) => void) | undefined;
  private onCompact: (() => void) | undefined;
  private compactDisabled = false;
  private destroyed = false;

  constructor(
    parentEl: HTMLElement,
    private readonly controlsRef?: Ref<UsageControls | null>,
    private readonly getQuotaSources?: ToolbarCallbacks['getQuotaSources'],
  ) {
    this.root = createPreactRoot(parentEl);
    this.render();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.render();
  }

  setWorkingContext(
    files: WorkingContextFile[],
    callbacks?: { onOpenFile?: (path: string) => void },
  ): void {
    const nextOnOpenFile = callbacks?.onOpenFile ?? this.onOpenFile;
    const signature = files.length === 0
      ? ''
      : files.map(file => `${file.path}:${file.kind}:${file.editCount}:${file.hasDiffStats}:${file.added}:${file.removed}`).join('|');
    if (signature === this.lastFilesSignature && nextOnOpenFile === this.onOpenFile) {
      return;
    }
    this.lastFilesSignature = signature;
    this.files = files;
    this.onOpenFile = nextOnOpenFile;
    this.render();
  }

  setCompactAction(onCompact?: () => void, disabled = false): void {
    if (this.onCompact === onCompact && this.compactDisabled === disabled) {
      return;
    }
    this.onCompact = onCompact;
    this.compactDisabled = disabled;
    this.render();
  }

  update(usage: UsageInfo | null): void {
    if (!usage || (usage.contextWindow <= 0 && !usage.contextPendingAfterCompaction)) {
      this.visible = false;
    } else {
      this.usage = usage;
      this.visible = true;
    }
    this.render();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.root.unmount();
  }

  private render(): void {
    if (!this.destroyed) {
      this.root.render(h(ContextUsageMeterView, {
        getQuotaSources: this.getQuotaSources,
        controlsRef: this.controlsRef,
        usage: this.usage,
        visible: this.visible,
        files: this.files,
        onOpenFile: this.onOpenFile,
        onCompact: this.onCompact,
        compactDisabled: this.compactDisabled,
      }));
    }
  }
}

const TOOLBAR_COMPACT_CLASS = 'claudian-input-toolbar--compact';
const ROW_CENTER_TOLERANCE = 1;

let nextContextActionsMenuId = 0;

export class ContextActionsMenu {
  private container: HTMLElement | null = null;
  private onChange: (() => void) | null = null;
  private isOpen = false;
  readonly id = `claudian-context-actions-${++nextContextActionsMenuId}`;

  private readonly handleDocumentClick = (event: MouseEvent): void => {
    if (this.container && !this.container.contains(event.target as Node)) {
      this.setOpen(false);
    }
  };

  private readonly handleDocumentKeydown = (event: KeyboardEvent): void => {
    if (!this.isOpen || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    this.setOpen(false, true);
  };

  attach(container: HTMLElement): void {
    this.container = container;
    const ownerDocument = container.ownerDocument;
    ownerDocument.addEventListener('click', this.handleDocumentClick, true);
    // Obsidian can stop Escape at the window before it reaches the document.
    ownerDocument.defaultView?.addEventListener('keydown', this.handleDocumentKeydown, true);
  }

  setOnChange(callback: () => void): void {
    this.onChange = callback;
  }

  get open(): boolean {
    return this.isOpen;
  }

  toggle(): void {
    this.setOpen(!this.isOpen);
  }

  close(): void {
    this.setOpen(false);
  }

  destroy(): void {
    const ownerDocument = this.container?.ownerDocument;
    ownerDocument?.removeEventListener('click', this.handleDocumentClick, true);
    ownerDocument?.defaultView?.removeEventListener('keydown', this.handleDocumentKeydown, true);
    this.onChange = null;
    this.setOpen(false);
    this.container = null;
  }

  private setOpen(open: boolean, restoreFocus = false): void {
    this.isOpen = open;
    this.container?.closest('.claudian-input-footer')?.classList.toggle('has-open-menu', open);
    this.onChange?.();
    if (open) {
      const menu = this.container?.querySelector<HTMLElement>('.claudian-context-actions-menu');
      const firstButton = menu?.querySelector<HTMLButtonElement>('button:not(:disabled)');
      (firstButton ?? menu)?.focus();
    } else if (restoreFocus) {
      this.container?.querySelector<HTMLButtonElement>('.claudian-context-actions-trigger')?.focus();
    }
  }
}

/** Hides optional labels only when the full toolbar would wrap. */
export class InputToolbarLayoutController {
  private resizeObserver: ResizeObserver | null = null;
  private mutationObserver: MutationObserver | null = null;
  private pendingLayout: ScheduledAnimationFrame | null = null;

  constructor(
    private readonly toolbarEl: HTMLElement,
    private readonly onLayout?: () => void,
  ) {
    this.observeLayoutChanges();
    this.scheduleLayout();
  }

  refreshLayout(): void {
    this.onLayout?.();
    this.toolbarEl.classList.remove(TOOLBAR_COMPACT_CLASS);
    this.toolbarEl.classList.toggle(TOOLBAR_COMPACT_CLASS, this.hasWrappedItems());
  }

  destroy(): void {
    if (this.pendingLayout !== null) {
      cancelScheduledAnimationFrame(this.pendingLayout);
      this.pendingLayout = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
  }

  private hasWrappedItems(): boolean {
    const items = Array.from(this.toolbarEl.children).flatMap((item) => (
      item.classList.contains('claudian-input-toolbar-group')
        ? Array.from(item.children)
        : [item]
    )).flatMap((item) => (
      item.classList.contains('claudian-input-toolbar-slot')
        ? Array.from(item.children)
        : [item]
    ));
    const rowCenters = items
      .map((item) => item.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0)
      .map((rect) => rect.top + rect.height / 2);
    const firstRowCenter = rowCenters[0];
    if (firstRowCenter === undefined) return false;

    return rowCenters.some((center) => Math.abs(center - firstRowCenter) > ROW_CENTER_TOLERANCE);
  }

  private scheduleLayout(): void {
    if (this.pendingLayout !== null) {
      cancelScheduledAnimationFrame(this.pendingLayout);
    }
    this.pendingLayout = scheduleAnimationFrame(() => {
      this.pendingLayout = null;
      this.refreshLayout();
    }, this.toolbarEl.ownerDocument.defaultView);
  }

  private observeLayoutChanges(): void {
    const ownerWindow = this.toolbarEl.ownerDocument.defaultView;
    const ResizeObserverConstructor = ownerWindow?.ResizeObserver;
    if (typeof ResizeObserverConstructor === 'function') {
      this.resizeObserver = new ResizeObserverConstructor(() => this.scheduleLayout());
      this.resizeObserver.observe(this.toolbarEl);
    }

    const MutationObserverConstructor = ownerWindow?.MutationObserver;
    if (typeof MutationObserverConstructor !== 'function') return;

    this.mutationObserver = new MutationObserverConstructor((mutations) => {
      const hasContentChange = mutations.some((mutation) => (
        mutation.type !== 'attributes'
        || mutation.target !== this.toolbarEl
        || mutation.attributeName !== 'class'
      ));
      if (hasContentChange) {
        this.scheduleLayout();
      }
    });
    this.mutationObserver.observe(this.toolbarEl, {
      attributes: true,
      attributeFilter: ['class'],
      characterData: true,
      childList: true,
      subtree: true,
    });
  }
}

export function createInputToolbar(
  parentEl: HTMLElement,
  callbacks: ToolbarCallbacks
): {
  modelSelector: ModelSelector;
  modeSelector: ModeSelector;
  thinkingBudgetSelector: ThinkingBudgetSelector;
  contextUsageMeter: ContextUsageMeter | null;
  layoutController: InputToolbarLayoutController;
  externalContextSelector: ExternalContextSelector;
  mcpServerSelector: McpServerSelector;
  permissionToggle: PermissionModeMenuHandle;
  serviceTierToggle: ServiceTierToggle;
  contextActionsMenu: ContextActionsMenu;
  refreshLocale: () => void;
  sendButtonSlot: HTMLElement;
  destroy: () => void;
} {
  const root: PreactRoot = createPreactRoot(parentEl);
  const contextActionsMenu = new ContextActionsMenu();
  const controls = createRef<ModelControls | null>();
  const usageControls = createRef<UsageControls | null>();
  const slots = new Map<InputToolbarSlot, HTMLElement>();
  const getSidebarWidth = () => (
    parentEl.closest<HTMLElement>('.oh-my-claudian-root:not(.claudian-zen-surface)')?.offsetWidth ?? 0
  );
  const isNarrow = () => {
    const width = getSidebarWidth();
    // A queued draft needs both Send and Stop. Give it room before clipping mode or model text.
    const actionsWidth = slots.get('send')?.offsetWidth ?? 0;
    return width > 0 && width < (actionsWidth > 40 ? 320 : 260);
  };
  const isCompactUsage = () => {
    const width = getSidebarWidth();
    return width > 0 && width < 380;
  };
  let narrow = isNarrow();
  let showUsageInMenu = isCompactUsage();
  const modeMenuId = `claudian-permission-mode-menu-${++nextPermissionModeMenuId}`;
  let externalContextSelector: ExternalContextSelector | null = null;
  let permissionModeMenuVisible = true;
  let permissionModeMenuOpen = false;
  let currentModeOptions: PermissionModeMenuOption[] = [];
  let currentSelectedMode = '';
  const selectPermissionMode = (mode: string): void => void runToolbarAction(async () => {
    currentSelectedMode = mode;
    try {
      await callbacks.onPermissionModeChange(mode);
    } finally {
      render();
    }
  }, t('chat.composer.permissionModeChangeFailed'));

  const render = (): void => {
    const settings = callbacks.getSettings();
    const uiConfig = callbacks.getUIConfig();
    const providerModeOptions = uiConfig.getPermissionModeOptions?.(settings);
    const modeOptions: PermissionModeMenuOption[] = (providerModeOptions ?? []).filter(option => (
      !option.isPlanMode || callbacks.getCapabilities().supportsPlanMode
    ));
    const resolvedMode = uiConfig.resolvePermissionModeOption?.(settings)
      ?? uiConfig.resolvePermissionMode?.(settings)
      ?? settings.permissionMode;
    const selectedMode = modeOptions.some(option => option.value === resolvedMode)
      ? resolvedMode
      : '';
    currentModeOptions = modeOptions;
    currentSelectedMode = selectedMode;

    root.render(h(InputToolbarView, {
      narrow,
      showUsageInMenu,
      modelControls: controls.current,
      getQuotaSources: callbacks.getQuotaSources,
      usageControls: usageControls.current,
      addContextLabel: t('chat.composer.addContext'),
      menuId: contextActionsMenu.id,
      menuOpen: contextActionsMenu.open,
      modeMenuId,
      modeMenuLabel: t('chat.composer.modes'),
      modeMenuOpen: permissionModeMenuOpen,
      modeOptions,
      selectedMode,
      modeMenuVisible: permissionModeMenuVisible && modeOptions.length > 0,
      onAddContext: () => {
        contextActionsMenu.toggle();
        callbacks.onAddContext?.();
      },
      onAddPdf: callbacks.onAddPdf ? () => {
        contextActionsMenu.close();
        callbacks.onAddPdf?.();
      } : undefined,
      onMenuToggle: () => contextActionsMenu.toggle(),
      onModeMenuOpenChange: (open: boolean) => {
        if (permissionModeMenuOpen === open) return;
        permissionModeMenuOpen = open;
        render();
      },
      onPermissionModeChange: selectPermissionMode,
      onSlot: (slot, element) => {
        if (element) slots.set(slot, element);
        else slots.delete(slot);
      },
    }));
    if (!contextActionsMenu.open) externalContextSelector?.closeDropdown();
  };
  render();
  contextActionsMenu.setOnChange(render);
  contextActionsMenu.attach(parentEl.querySelector('.claudian-context-actions') ?? parentEl);

  const getSlot = (name: InputToolbarSlot): HTMLElement => {
    const slot = slots.get(name);
    if (!slot) throw new Error(`Input toolbar view did not mount the ${name} slot`);
    return slot;
  };
  externalContextSelector = new ExternalContextSelector(
    getSlot('context-external'),
    {
      ...callbacks,
      onCloseContextActionsMenu: () => contextActionsMenu.close(),
    },
  );
  const mcpServerSelector = new McpServerSelector();
  const modelSelector = new ModelSelector(getSlot('model'), callbacks, controls);
  const thinkingBudgetSelector = new ThinkingBudgetSelector(
    getSlot('model'),
    callbacks,
    modelSelector,
  );
  const serviceTierToggle = new ServiceTierToggle(
    getSlot('model'),
    callbacks,
    modelSelector,
  );
  const contextUsageMeter = new ContextUsageMeter(getSlot('status'), usageControls, callbacks.getQuotaSources);
  const permissionToggle: PermissionModeMenuHandle = {
    updateDisplay: render,
    canCycle: () => currentModeOptions.length > 1,
    cycleMode: (onSelect) => {
      if (currentModeOptions.length < 2) return false;
      const currentIndex = currentModeOptions.findIndex(
        option => option.value === currentSelectedMode,
      );
      const nextIndex = currentIndex < 0 || currentIndex === currentModeOptions.length - 1
        ? 0
        : currentIndex + 1;
      const nextMode = currentModeOptions[nextIndex].value;
      currentSelectedMode = nextMode;
      (onSelect ?? selectPermissionMode)(nextMode);
      return true;
    },
    setVisible: (visible) => {
      permissionModeMenuVisible = visible;
      if (!visible) permissionModeMenuOpen = false;
      render();
    },
  };
  const modeSelector = new ModeSelector(getSlot('provider-mode'), callbacks);
  const layoutController = new InputToolbarLayoutController(parentEl, () => {
    const nextNarrow = isNarrow();
    const nextCompactUsage = isCompactUsage();
    if (nextNarrow === narrow && nextCompactUsage === showUsageInMenu) return;
    narrow = nextNarrow;
    showUsageInMenu = nextCompactUsage;
    render();
  });
  const refreshLocale = (): void => {
    render();
    modelSelector.updateDisplay();
    externalContextSelector?.refreshLocale();
  };

  const destroy = (): void => {
    contextActionsMenu.destroy();
    externalContextSelector?.closeDropdown();
    externalContextSelector?.destroy();
    mcpServerSelector.destroy();
    contextUsageMeter.destroy();
    layoutController.destroy();
    thinkingBudgetSelector.destroy();
    modelSelector.destroy();
    root.unmount();
  };

  return {
    modelSelector,
    modeSelector,
    thinkingBudgetSelector,
    serviceTierToggle,
    contextUsageMeter,
    layoutController,
    externalContextSelector,
    mcpServerSelector,
    permissionToggle,
    contextActionsMenu,
    refreshLocale,
    sendButtonSlot: getSlot('send'),
    destroy,
  };
}
