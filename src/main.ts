import { Cleanup } from '@/core/Cleanup';
import type { ConversationUpdate } from '@/core/types/chat';

import { VaultFileEdits } from './app/obsidian/VaultFileEdits';
import { StartupProfiler } from './core/performance/StartupProfiler';
// Must run before any SDK imports to patch Electron/Node.js realm incompatibility
import { patchSetMaxListenersForElectron } from './utils/electronCompat';
patchSetMaxListenersForElectron();

StartupProfiler.finishModuleEvaluation();

import type { TAbstractFile, WorkspaceLeaf } from 'obsidian';
import { Notice, Plugin, TFolder } from 'obsidian';

import { ConversationArchiveCoordinator } from './app/conversations/ConversationArchiveCoordinator';
import { ConversationRepository } from './app/conversations/ConversationRepository';
import { NativeSessionArchiveSync } from './app/conversations/NativeSessionArchiveSync';
import {
  type ProviderSessionInvalidationStatus,
  SessionInvalidationCoordinator,
} from './app/conversations/SessionInvalidationCoordinator';
import {
  createConversationMetadataShell,
  SessionMetadataCoordinator,
} from './app/conversations/SessionMetadataCoordinator';
import { ProviderDiagnosticLogService } from './app/diagnostics/ProviderDiagnosticLogService';
import { ObsidianCapabilityAdapter } from './app/obsidian/ObsidianCapabilityAdapter';
import { ObsidianWorkspaceToolBridgeServer } from './app/obsidian/ObsidianWorkspaceToolBridgeServer';
import { VaultReplyNoteWriter } from './app/obsidian/VaultReplyNoteWriter';
import { ClaudianProviderHost } from './app/providers/ClaudianProviderHost';
import { ProviderCliLifecycleService } from './app/providers/ProviderCliLifecycleService';
import { ChatModelSelectionCoordinator } from './app/settings/ChatModelSelectionCoordinator';
import { DEFAULT_CLAUDIAN_SETTINGS } from './app/settings/defaultSettings';
import { ProviderRuntimeSettingsCoordinator } from './app/settings/ProviderRuntimeSettingsCoordinator';
import type {
  ConditionalSettingsMutation,
  SettingsCommit,
} from './app/settings/SettingsCoordinator';
import {
  SettingsCoordinator,
  type SettingsMutation,
  SettingsPostCommitError,
} from './app/settings/SettingsCoordinator';
import { SharedStorageService } from './app/storage/SharedStorageService';
import type { SessionMetadataReadResult } from './core/bootstrap/SessionStorage';
import type { SharedAppStorage } from './core/bootstrap/storage';
import {
  ProviderExecutionLifecycleRegistry,
  type ProviderExecutionTransitionScope,
} from './core/execution';
import { terminateAppProcesses } from './core/process/appLifetimeProcesses';
import { loadLoginShellPath } from './core/process/LoginShellPath';
import { ManagedCommandRunner } from './core/process/ManagedCommandRunner';
import { fetchLatestNpmVersion } from './core/providers/cli/CliVersionUtils';
import { resolveConversationModel } from './core/providers/conversationModel';
import { stringifyDiagnosticError } from './core/providers/ProviderDiagnostics';
import {
  getEnvironmentVariablesForScope as getScopedEnvironmentVariables,
  getRuntimeEnvironmentText,
  setEnvironmentVariablesForScope,
} from './core/providers/providerEnvironment';
import { ProviderRegistry } from './core/providers/ProviderRegistry';
import {
  ProviderSettingsCoordinator,
  type SettingsReconciliationResult,
} from './core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from './core/providers/ProviderWorkspaceRegistry';
import type {
  ProviderCliResolutionContext,
  ProviderId,
} from './core/providers/types';
import type {
  ClaudianSettings,
  Conversation,
  ConversationMeta,
  ConversationOrigin,
} from './core/types';
import {
  VIEW_TYPE_CLAUDIAN,
} from './core/types';
import type { ChatViewPlacement, EnvironmentScope } from './core/types/settings';
import type { ClaudianView } from './features/chat/ClaudianView';
import type { ChatExecutionPersistence } from './features/chat/execution/ChatExecutionCoordinator';
import {
  DEFAULT_MAX_WARM_AGENT_PROCESSES,
  normalizeWarmExecutionLimit,
  WarmExecutionPool,
} from './features/chat/execution/WarmExecutionPool';
import { registerFileMenu } from './features/chat/fileMenu';
import { InactiveSessionArchiver } from './features/chat/session-manager/InactiveSessionArchiver';
import { ConversationRuntimeRegistry } from './features/chat/sessions/ConversationRuntimeRegistry';
import { ZenModeController } from './features/chat/zen/ZenModeController';
import { resolveLocale, setLocale, t } from './i18n/i18n';
import { getObsidianLanguage, revealWorkspaceLeaf } from './utils/obsidianCompat';
import { getVaultPath, rewriteVaultPathAfterRename } from './utils/path';

function isClaudianView(value: unknown): value is ClaudianView {
  return !!value
    && typeof value === 'object'
    && typeof (value as { getTabManager?: unknown }).getTabManager === 'function';
}

let providerModulesLoad: Promise<void> | null = null;

function ensureProviderModulesLoaded(): Promise<void> {
  if (!providerModulesLoad) {
    providerModulesLoad = import('./providers')
      .then(() => undefined)
      .catch((error) => {
        providerModulesLoad = null;
        throw error;
      });
  }
  return providerModulesLoad;
}

export default class ClaudianPlugin extends Plugin {
  cliLifecycle!: ProviderCliLifecycleService;
  private chatViewClass?: typeof ClaudianView;
  private cliUpdateTimer: number | null = null;
  private disposeCliUpdateNotice: (() => void) | null = null;
  settings!: ClaudianSettings;
  storage!: SharedAppStorage;
  readonly obsidianWorkspace = new ObsidianCapabilityAdapter(this.app);
  readonly fileEditVault = new VaultFileEdits(this.app);
  readonly replyNoteWriter = new VaultReplyNoteWriter(this.app);
  readonly obsidianWorkspaceToolBridge = new ObsidianWorkspaceToolBridgeServer(this.obsidianWorkspace);
  readonly conversationRuntimes = new ConversationRuntimeRegistry(undefined, () => {
    for (const view of this.getAllViews()) view.refreshConversationRuntimeState?.();
  }, {
    limit: 3,
    release: (id, eligible) => this.conversationRepository.releaseHistory(id, eligible),
    onError: () => { if (!this.isUnloading) new Notice(t('chat.errors.runtimeCleanup')); },
  });
  readonly executionLifecycleRegistry = new ProviderExecutionLifecycleRegistry();
  readonly diagnosticLog = new ProviderDiagnosticLogService(() => this.settings);
  readonly providerHost = new ClaudianProviderHost(this);
  readonly warmExecutionPool = new WarmExecutionPool(
    () => this.settings?.maxWarmAgentProcesses ?? DEFAULT_MAX_WARM_AGENT_PROCESSES,
  );
  private settingsCoordinator!: SettingsCoordinator<ClaudianSettings>;
  private chatModelSelectionCoordinator!: ChatModelSelectionCoordinator;
  private conversationRepository!: ConversationRepository;
  private conversationArchives!: ConversationArchiveCoordinator;
  private nativeSessionArchives!: NativeSessionArchiveSync;
  private inactiveSessionArchiver!: InactiveSessionArchiver;
  private sessionMetadataCoordinator!: SessionMetadataCoordinator;
  private sessionInvalidationCoordinator!: SessionInvalidationCoordinator;
  private providerRuntimeSettingsCoordinator!: ProviderRuntimeSettingsCoordinator;
  private pendingSessionMetadataScan = false;
  private environmentUpdateTail: Promise<void> = Promise.resolve();
  private agentSkillResourceGeneration = 0;
  private hasLoadedAllSessionMetadata = false;
  private sessionMetadataLoadTimer: number | null = null;
  private sessionArchiveTimer: number | null = null;
  private remainingSessionMetadataLoad: Promise<void> | null = null;
  private providerChatOptionsChangeTail: Promise<void> = Promise.resolve();
  private isUnloading = false;
  readonly zenMode = new ZenModeController({
    app: this.app,
    isEnabled: () => this.settings?.enableZenMode !== false,
    getHeight: () => this.settings?.zenHistoryHeight ?? null,
    saveHeight: height => {
      void this.mutateSettings(settings => { settings.zenHistoryHeight = height; })
        .catch(() => new Notice(t('chat.zen.savePositionFailed')));
    },
    getPosition: () => this.settings?.zenModePosition ?? null,
    savePosition: position => {
      void this.mutateSettings(settings => { settings.zenModePosition = position; })
        .catch(() => new Notice(t('chat.zen.savePositionFailed')));
    },
  });

  get executionPersistence(): ChatExecutionPersistence {
    return this.conversationRepository;
  }

  get chatModelSelection(): ChatModelSelectionCoordinator {
    return this.chatModelSelectionCoordinator;
  }

  getProviderSessionInvalidationStatus(
    providerId: ProviderId,
  ): ProviderSessionInvalidationStatus {
    return this.sessionInvalidationCoordinator.getStatus(providerId);
  }

  isSessionMetadataLoaded(): boolean {
    return this.hasLoadedAllSessionMetadata;
  }

  /** Re-scans deferred session metadata and publishes the resulting shells. */
  async refreshSessionMetadata(): Promise<void> {
    await this.loadRemainingSessionMetadata();
  }

  async onload() {
    StartupProfiler.startOnload();
    try {
      // Obsidian can quit or reload without calling plugin onunload.
      this.registerDomEvent(window, 'pagehide', terminateAppProcesses);
      this.registerEvent(this.app.workspace.on('quit', terminateAppProcesses));
      const [ui] = await Promise.all([
        import('./features/pluginUi'),
        StartupProfiler.runAsync(
          'settings-load',
          () => this.loadSettings({ deferNonRestoredSessionMetadata: true }),
        ),
      ]);
      if (this.isUnloading) return;
      this.registerEvent(this.app.workspace.on('window-open', (_, win) => this.applyPalette(win.document)));
      this.registerEvent(this.app.workspace.on('window-close', (_, win) => this.paletteDocuments.delete(win.document)));
      this.chatViewClass = ui.ClaudianView;
      this.registerEditorExtension(ui.createSelectionExtension());
      this.cliLifecycle = new ProviderCliLifecycleService({
        prepareDetection: options => loadLoginShellPath(options),
        providers: () => ProviderRegistry.getRegisteredProviderIds().flatMap(providerId => {
          const adapter = ProviderRegistry.getCliLifecycleAdapter(providerId);
          return adapter ? [{
            providerId, metadata: adapter.metadata,
            displayName: ProviderRegistry.getProviderDisplayName(providerId),
            enabled: ProviderRegistry.isEnabled(providerId, this.settings),
          }] : [];
        }),
        resolveTarget: (id, context) => ProviderRegistry.getCliLifecycleAdapter(id)!.resolveTarget(this.providerHost, context),
        resolveInstall: id => ProviderRegistry.getCliLifecycleAdapter(id)!.resolveInstallCommand(this.providerHost),
        resetResolver: async id => { ProviderWorkspaceRegistry.getCliResolver(id, this.providerHost)?.reset(); },
        latestVersion: fetchLatestNpmVersion,
        run: request => new ManagedCommandRunner().run(request),
        transition: (id, work) => this.executionLifecycleRegistry.runTransition(
          [id], () => work({ providerTransitionOwner: true }), undefined,
          () => {
            if (this.isUnloading || this.executionLifecycleRegistry.hasActiveWork(id)
              || this.conversationRuntimes.getAll().some(runtime => runtime.providerId === id && runtime.hasWork)) {
              throw new Error('Finish or stop this provider’s active tasks before changing its CLI.');
            }
          },
        ),
        refreshModels: async (id, context) => {
          const result = await ProviderWorkspaceRegistry.refreshModelCatalog(id, context);
          if (result.diagnostics) throw new Error(result.diagnostics);
        },
        publishModels: id => this.notifyProviderChatOptionsChanged(id),
      });
      this.registerDomEvent(window, 'error', (event) => {
        const location = event.filename
          ? ` (${event.filename}:${event.lineno}:${event.colno})`
          : '';
        void this.diagnosticLog.write({
          event: 'uncaught-exception',
          message: `${event.error ? stringifyDiagnosticError(event.error) : event.message}${location}`,
          source: 'claudian',
        }).catch(() => undefined);
      });
      this.registerDomEvent(window, 'unhandledrejection', (event) => {
        void this.diagnosticLog.write({
          event: 'unhandled-rejection',
          message: stringifyDiagnosticError(event.reason),
          source: 'claudian',
        }).catch(() => undefined);
      });
      // Provider workspace services are initialized lazily on first use.

      this.registerView(
        VIEW_TYPE_CLAUDIAN,
        (leaf) => new ui.ClaudianView(leaf, this)
      );
      registerFileMenu(this);
      this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
        void this.handleLinkedNoteRename(file, oldPath).catch(() => {
          new Notice(t('chat.errors.linkedPaths'));
        });
      }));

      ui.registerPluginCommands(this, {
        canCreateNewTab: () => this.canCreateNewTab(),
        openNewTab: () => this.openNewTab(),
      });

      this.addSettingTab(new ui.ClaudianSettingTab(this.app, this));
      this.zenMode.start();
      const cliAvailability = new Map<ProviderId, string>();
      this.cliLifecycle.subscribe(snapshot => {
        if (this.isUnloading || snapshot.status === 'checking') return;
        const availability = JSON.stringify([snapshot.status, snapshot.path, snapshot.enabled]);
        if (cliAvailability.get(snapshot.providerId) === availability) return;
        cliAvailability.set(snapshot.providerId, availability);
        for (const view of this.getAllViews()) view.refreshModelSelector(snapshot.providerId);
      });
      this.app.workspace.onLayoutReady(() => {
        if (this.isUnloading) return;
        this.cliUpdateTimer = window.setTimeout(() => {
          this.cliUpdateTimer = null;
          void import('./features/settings/ProviderCliUpdates').then(async ({ showProviderCliUpdates }) => {
            if (this.isUnloading) return;
            const dispose = await showProviderCliUpdates(this.app, this.cliLifecycle);
            if (this.isUnloading) dispose();
            else this.disposeCliUpdateNotice = dispose;
          }).catch(() => undefined);
        }, 1500);
      });
      this.scheduleRemainingSessionMetadataLoad();
    } finally {
      StartupProfiler.finishOnload();
    }
  }

  onunload(): void {
    if (this.isUnloading) return;
    this.isUnloading = true;
    for (const doc of this.paletteDocuments) doc.body?.classList.remove('claudian-accessible-colors');
    this.paletteDocuments.clear();
    const cleanup = new Cleanup();
    cleanup.attempt(() => this.zenMode.dispose());
    if (this.cliUpdateTimer !== null) {
      window.clearTimeout(this.cliUpdateTimer);
      this.cliUpdateTimer = null;
    }
    cleanup.attempt(() => this.cliLifecycle?.dispose());
    cleanup.attempt(() => this.disposeCliUpdateNotice?.());
    if (this.sessionMetadataLoadTimer !== null) {
      window.clearTimeout(this.sessionMetadataLoadTimer);
      this.sessionMetadataLoadTimer = null;
    }
    if (this.sessionArchiveTimer !== null) {
      window.clearTimeout(this.sessionArchiveTimer);
      this.sessionArchiveTimer = null;
    }
    StartupProfiler.freeze();
    // Start the runtime admission fence synchronously. Drain writes before their dependencies.
    const log = cleanup.run(() => this.diagnosticLog.flush());
    const views = cleanup.run(() => Promise.all(this.getAllViews().map(view =>
      cleanup.run(() => view.flushCurrentTabState()))));
    const runtimes = cleanup.run(() => this.conversationRuntimes.dispose());
    void Promise.all([log, views, runtimes]).then(async () => {
      await cleanup.run(() => this.nativeSessionArchives?.dispose());
      await cleanup.run(() => this.executionLifecycleRegistry.dispose());
      await cleanup.run(() => ProviderWorkspaceRegistry.disposeInitialized(this.providerHost));
      await cleanup.run(() => this.obsidianWorkspaceToolBridge.dispose());
      cleanup.throwIfFailed('Plugin shutdown failed.');
    }).catch(() => { new Notice(t('chat.errors.runtimeCleanup')); });
  }

  async openProviderDiagnosticLogDirectory(): Promise<void> {
    const directory = await this.diagnosticLog.ensureDirectory();
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- Electron is only available in Obsidian's renderer runtime.
    const electron = require('electron') as {
      shell: { openPath(path: string): Promise<string> };
    };
    const error = await electron.shell.openPath(directory);
    if (error) throw new Error(error);
  }

  async activateView() {
    const { workspace } = this.app;
    const leaves = workspace.getLeavesOfType(VIEW_TYPE_CLAUDIAN);
    const existingLeaf = this.focusedChatLeaf(leaves) ?? leaves[0];
    const leaf = existingLeaf ?? this.getLeafForPlacement(this.settings.chatViewPlacement);
    if (!leaf) return;

    let focusSuperseded = false;
    const focusIntentRef = workspace.on('active-leaf-change', (activeLeaf) => {
      if (activeLeaf && activeLeaf !== leaf) {
        focusSuperseded = true;
      }
    });

    try {
      if (!existingLeaf) {
        await leaf.setViewState({
          type: VIEW_TYPE_CLAUDIAN,
          active: true,
        });
      }

      await revealWorkspaceLeaf(workspace, leaf);
      if (!focusSuperseded && isClaudianView(leaf.view)) {
        leaf.view.focusActiveInput();
      }
    } finally {
      workspace.offref(focusIntentRef);
    }
  }

  private getLeafForPlacement(placement: ChatViewPlacement): WorkspaceLeaf | null {
    const { workspace } = this.app;
    switch (placement) {
      case 'main-tab':
        return workspace.getLeaf('tab');
      case 'left-sidebar':
        return workspace.getLeftLeaf(false);
      case 'right-sidebar':
        return workspace.getRightLeaf(false);
    }
  }

  private canCreateNewTab(): boolean {
    const hasClaudianLeaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDIAN).length > 0;
    const view = this.getView();
    const tabManager = view?.getTabManager();

    if (tabManager) {
      return true;
    }

    if (hasClaudianLeaf) {
      return false;
    }

    return true;
  }

  private async ensureViewOpen(): Promise<ClaudianView | null> {
    const existingView = this.getView();
    if (existingView) {
      return existingView;
    }

    await this.activateView();
    return this.getView();
  }

  private async openNewTab(): Promise<void> {
    const existingView = this.getView();
    if (existingView) {
      if (await existingView.handleNewConversationCommand()) {
        return;
      }
      await existingView.createNewTab();
      return;
    }

    const view = await this.ensureViewOpen();
    if (!view) {
      return;
    }

    view.focusActiveInput();
  }

  async loadSettings(options: { deferNonRestoredSessionMetadata?: boolean } = {}) {
    await ensureProviderModulesLoaded();
    this.hasLoadedAllSessionMetadata = false;
    const sharedStorage = new SharedStorageService(this);
    this.storage = sharedStorage;
    const { claudian } = await sharedStorage.initialize();
    this.settings = {
      ...DEFAULT_CLAUDIAN_SETTINGS,
      ...claudian,
    };
    setLocale(resolveLocale(this.settings.locale, getObsidianLanguage()));
    this.applyChatFontScale();
    const archiveSetting = this.settings.sessionAutoArchiveAfter;
    const didNormalizeSessionAutoArchiveAfter = ![
      'off', '7d', '14d', '30d',
    ].includes(String(archiveSetting));
    if (didNormalizeSessionAutoArchiveAfter) {
      this.settings.sessionAutoArchiveAfter = 'off';
    }
    const normalizedWarmExecutionLimit = normalizeWarmExecutionLimit(
      this.settings.maxWarmAgentProcesses,
    );
    const didNormalizeWarmExecutionLimit =
      normalizedWarmExecutionLimit !== this.settings.maxWarmAgentProcesses;
    this.settings.maxWarmAgentProcesses = normalizedWarmExecutionLimit;
    this.settingsCoordinator = new SettingsCoordinator(
      this.settings,
      async (settings) => {
        ProviderSettingsCoordinator.normalizeProviderSelection(settings);
        ProviderSettingsCoordinator.persistProjectedProviderState(settings);
        await this.storage.saveClaudianSettings(settings);
      },
    );
    this.chatModelSelectionCoordinator = new ChatModelSelectionCoordinator(
      this.settingsCoordinator,
    );
    this.sessionInvalidationCoordinator = new SessionInvalidationCoordinator({
      getSettings: () => this.settings,
      mutateSettingsConditionally: (mutation) => this.mutateSettingsConditionally(mutation),
    });
    const didNormalizePendingSessionInvalidations = this.sessionInvalidationCoordinator
      .sync(this.settings);
    this.conversationRepository = new ConversationRepository({
      getSettings: () => this.settings,
      getVaultPath: () => getVaultPath(this.app),
      persistence: sharedStorage.conversationPersistence,
      onConversationDeleted: async (conversationId) => {
        await this.resetDeletedConversationTabs(conversationId);
        await this.storage.composerDrafts.write('conversation', conversationId, '');
        await this.storage.composerDrafts.writeFollowUps(conversationId, []);
      },
    });
    this.nativeSessionArchives = new NativeSessionArchiveSync({
      getConversation: (id) => this.conversationRepository.getSync(id),
      getSessionArchive: async (providerId) => {
        if (!ProviderWorkspaceRegistry.providesSessionArchive(providerId)) return null;
        const workspace = await ProviderWorkspaceRegistry.ensureInitialized(
          this.providerHost,
          providerId,
          'session-archive',
        );
        return workspace.sessionArchive ?? null;
      },
      onFailure: (providerId, error) => {
        const reason = error instanceof Error ? error.message : String(error);
        new Notice(t('chat.history.nativeArchiveFailed', {
          provider: ProviderRegistry.getProviderDisplayName(providerId),
          reason,
        }));
      },
    });
    this.conversationArchives = new ConversationArchiveCoordinator({
      repository: this.conversationRepository,
      hasWork: id => this.conversationRuntimes.hasWork(id),
      cool: id => this.conversationRuntimes.get(id)?.executionCoordinator?.cool(),
      busyError: () => new Error(t('chat.errors.runningArchive')),
      notify: () => this.notifyConversationViewsChanged(),
      sync: ids => this.nativeSessionArchives.sync(ids),
    });
    this.inactiveSessionArchiver = new InactiveSessionArchiver({
      getSettings: () => this.settings,
      getConversationList: () => this.conversationRepository.list(),
      getWorkspaceConversationIds: () => new Set(
        this.conversationRuntimes.getAll()
          .filter(runtime => runtime.presentation !== null || runtime.hasWork)
          .map(runtime => runtime.conversationId)
          .filter((id): id is string => Boolean(id)),
      ),
      archiveConversationsIf: (ids, isEligible) => this.archiveConversationsIf(ids, isEligible),
      onArchived: (count) => {
        this.notifyConversationViewsChanged();
        new Notice(t('chat.history.autoArchived', { count }));
      },
    });
    this.providerRuntimeSettingsCoordinator = new ProviderRuntimeSettingsCoordinator({
      repository: this.conversationRepository,
      sessionInvalidation: this.sessionInvalidationCoordinator,
      mutateSettings: (mutation, onCommitted) => this.mutateSettings(mutation, onCommitted),
      reconcileModelWithEnvironment: (settings, providerIds, invalidateConversations) => (
        this.reconcileModelWithEnvironment(settings, providerIds, invalidateConversations)
      ),
      isSessionMetadataLoaded: () => this.hasLoadedAllSessionMetadata,
      isUnloading: () => this.isUnloading,
    });
    this.sessionMetadataCoordinator = new SessionMetadataCoordinator({
      sessions: this.storage.sessions,
      repository: this.conversationRepository,
      getPendingInvalidationProviderIds: () => this.sessionInvalidationCoordinator
        .getPendingProviderIds(),
      isUnloading: () => this.isUnloading,
      recoverMissingConversationModels: () => this.recoverMissingConversationModels(),
      completePendingSessionInvalidations: () => this.sessionInvalidationCoordinator.complete(
        this.sessionInvalidationCoordinator.getCompletable(),
      ),
      notifyConversationViewsChanged: () => this.notifyConversationViewsChanged(),
      onInvalidMetadata: (count) => {
        new Notice(t('chat.history.invalidMetadata', { count }), 10_000);
      },
    });

    // Plan mode is ephemeral — normalize back to normal on load so the app
    // doesn't start stuck in plan mode after a restart (prePlanPermissionMode is lost)
    if (this.settings.permissionMode === 'plan') {
      this.settings.permissionMode = 'normal';
    }
    if (
      this.settings.savedProviderPermissionMode
      && typeof this.settings.savedProviderPermissionMode === 'object'
      && !Array.isArray(this.settings.savedProviderPermissionMode)
    ) {
      for (const [providerId, mode] of Object.entries(this.settings.savedProviderPermissionMode)) {
        if (mode === 'plan') {
          this.settings.savedProviderPermissionMode[providerId] = 'normal';
        }
      }
    }
    const didNormalizeProviderSelection = ProviderSettingsCoordinator.normalizeProviderSelection(
      this.settings,
    );
    const didNormalizeModelVariants = this.normalizeModelVariantSettings();

    const deferRemainingMetadata = options.deferNonRestoredSessionMetadata === true;
    const initialMetadataScan = await StartupProfiler.runAsync(
      deferRemainingMetadata ? 'deferred-session-metadata-load' : 'session-metadata-load',
      async () => deferRemainingMetadata
        ? {
            records: await this.loadCurrentTabSessionMetadata(),
            complete: false,
            invalidMetadataCount: 0,
          }
        : this.sessionMetadataCoordinator.loadSessionMetadataWithSources(),
    );
    const initialModelRecoverySources = initialMetadataScan.records.map(({ metadata }) => (
      createConversationMetadataShell(metadata)
    ));
    const initialEntries = initialMetadataScan.records.map(({ metadata, needsMigration, source }) => ({
      conversation: createConversationMetadataShell(metadata),
      needsMigration,
      source,
    }));
    StartupProfiler.recordCount('initial-session-metadata-count', initialEntries.length);
    StartupProfiler.recordCount('session-metadata-count', initialEntries.length);
    StartupProfiler.recordCount(
      'invalid-session-metadata-count',
      initialMetadataScan.invalidMetadataCount,
    );
    await this.conversationRepository.adoptMetadataConversations(initialEntries);
    this.conversationRepository.registerHistoricalModelRecoverySources(
      initialModelRecoverySources,
    );
    if (initialMetadataScan.complete) {
      const recoveredModels = await this.recoverMissingConversationModels();
      StartupProfiler.recordCount(
        'recovered-session-model-count',
        recoveredModels.length,
      );
    }
    const reconciliation = this.reconcileModelWithEnvironment();
    const initialInvalidationGenerations = this.sessionInvalidationCoordinator.stage(
      this.settings,
      reconciliation.sessionInvalidationProviderIds,
    );
    this.sessionInvalidationCoordinator.commit(initialInvalidationGenerations);
    const pendingInvalidatedConversations = ProviderSettingsCoordinator
      .invalidateConversationSessions(
        this.conversationRepository.getAll(),
        this.sessionInvalidationCoordinator.getPendingProviderIds(),
      );
    const completedInvalidationGenerations = initialMetadataScan.complete
      ? this.sessionInvalidationCoordinator.getPendingGenerations()
      : new Map<ProviderId, number>();

    ProviderSettingsCoordinator.projectActiveProviderState(
      this.settings,
    );

    if (
      reconciliation.changed
      || didNormalizeModelVariants
      || didNormalizeProviderSelection
      || didNormalizePendingSessionInvalidations
      || didNormalizeWarmExecutionLimit
      || didNormalizeSessionAutoArchiveAfter
    ) {
      await this.saveSettings();
    }

    const conversationsToSave = new Set([
      ...reconciliation.invalidatedConversations,
      ...pendingInvalidatedConversations,
    ]);
    await this.conversationRepository.persistConversations(
      Array.from(conversationsToSave),
    );
    await this.sessionInvalidationCoordinator.complete(completedInvalidationGenerations);
    this.hasLoadedAllSessionMetadata = initialMetadataScan.complete;
    this.pendingSessionMetadataScan = deferRemainingMetadata;
    if (this.hasLoadedAllSessionMetadata) {
      this.scheduleInactiveSessionArchive();
    }
  }

  private async loadCurrentTabSessionMetadata(): Promise<SessionMetadataReadResult[]> {
    const state = await this.storage.getTabManagerState();
    const currentTab = state?.openTabs.find(tab => tab.tabId === state.activeTabId);
    if (!currentTab?.conversationId) return [];

    const record = await this.storage.sessions.load(currentTab.conversationId);
    return record ? [record] : [];
  }

  private scheduleRemainingSessionMetadataLoad(): void {
    if (!this.pendingSessionMetadataScan || this.isUnloading) {
      return;
    }

    const schedule = (): void => {
      if (!this.pendingSessionMetadataScan || this.isUnloading) {
        return;
      }
      this.sessionMetadataLoadTimer = window.setTimeout(() => {
        this.sessionMetadataLoadTimer = null;
        this.startRemainingSessionMetadataLoad();
      }, 0);
    };

    if (typeof this.app.workspace.onLayoutReady === 'function') {
      this.app.workspace.onLayoutReady(schedule);
    } else {
      schedule();
    }
  }

  private startRemainingSessionMetadataLoad(): void {
    if (
      !this.pendingSessionMetadataScan
      || this.isUnloading
      || this.remainingSessionMetadataLoad
    ) {
      return;
    }

    this.pendingSessionMetadataScan = false;
    const load = StartupProfiler.runAsync(
      'session-metadata-background-load',
      () => this.loadRemainingSessionMetadata(),
    ).catch(() => {
      StartupProfiler.increment('session-metadata-background-failures');
    }).finally(() => {
      if (this.remainingSessionMetadataLoad === load) {
        this.remainingSessionMetadataLoad = null;
      }
    });
    this.remainingSessionMetadataLoad = load;
  }

  private async loadRemainingSessionMetadata(): Promise<void> {
    this.hasLoadedAllSessionMetadata = await this.sessionMetadataCoordinator
      .loadRemainingSessionMetadata();
    if (this.hasLoadedAllSessionMetadata) {
      this.scheduleInactiveSessionArchive();
    }
  }

  private scheduleInactiveSessionArchive(): void {
    if (this.isUnloading || !this.hasLoadedAllSessionMetadata) return;
    if (this.sessionArchiveTimer !== null) {
      window.clearTimeout(this.sessionArchiveTimer);
    }
    this.sessionArchiveTimer = window.setTimeout(() => {
      this.sessionArchiveTimer = null;
      this.scheduleInactiveSessionArchive();
    }, 24 * 60 * 60 * 1000);
    void this.inactiveSessionArchiver.run().catch((error: unknown) => {
      new Notice(error instanceof Error ? error.message : t('chat.errors.archiveSession'));
    });
  }

  async runInactiveSessionArchive(): Promise<void> {
    if (this.hasLoadedAllSessionMetadata) {
      await this.inactiveSessionArchiver.run();
    }
  }

  normalizeModelVariantSettings(): boolean {
    return ProviderSettingsCoordinator.normalizeAllModelVariants(
      this.settings,
    );
  }

  private readonly paletteDocuments = new Set<Document>();

  private applyPalette(doc: Document): void {
    if (this.isUnloading || !doc.body) return;
    this.paletteDocuments.add(doc);
    doc.body.classList.toggle('claudian-accessible-colors', this.settings.accessibleColors === true);
  }

  /** Apply display preferences to the main workspace and open popouts. */
  private applyChatFontScale(): void {
    if (typeof activeDocument !== 'undefined') this.paletteDocuments.add(activeDocument);
    for (const doc of this.paletteDocuments) this.applyPalette(doc);
    const percent = this.settings.chatFontScale ?? 100;
    const scale = Math.min(120, Math.max(80, percent)) / 100;
    if (typeof activeDocument !== 'undefined') {
      activeDocument.body.style.setProperty('--claudian-chat-font-scale', String(scale));
    }
  }

  async saveSettings() {
    await this.settingsCoordinator.persistCurrent();
  }

  async mutateSettings(
    mutation: SettingsMutation<ClaudianSettings>,
    onCommitted?: SettingsCommit<ClaudianSettings>,
  ): Promise<void> {
    await this.settingsCoordinator.mutate(mutation, onCommitted);
    this.applyChatFontScale();
    this.zenMode.refresh();
  }

  getAgentSkillResourceGeneration(): number {
    return this.agentSkillResourceGeneration;
  }

  async notifyAgentSkillsChanged(source?: ProviderId): Promise<void> {
    const providerIds = ProviderRegistry.getSkillConsumers(source);
    const generation = ++this.agentSkillResourceGeneration;
    const errors: unknown[] = [];
    const attempt = (action: () => void) => {
      try { action(); } catch (error) { errors.push(error); }
    };

    // Invalidate synchronously so a newly opened menu cannot reuse the previous generation.
    for (const id of providerIds) {
      attempt(() => ProviderWorkspaceRegistry.getCommandLoader(id)?.invalidate?.());
      attempt(() => ProviderWorkspaceRegistry.getCommandCatalog(id)?.setCommandSnapshot([]));
    }
    for (const view of this.getAllViews()) {
      attempt(() => view.invalidateProviderResources(providerIds, generation));
    }

    const results = await Promise.allSettled(providerIds.map(async id => {
      await ProviderWorkspaceRegistry.getCommandCatalog(id)?.refresh();
    }));
    for (const result of results) {
      if (result.status === 'rejected') errors.push(result.reason);
    }
    if (errors.length) throw new AggregateError(errors, 'Skill refresh failed.');
  }

  async mutateSettingsConditionally(
    mutation: ConditionalSettingsMutation<ClaudianSettings>,
  ): Promise<void> {
    await this.settingsCoordinator.mutateConditionally(mutation);
  }

  /** Updates and persists environment variables, restarting processes to apply changes. */
  async applyEnvironmentVariables(scope: EnvironmentScope, envText: string): Promise<void> {
    await this.applyEnvironmentVariablesBatch([{ scope, envText }]);
  }

  async applyEnvironmentVariablesBatch(
    updates: Array<{ scope: EnvironmentScope; envText: string }>,
  ): Promise<void> {
    const queuedUpdates = updates.map(update => ({ ...update }));
    const apply = this.environmentUpdateTail.then(
      () => this.applyEnvironmentVariablesBatchNow(queuedUpdates),
    );
    this.environmentUpdateTail = apply.catch(() => undefined);
    await apply;
  }

  async applyProviderRuntimeSettings(
    providerIds: ProviderId[],
    mutation: SettingsMutation<ClaudianSettings>,
    onApplied?: () => void | Promise<void>,
  ): Promise<void> {
    const uniqueProviderIds = Array.from(new Set(providerIds));
    await this.runProviderExecutionTransition(uniqueProviderIds, async () => {
      await this.providerRuntimeSettingsCoordinator.commit(
        uniqueProviderIds,
        mutation,
        {
          failureMessage: 'Provider runtime settings change recovery failed.',
          onSettingsCommitted: onApplied,
        },
      );
    });
  }

  private async applyEnvironmentVariablesBatchNow(
    updates: Array<{ scope: EnvironmentScope; envText: string }>,
  ): Promise<void> {
    const nextEnvironmentByScope = new Map<EnvironmentScope, string>();
    for (const update of updates) {
      nextEnvironmentByScope.set(update.scope, update.envText);
    }

    const changedScopes = [...nextEnvironmentByScope].flatMap(([scope, envText]) => (
      getScopedEnvironmentVariables(
        this.settings as unknown as Record<string, unknown>,
        scope,
      ) === envText
        ? []
        : [scope]
    ));
    const providersToQuiesce = this.getAffectedEnvironmentProviders(changedScopes);
    await this.runProviderExecutionTransition(providersToQuiesce, async () => {
      let affectedProviderIds: ProviderId[] = [];
      const modelCatalogDiagnostics: string[] = [];
      await this.providerRuntimeSettingsCoordinator.commit(
        providersToQuiesce,
        (settings) => {
          const settingsBag = settings as unknown as Record<string, unknown>;
          const changedScopes: EnvironmentScope[] = [];
          for (const [scope, envText] of nextEnvironmentByScope) {
            const currentValue = getScopedEnvironmentVariables(settingsBag, scope);
            if (currentValue !== envText) {
              changedScopes.push(scope);
            }
            setEnvironmentVariablesForScope(settingsBag, scope, envText);
          }
          affectedProviderIds = this.getAffectedEnvironmentProviders(changedScopes);
          ProviderSettingsCoordinator.handleEnvironmentChange(settingsBag, affectedProviderIds);
        },
        {
          failureMessage: 'Environment change recovery failed.',
          onSettingsCommitted: async () => {
            if (affectedProviderIds.length === 0) {
              return;
            }
            for (const providerId of affectedProviderIds) {
              if (ProviderRegistry.isEnabled(providerId, this.settings)) {
                const transitionOwner = { providerTransitionOwner: true } as const;
                const result = await ProviderWorkspaceRegistry.refreshModelCatalog(
                  providerId,
                  transitionOwner,
                );
                if (result.diagnostics) {
                  modelCatalogDiagnostics.push(
                    `${ProviderRegistry.getProviderDisplayName(providerId)}: ${result.diagnostics}`,
                  );
                }
                await ProviderWorkspaceRegistry.refreshAgentMentions(
                  providerId,
                  transitionOwner,
                );
              }
            }
          },
          onInvalidationsPersisted: async (reconciliation) => {
            if (affectedProviderIds.length === 0) {
              return;
            }
            const refreshErrors: unknown[] = [];
            for (const openView of this.getAllViews()) {
              try {
                openView.invalidateProviderCommandCaches(affectedProviderIds);
              } catch (error) {
                refreshErrors.push(error);
              }
            }
            // Hold the transition until every queued reconciliation has finished.
            const refreshes = await Promise.allSettled(
              affectedProviderIds.map(providerId => this.notifyProviderChatOptionsChanged(providerId)),
            );
            for (const result of refreshes) {
              if (result.status === 'rejected') refreshErrors.push(result.reason);
            }
            if (refreshErrors.length) {
              throw new SettingsPostCommitError(new AggregateError(refreshErrors, 'Environment refresh failed.'));
            }

            const noticeText = reconciliation.sessionInvalidationProviderIds.length > 0
              ? t('settings.environmentRebuild')
              : t('settings.environmentApplied');
            new Notice(noticeText);
            if (modelCatalogDiagnostics.length > 0) {
              new Notice(t('settings.modelCatalogFailed', { error: modelCatalogDiagnostics.join('\n') }));
            }
          },
        },
      );
    });
  }

  /** Returns the runtime environment variables (fixed at plugin load). */
  getActiveEnvironmentVariables(
    providerId: ProviderId = ProviderRegistry.resolveSettingsProviderId(
      this.settings,
    ),
  ): string {
    return getRuntimeEnvironmentText(
      this.settings,
      providerId,
    );
  }

  getEnvironmentVariablesForScope(scope: EnvironmentScope): string {
    return getScopedEnvironmentVariables(
      this.settings,
      scope,
    );
  }

  async getResolvedProviderCliPath(
    providerId: ProviderId,
    context?: ProviderCliResolutionContext,
  ): Promise<string | null> {
    const cliResolver = context?.providerTransitionOwner
      ? ProviderWorkspaceRegistry.getCliResolver(providerId, this.providerHost)
      : (await ProviderWorkspaceRegistry.ensureInitialized(this.providerHost, providerId, 'cli-resolution')).cliResolver;
    if (!cliResolver) {
      if (context?.providerTransitionOwner === true) {
        throw new Error(
          `Provider transition owner requires initialized workspace services for "${providerId}".`,
        );
      }
      return null;
    }

    return cliResolver.resolveFromInputs(ProviderRegistry.projectCliInputs(providerId, this.settings), context);
  }

  private reconcileModelWithEnvironment(
    settings: ClaudianSettings = this.settings,
    providerIds: ProviderId[] = ProviderRegistry.getRegisteredProviderIds(),
    invalidateConversations = true,
  ): SettingsReconciliationResult {
    return ProviderSettingsCoordinator.reconcileProviders(
      settings,
      this.conversationRepository.getAll(),
      providerIds,
      { invalidateConversations },
    );
  }

  private getAffectedEnvironmentProviders(scopes: EnvironmentScope[]): ProviderId[] {
    const registeredProviderIds = new Set(ProviderRegistry.getRegisteredProviderIds());
    const affectedProviderIds = new Set<ProviderId>();

    for (const scope of scopes) {
      if (scope === 'shared') {
        for (const providerId of registeredProviderIds) {
          affectedProviderIds.add(providerId);
        }
        continue;
      }

      const providerId = scope.slice('provider:'.length);
      if (registeredProviderIds.has(providerId)) {
        affectedProviderIds.add(providerId);
      }
    }

    return Array.from(affectedProviderIds);
  }

  async createConversation(options?: {
    providerId?: ProviderId;
    sessionId?: string;
    selectedModel?: string;
    selectedReasoning?: string;
    selectedPermissionMode?: string;
    selectedServiceTier?: string;
    currentNote?: string;
    origin?: ConversationOrigin;
  }): Promise<Conversation> {
    const conversation = await this.conversationRepository.create(options);
    this.notifyConversationViewsChanged();
    return conversation;
  }

  async switchConversation(id: string): Promise<Conversation | null> {
    return this.conversationRepository.switchTo(id);
  }

  async deleteConversation(id: string): Promise<void> {
    await this.conversationRepository.delete(id);
    this.notifyConversationViewsChanged();
  }

  runProviderExecutionTransition<T>(
    providerIds: ProviderId[],
    mutation: (scope: ProviderExecutionTransitionScope) => Promise<T>,
    parentScope?: ProviderExecutionTransitionScope,
  ): Promise<T> {
    return this.executionLifecycleRegistry.runTransition(
      providerIds,
      mutation,
      parentScope,
    );
  }

  private async resetDeletedConversationTabs(id: string): Promise<void> {
    const errors: unknown[] = [];
    try { await this.conversationRuntimes.stop(id); } catch (error) { errors.push(error); }
    for (const view of this.getAllViews()) {
      try {
        const tabManager = view.getTabManager();
        if (!tabManager) continue;
        const tabs = tabManager.getAllTabs().filter(tab => tab.conversationId === id);
        for (const tab of tabs) {
          try {
            await tabManager.closeTab(tab.id, true);
          } catch (error) {
            errors.push(error);
          }
        }
      } catch (error) {
        errors.push(error);
      }
    }
    for (const runtime of this.conversationRuntimes.getAll().filter(runtime => runtime.conversationId === id)) {
      try { await this.conversationRuntimes.retire(runtime); } catch (error) { errors.push(error); }
    }
    if (errors.length > 0) {
      const first = errors[0];
      throw first instanceof Error ? first : new Error(String(first));
    }
  }

  async handleMissingProviderSession(
    id: string,
    missingProviderSessionId?: string,
  ): Promise<'deleted' | 'reset' | 'preserved' | 'not_found'> {
    return this.conversationRepository.handleMissingProviderSession(id, missingProviderSessionId);
  }

  async beginTitleGeneration(id: string, expectedTitle: string): Promise<symbol | null> {
    const token = await this.conversationRepository.beginTitleGeneration(id, expectedTitle);
    if (token) this.notifyConversationViewsChanged();
    return token;
  }

  async completeTitleGeneration(id: string, token: symbol, title: string | null): Promise<boolean> {
    const changed = await this.conversationRepository.completeTitleGeneration(id, token, title);
    if (changed) this.notifyConversationViewsChanged();
    this.conversationRuntimes.scheduleTrim();
    return changed;
  }

  async renameConversation(id: string, title: string): Promise<void> {
    await this.conversationRepository.rename(id, title);
    this.notifyConversationViewsChanged();
  }

  async setConversationUnread(id: string, unread: boolean): Promise<void> {
    await this.conversationRepository.setUnread(id, unread);
    this.notifyConversationViewsChanged();
  }

  async setConversationPinned(id: string, isPinned: boolean): Promise<void> {
    await this.conversationRepository.setPinned(id, isPinned);
    this.notifyConversationViewsChanged();
  }

  setConversationArchived(id: string, isArchived: boolean): Promise<(() => Promise<boolean>) | void> {
    return this.conversationArchives.setConversationArchived(id, isArchived);
  }

  archiveConversationsIf(
    ids: readonly string[],
    isEligible: (conversation: Readonly<ConversationMeta>) => boolean,
  ): Promise<readonly string[]> {
    return this.conversationArchives.archiveConversationsIf(ids, isEligible);
  }

  private async handleLinkedNoteRename(
    file: TAbstractFile,
    oldPath: string,
  ): Promise<void> {
    await this.conversationRepository.rewriteCurrentNotePaths(oldPath, file.path, {
      includeDescendants: file instanceof TFolder,
    });
    for (const runtime of this.conversationRuntimes.getAll()) {
      const rewrite = (path: string) => rewriteVaultPathAfterRename(path, oldPath, file.path, file instanceof TFolder) ?? path;
      runtime.rewriteLinkedVaultPaths(rewrite);
    }
    this.notifyConversationViewsChanged();
  }

  async updateConversation(id: string, updates: ConversationUpdate): Promise<void> {
    await this.conversationRepository.update(id, updates);
    this.notifyConversationViewsChanged();
  }

  async reconcileConversationModels(providerId: ProviderId): Promise<Conversation[]> {
    return this.conversationRepository
      ? this.conversationRepository.reconcileSelectedModels(providerId)
      : [];
  }

  async recoverMissingConversationModels(): Promise<Conversation[]> {
    return this.conversationRepository
      ? this.conversationRepository.recoverMissingSelectedModels()
      : [];
  }

  private notifyConversationViewsChanged(): void {
    for (const view of this.getAllViews()) {
      try {
        view.notifyConversationListChanged();
      } catch {
        // A detached view must not turn a committed write into a failed operation.
      }
    }
  }

  notifyProviderChatOptionsChanged(providerId: ProviderId): Promise<void> {
    const reconcileAndRefresh = async (): Promise<void> => {
      let didReconcile = false;
      try {
        const changedConversations = await this.reconcileConversationModels(providerId);
        didReconcile = true;
        if (changedConversations.length > 0) {
          this.notifyConversationViewsChanged();
        }
      } catch (error) {
        new Notice(
          error instanceof Error
            ? `Failed to reconcile ${ProviderRegistry.getProviderDisplayName(providerId)} models: ${error.message}`
            : `Failed to reconcile ${ProviderRegistry.getProviderDisplayName(providerId)} models.`,
        );
      }
      if (didReconcile) {
        const failures: unknown[] = [];
        for (const view of this.getAllViews()) {
          try {
            view.refreshModelSelector(providerId);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length) throw new AggregateError(failures, 'Model selector refresh failed.');
      }
    };

    this.providerChatOptionsChangeTail = this.providerChatOptionsChangeTail.then(
      reconcileAndRefresh,
      reconcileAndRefresh,
    );
    return this.providerChatOptionsChangeTail;
  }

  async getConversationById(id: string): Promise<Conversation | null> {
    return this.conversationRepository.getById(id);
  }

  async readNativeHistoryRevision(id: string): Promise<string | null> {
    return this.conversationRepository.readNativeHistoryRevision(id);
  }

  async reloadNativeHistory(id: string): Promise<Conversation | null> {
    return this.conversationRepository.reloadNativeHistory(id);
  }

  getCachedConversation(id: string): Conversation | null {
    return this.conversationRepository.getCachedConversation(id);
  }

  getConversationSync(id: string): Conversation | null {
    return this.conversationRepository.getSync(id);
  }

  findEmptyConversation(): Conversation | null {
    return this.conversationRepository.findEmpty();
  }

  getConversationList(): ConversationMeta[] {
    return this.conversationRepository.list();
  }

  isConversationDeleted(id: string): Promise<boolean> {
    return this.conversationRepository.isConversationDeleted(id);
  }

  listDeletedNativeSessionIds(providerId: ProviderId): Promise<string[]> {
    return this.conversationRepository.listDeletedNativeSessionIds(providerId);
  }

  private focusedChatLeaf(leaves: WorkspaceLeaf[]): WorkspaceLeaf | undefined {
    if (!this.chatViewClass || !leaves.length) return undefined;
    const active = this.app.workspace.getActiveViewOfType?.(this.chatViewClass);
    return active ? leaves.find(leaf => leaf.view === active) : undefined;
  }

  getActiveModelSelection() {
    const tab = this.getView()?.getActiveTab();
    if (!tab) return null;
    const conversation = tab.conversationId ? this.getConversationSync(tab.conversationId) : null;
    if (!conversation) return {
      providerId: tab.providerId, model: tab.draftModel,
      ...(tab.session?.explicitDraftModel ? { explicitDraft: true } : {}),
    };
    const providerId = conversation.providerId;
    return {
      providerId,
      model: ProviderRegistry.isEnabled(providerId, this.settings)
        ? resolveConversationModel(this.settings, providerId, conversation).model
        : null,
    };
  }

  getView(): ClaudianView | null {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDIAN);
    const focused = this.focusedChatLeaf(leaves);
    if (focused && isClaudianView(focused.view)) return focused.view;
    return leaves.map(leaf => leaf.view).find(isClaudianView) ?? null;
  }

  getAllViews(): ClaudianView[] {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDIAN);
    return leaves.map(leaf => leaf.view).filter(isClaudianView);
  }

  findConversationAcrossViews(conversationId: string): { view: ClaudianView; tabId: string } | null {
    for (const view of this.getAllViews()) {
      const tabManager = view.getTabManager();
      if (!tabManager) continue;

      const tabs = tabManager.getAllTabs();
      for (const tab of tabs) {
        if (tab.conversationId === conversationId) {
          return { view, tabId: tab.id };
        }
      }
    }
    return null;
  }

}
