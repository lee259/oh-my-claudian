import type { App, Plugin, SettingDefinitionItem } from 'obsidian';
import { Notice, Platform, PluginSettingTab, Setting } from 'obsidian';
import { type ComponentChild,h } from 'preact';

import type { SettingsFeatureHost } from '@/features/settings/SettingsFeatureHost';

import { checkObsidianCli, getBundledObsidianCli } from '../../core/obsidian/ObsidianCliCheck';
import {
  getHiddenProviderCommands,
  normalizeHiddenCommandList,
} from '../../core/providers/commands/hiddenCommands';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '../../core/providers/ProviderSettingsCoordinator';
import { ProviderWorkspaceRegistry } from '../../core/providers/ProviderWorkspaceRegistry';
import type { ProviderCapabilities, ProviderId } from '../../core/providers/types';
import { AgentSkillRepository } from '../../core/skills/AgentSkillRepository';
import type { ChatViewPlacement } from '../../core/types/settings';
import {
  getAvailableLocales,
  getLocale,
  getLocaleDisplayName,
  resolveLocale,
  setLocale,
  t,
} from '../../i18n/i18n';
import type { Locale, TranslationKey } from '../../i18n/types';
import { AgentSkillManagementCoordinator } from '../../shared/settings/AgentSkillManagementCoordinator';
import {
  AgentSkillSettings,
  destroyAgentSkillSettings,
} from '../../shared/settings/AgentSkillSettings';
import { destroyCliInstallationCards } from '../../shared/settings/CliInstallationCard';
import { destroyCliLifecycleSections } from '../../shared/settings/CliLifecycleSection';
import { CustomModelOverridesView } from '../../shared/settings/CustomModelOverridesView';
import {
  destroyEnvironmentSettingsSections,
  type EnvironmentSettingsSectionHandle,
  renderEnvironmentSettingsSection,
} from '../../shared/settings/EnvironmentSettingsSection';
import { GeneralGettingStartedView } from '../../shared/settings/GeneralGettingStartedView';
import {
  GeneralSettingsLayout,
  type GeneralSettingsSection,
} from '../../shared/settings/GeneralSettingsLayout';
import { destroyHostnameCliPathSettings } from '../../shared/settings/HostnameCliPathSetting';
import { HotkeySettingsView } from '../../shared/settings/HotkeySettingsView';
import { destroyMcpSettingsManagers } from '../../shared/settings/McpSettingsManager';
import { NavigationMappingsView } from '../../shared/settings/NavigationMappingsView';
import { ProviderCapabilityMatrixView } from '../../shared/settings/ProviderCapabilityMatrixView';
import { destroyProviderEnablementSettings } from '../../shared/settings/ProviderEnablementSetting';
import { destroyProviderWarnings } from '../../shared/settings/ProviderModelEnablementWarning';
import { destroyProviderModelPickers } from '../../shared/settings/ProviderModelPicker';
import { destroyProviderReadinessPanels } from '../../shared/settings/ProviderReadinessPanel';
import { frameSettingsGroups } from '../../shared/settings/SettingsGroups';
import { SettingsSelectListView } from '../../shared/settings/SettingsSelectListView';
import { SettingsSliderView } from '../../shared/settings/SettingsSliderView';
import {
  getSettingsTabContentId,
  SettingsTabBar,
  type SettingsTabDefinition,
} from '../../shared/settings/SettingsTabBar';
import { SettingsTextFieldsView } from '../../shared/settings/SettingsTextFieldsView';
import { SettingsToggleListView } from '../../shared/settings/SettingsToggleListView';
import { SkillMigrationView } from '../../shared/settings/SkillMigrationView';
import { createPreactRoot, type PreactRoot } from '../../shared/ui/PreactRoot';
import { parseEnvironmentVariables } from '../../utils/env';
import { getObsidianLanguage } from '../../utils/obsidianCompat';
import { getVaultPath } from '../../utils/path';
import {
  MAX_WARM_AGENT_PROCESSES,
  MIN_WARM_AGENT_PROCESSES,
} from '../chat/execution/WarmExecutionPool';
import { buildNavMappingText, parseNavMappings } from './keyboardNavigation';
import { OfficialSkillManager } from './OfficialSkillManager';
import { OfficialSkillsView } from './OfficialSkillsView';
import { mountProviderCliUpdateCheck } from './ProviderCliUpdates';
import { ProviderSettingsBrowser } from './ProviderSettingsBrowser';

type SettingsTabId = string;
type CapabilityMatrixKey = keyof Pick<
  ProviderCapabilities,
  | 'supportsPlanMode'
  | 'supportsRewind'
  | 'supportsFork'
  | 'supportsNativeHistory'
  | 'supportsProviderCommands'
  | 'supportsImageAttachments'
  | 'supportsMcpTools'
  | 'supportsTurnSteer'
  | 'supportsResponseThroughput'
>;

const PROVIDER_CAPABILITY_ROWS: ReadonlyArray<{
  key: CapabilityMatrixKey;
  label: TranslationKey;
}> = [
  { key: 'supportsPlanMode', label: 'settings.capabilityMatrix.rows.planMode' },
  { key: 'supportsRewind', label: 'settings.capabilityMatrix.rows.rewind' },
  { key: 'supportsFork', label: 'settings.capabilityMatrix.rows.fork' },
  { key: 'supportsNativeHistory', label: 'settings.capabilityMatrix.rows.nativeHistory' },
  { key: 'supportsProviderCommands', label: 'settings.capabilityMatrix.rows.providerCommands' },
  { key: 'supportsImageAttachments', label: 'settings.capabilityMatrix.rows.imageAttachments' },
  { key: 'supportsMcpTools', label: 'settings.capabilityMatrix.rows.mcpTools' },
  { key: 'supportsTurnSteer', label: 'settings.capabilityMatrix.rows.turnSteer' },
  { key: 'supportsResponseThroughput', label: 'settings.capabilityMatrix.rows.responseThroughput' },
];
type AppWithCommands = App & {
  commands?: {
    executeCommandById: (id: string) => boolean;
  };
};
type ObsidianHotkey = { modifiers: string[]; key: string };
type ObsidianHotkeyManager = {
  customKeys?: Record<string, ObsidianHotkey[] | undefined>;
  defaultKeys?: Record<string, ObsidianHotkey[] | undefined>;
};
type ObsidianHotkeyTab = {
  searchInputEl?: HTMLInputElement;
  searchComponent?: { inputEl?: HTMLInputElement };
  updateHotkeyVisibility?: () => void;
};
type ObsidianSettingsController = {
  activeTab?: ObsidianHotkeyTab;
  open: () => void;
  openTabById: (id: string) => void;
};
type AppWithHotkeyInternals = App & {
  hotkeyManager?: ObsidianHotkeyManager;
  setting?: ObsidianSettingsController;
};

function formatHotkey(hotkey: ObsidianHotkey): string {
  const isMac = Platform.isMacOS;
  const modMap: Record<string, string> = isMac
    ? { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' }
    : { Mod: 'Ctrl', Ctrl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Meta: 'Win' };

  const mods = hotkey.modifiers.map((modifier) => modMap[modifier] || modifier);
  const key = hotkey.key.length === 1 ? hotkey.key.toUpperCase() : hotkey.key;

  return isMac ? [...mods, key].join('') : [...mods, key].join('+');
}

function openHotkeySettings(app: App): void {
  const setting = (app as AppWithHotkeyInternals).setting;
  if (!setting) {
    return;
  }

  setting.open();
  setting.openTabById('hotkeys');
  window.setTimeout(() => {
    const tab = setting.activeTab;
    if (!tab) {
      return;
    }

    const searchEl = tab.searchInputEl ?? tab.searchComponent?.inputEl;
    if (!searchEl) {
      return;
    }

    searchEl.value = 'Oh My Claudian';
    tab.updateHotkeyVisibility?.();
  }, 100);
}

function getHotkeyForCommand(app: App, commandId: string): string | null {
  const hotkeyManager = (app as AppWithHotkeyInternals).hotkeyManager;
  if (!hotkeyManager) return null;

  const customHotkeys = hotkeyManager.customKeys?.[commandId];
  const defaultHotkeys = hotkeyManager.defaultKeys?.[commandId];
  const hotkeys = customHotkeys && customHotkeys.length > 0 ? customHotkeys : defaultHotkeys;

  if (!hotkeys || hotkeys.length === 0) return null;

  return hotkeys.map(formatHotkey).join(', ');
}

export class ClaudianSettingTab extends PluginSettingTab {
  plugin: SettingsFeatureHost;
  private activeTab: SettingsTabId = 'general';
  private activeProviderTab: ProviderId | null = null;
  private refreshTitleModelOptions: (() => void) | null = null;
  private displayGeneration = 0;
  private customContextLimitRefreshTimer: number | null = null;
  private readonly pendingCustomContextLimitRefreshProviders = new Set<ProviderId>();
  private readonly agentSkillCoordinator: AgentSkillManagementCoordinator;
  private settingsTabsRoot: PreactRoot | null = null;
  private officialSkillsRoot: PreactRoot | null = null;
  private skillMigrationRoot: PreactRoot | null = null;
  private providerBrowserRoot: PreactRoot | null = null;
  private providerListScrollTop = 0;
  private providerSearchQuery = '';
  private providerEnabledOnly = false;
  private providerShowDisabled = false;
  private generalSettingsRoot: PreactRoot | null = null;
  private generalGettingStartedRoot: PreactRoot | null = null;
  private generalCapabilityMatrixRoot: PreactRoot | null = null;
  private generalDisplayRoot: PreactRoot | null = null;
  private generalHotkeysRoot: PreactRoot | null = null;
  private generalEnvironmentHandle: EnvironmentSettingsSectionHandle | null = null;
  private generalNavigationMappingsRoot: PreactRoot | null = null;
  private readonly generalControlRoots = new Set<PreactRoot>();
  private disposeCliUpdates: (() => void) | null = null;
  private readonly customModelOverrideRoots = new Map<HTMLElement, PreactRoot>();

  constructor(app: App, plugin: SettingsFeatureHost & Plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.agentSkillCoordinator = new AgentSkillManagementCoordinator(
      new AgentSkillRepository(plugin.storage.getAdapter()),
      () => plugin.notifyAgentSkillsChanged(),
    );
  }

  /**
   * Declarative settings definitions for Obsidian 1.13.0+ settings search.
   * Claudian still builds its settings imperatively in display(); this empty
   * array satisfies the contract so the tab is registered in search.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [];
  }

  private disposeRenderedTree(): void {
    if (this.customContextLimitRefreshTimer !== null) {
      window.clearTimeout(this.customContextLimitRefreshTimer);
      this.customContextLimitRefreshTimer = null;
    }
    this.officialSkillsRoot?.unmount();
    this.officialSkillsRoot = null;
    this.skillMigrationRoot?.unmount();
    this.skillMigrationRoot = null;
    this.disposeCliUpdates?.();
    this.disposeCliUpdates = null;
    this.agentSkillCoordinator.resetSubscriptions();
    this.unmountCustomModelOverrideRoots();
    destroyEnvironmentSettingsSections(this.containerEl);
    destroyAgentSkillSettings(this.containerEl);
    destroyCliLifecycleSections(this.containerEl);
    destroyMcpSettingsManagers(this.containerEl);
    destroyProviderEnablementSettings(this.containerEl);
    destroyProviderWarnings(this.containerEl);
    destroyHostnameCliPathSettings(this.containerEl);
    destroyProviderModelPickers(this.containerEl);
    destroyProviderReadinessPanels(this.containerEl);
    destroyCliInstallationCards(this.containerEl);
    this.generalGettingStartedRoot?.unmount();
    this.generalGettingStartedRoot = null;
    this.generalCapabilityMatrixRoot?.unmount();
    this.generalCapabilityMatrixRoot = null;
    this.generalDisplayRoot?.unmount();
    this.generalDisplayRoot = null;
    for (const root of this.generalControlRoots) {
      root.unmount();
    }
    this.generalControlRoots.clear();
    this.generalHotkeysRoot?.unmount();
    this.generalHotkeysRoot = null;
    this.generalEnvironmentHandle?.destroy();
    this.generalEnvironmentHandle = null;
    this.generalNavigationMappingsRoot?.unmount();
    this.generalNavigationMappingsRoot = null;
    this.generalSettingsRoot?.unmount();
    this.generalSettingsRoot = null;
    this.settingsTabsRoot?.unmount();
    this.settingsTabsRoot = null;
    this.providerBrowserRoot?.unmount();
    this.providerBrowserRoot = null;
    this.refreshTitleModelOptions = null;
  }

  hide(): void {
    this.displayGeneration += 1;
    this.disposeRenderedTree();
  }

  display(): void {
    this.renderSettings();
  }

  private renderSettings(): void {
    this.disposeRenderedTree();
    const displayGeneration = ++this.displayGeneration;
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('claudian-settings', 'oh-my-claudian-settings');

    setLocale(resolveLocale(this.plugin.settings.locale, getObsidianLanguage()));

    const providerTabs = ProviderRegistry.getRegisteredProviderIds();
    const tabIds: SettingsTabId[] = ['general', 'providers', 'skills'];
    if (!tabIds.includes(this.activeTab)) {
      this.activeTab = 'general';
    }
    if (this.activeProviderTab && !providerTabs.includes(this.activeProviderTab)) {
      this.activeProviderTab = null;
    }

    containerEl.createSpan({
      cls: 'claudian-sr-only',
      text: t('settings.title'),
      attr: { id: 'claudian-settings-tabs-label' },
    });
    const tabBar = containerEl.createDiv({ cls: 'claudian-settings-tabs' });
    tabBar.setAttribute('role', 'tablist');
    tabBar.setAttribute('aria-labelledby', 'claudian-settings-tabs-label');
    const tabContents = new Map<SettingsTabId, HTMLDivElement>();
    const providerContents = new Map<ProviderId, HTMLDivElement>();
    const renderedProviderTabs = new Set<ProviderId>();
    let skillsRendered = false;

    const renderSkills = (): void => {
      const content = tabContents.get('skills');
      if (!content || skillsRendered) return;
      skillsRendered = true;
      const sources = content.createDiv({ cls: 'claudian-skill-sources' });
      const official = sources.createDiv();
      const migration = sources.createDiv();
      const library = content.createDiv();
      // Keep the library mounted so navigation preserves its search and selection.
      for (const [host, sibling] of [[official, migration], [migration, official]]) {
        host.addEventListener('toggle', event => {
          const page = host.querySelector('details');
          if (!page || event.target !== page) return;
          sibling.hidden = library.hidden = page.open;
          sources.toggleClass('is-open', page.open);
        }, true);
        host.addEventListener('keydown', event => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
          const page = host.querySelector('details');
          if (!page?.open) return;
          event.preventDefault();
          event.stopPropagation();
          page.open = false;
          page.querySelector('summary')?.focus();
        });
      }
      this.officialSkillsRoot = createPreactRoot(official);
      const shared = new AgentSkillSettings(library, this.agentSkillCoordinator, this.app);
      this.officialSkillsRoot.render(h(OfficialSkillsView, {
        manager: new OfficialSkillManager(this.plugin),
        checkCli: signal => checkObsidianCli(getBundledObsidianCli(), getVaultPath(this.app), signal),
        onChanged: async (id) => {
          await Promise.all([this.plugin.notifyAgentSkillsChanged(id), shared.refresh()]);
        },
      }));
      this.skillMigrationRoot = createPreactRoot(migration);
      this.skillMigrationRoot.render(h(SkillMigrationView, {
        getService: async () => {
          const service = ProviderRegistry.createRegisteredSkillMigrationService(
            this.plugin.storage.getAdapter(),
          );
          if (!service) throw new Error('Skill migration unavailable');
          return service;
        },
        onCopy: async (name, markdown, files, directories, rootMode) => {
          const result = await this.agentSkillCoordinator.importPackage(name, markdown, files, directories, rootMode);
          if (result.refreshFailed) {
            new Notice(t('settings.agentSkills.savedRefreshFailed'));
          }
        },
      }));
    };

    const tabDefinitions: SettingsTabDefinition[] = [
      {
        id: 'general',
        label: t('settings.tabs.general'),
        contentId: getSettingsTabContentId('general'),
      },
      {
        id: 'providers',
        label: t('settings.tabs.providers'),
        contentId: getSettingsTabContentId('providers'),
      },
      {
        id: 'skills',
        label: t('settings.agentSkills.sectionTitle'),
        contentId: getSettingsTabContentId('skills'),
      },
    ];

    const activateTab = (id: SettingsTabId): void => {
      this.activeTab = id;
      for (const tabId of tabIds) {
        const content = tabContents.get(tabId);
        const isActive = tabId === id;
        content?.toggleClass('claudian-settings-tab-content--active', isActive);
        if (content) {
          content.hidden = !isActive;
        }
      }
      if (id === 'providers' && this.activeProviderTab) {
        void renderProviderTab(this.activeProviderTab);
      }
      if (id === 'skills') renderSkills();
    };

    this.settingsTabsRoot = createPreactRoot(tabBar);
    this.settingsTabsRoot.render(h(SettingsTabBar, {
      tabs: tabDefinitions,
      initialActiveTabId: this.activeTab,
      onTabChange: activateTab,
    }));

    const renderProviderTab = async (providerId: ProviderId): Promise<void> => {
      if (renderedProviderTabs.has(providerId)) {
        return;
      }
      renderedProviderTabs.add(providerId);

      const content = providerContents.get(providerId);
      if (!content) {
        return;
      }
      this.unmountCustomModelOverrideRoots(content);
      destroyEnvironmentSettingsSections(content);
      destroyAgentSkillSettings(content);
      destroyCliLifecycleSections(content);
      destroyMcpSettingsManagers(content);
      destroyProviderEnablementSettings(content);
      destroyProviderWarnings(content);
      destroyHostnameCliPathSettings(content);
      destroyProviderModelPickers(content);
      destroyProviderReadinessPanels(content);
      destroyCliInstallationCards(content);
      content.empty();
      content.createDiv({
        cls: 'claudian-settings-provider-loading',
        text: t('settings.loadingProvider', { provider: ProviderRegistry.getProviderDisplayName(providerId) }),
      });

      try {
        await ProviderWorkspaceRegistry.ensureInitialized(
          this.plugin.providerHost,
          providerId,
          'settings-tab',
        );
        await ProviderWorkspaceRegistry.prepareSettings(providerId);
        if (displayGeneration !== this.displayGeneration) {
          return;
        }

        destroyCliLifecycleSections(content);
        destroyEnvironmentSettingsSections(content);
        destroyAgentSkillSettings(content);
        destroyMcpSettingsManagers(content);
        destroyProviderEnablementSettings(content);
        destroyProviderWarnings(content);
        destroyHostnameCliPathSettings(content);
        destroyProviderModelPickers(content);
        destroyProviderReadinessPanels(content);
        destroyCliInstallationCards(content);
        content.empty();
        const renderer = ProviderWorkspaceRegistry.getSettingsTabRenderer(providerId);
        if (!renderer) {
          content.createDiv({ text: t('settings.providerSettings.unavailable') });
          return;
        }
        renderer.render(content, {
          plugin: this.plugin.providerHost,
          renderHiddenProviderCommandSetting: (
            target,
            targetProviderId,
            copy,
          ) => this.renderHiddenProviderCommandSetting(target, targetProviderId, copy),
          notifyProviderModelOptionsChanged: (changedProviderId) => {
            this.notifyProviderModelOptionsChanged(changedProviderId);
          },
          renderCustomContextLimits: (target, targetProviderId) => (
            this.renderCustomContextLimits(target, targetProviderId)
          ),
        });
        frameSettingsGroups(content);
      } catch (error) {
        if (displayGeneration !== this.displayGeneration) {
          return;
        }
        renderedProviderTabs.delete(providerId);
        this.unmountCustomModelOverrideRoots(content);
        destroyEnvironmentSettingsSections(content);
        destroyAgentSkillSettings(content);
        destroyCliLifecycleSections(content);
        destroyMcpSettingsManagers(content);
        destroyProviderEnablementSettings(content);
        destroyProviderWarnings(content);
        destroyHostnameCliPathSettings(content);
        destroyProviderModelPickers(content);
        destroyProviderReadinessPanels(content);
        destroyCliInstallationCards(content);
        content.empty();
        const message = error instanceof Error ? error.message : 'Unknown error';
        content.createDiv({
          cls: 'claudian-setting-validation claudian-setting-validation-error',
          text: t('settings.providerSettings.loadFailed', { message }),
        });
      }
    };

    for (const id of tabIds) {
      const content = containerEl.createDiv({
        cls: [
          'claudian-settings-tab-content',
          id === 'general'
            ? 'claudian-settings-general'
            : id === 'providers'
              ? 'claudian-settings-providers'
              : 'claudian-settings-skills',
          id === this.activeTab ? 'claudian-settings-tab-content--active' : '',
        ].filter(Boolean).join(' '),
      });
      content.id = getSettingsTabContentId(id);
      content.setAttribute('role', 'tabpanel');
      content.setAttribute('aria-labelledby', `claudian-settings-tab-${id}`);
      content.hidden = id !== this.activeTab;
      tabContents.set(id, content);
    }

    const providersContent = tabContents.get('providers');
    if (providersContent) {
      const browserMount = providersContent.createDiv();
      for (const providerId of providerTabs) {
        const content = providersContent.createDiv({
          cls: `claudian-settings-provider-content${providerId === this.activeProviderTab ? ' claudian-settings-provider-content--active' : ''}`,
        });
        content.id = getSettingsTabContentId(`provider-${providerId}`);
        content.setAttribute('role', 'region');
        content.setAttribute('aria-labelledby', `claudian-settings-provider-title-${providerId}`);
        content.hidden = providerId !== this.activeProviderTab;
        providerContents.set(providerId, content);
      }

      const selectProvider = (providerId: ProviderId | null): void => {
        if (providerId && !providerTabs.includes(providerId)) return;
        if (providerId) this.providerListScrollTop = containerEl.scrollTop;
        this.activeProviderTab = providerId;
        for (const [id, content] of providerContents) {
          const isActive = id === providerId;
          content.toggleClass('claudian-settings-provider-content--active', isActive);
          content.hidden = !isActive;
        }
        renderBrowser();
        containerEl.scrollTop = providerId ? 0 : this.providerListScrollTop;
        if (providerId) void renderProviderTab(providerId);
      };
      const renderBrowser = (): void => {
        this.providerBrowserRoot?.render(h(ProviderSettingsBrowser, {
          providers: providerTabs.map(id => ({
            id,
            name: ProviderRegistry.getProviderDisplayName(id),
            enabled: ProviderRegistry.isEnabled(id, this.plugin.settings),
            icon: ProviderRegistry.getChatUIConfig(id).getProviderIcon?.(),
          })),
          activeProviderId: this.activeProviderTab,
          query: this.providerSearchQuery,
          enabledOnly: this.providerEnabledOnly,
          showDisabled: this.providerShowDisabled,
          onEnabledOnlyChange: (enabledOnly: boolean) => {
            this.providerEnabledOnly = enabledOnly;
            renderBrowser();
          },
          onShowDisabledChange: (showDisabled: boolean) => {
            this.providerShowDisabled = showDisabled;
            renderBrowser();
          },
          onQueryChange: (query: string) => {
            this.providerSearchQuery = query;
            renderBrowser();
          },
          onSelect: selectProvider,
          onBack: () => selectProvider(null),
        }));
      };
      this.providerBrowserRoot = createPreactRoot(browserMount);
      renderBrowser();
    }

    this.renderGeneralTab(tabContents.get('general')!);
    if (this.activeTab === 'skills') renderSkills();

    if (this.activeTab === 'providers' && this.activeProviderTab) {
      void renderProviderTab(this.activeProviderTab);
    }
  }

  private mountGeneralControl(container: HTMLElement, view: ComponentChild): PreactRoot {
    const root = createPreactRoot(container);
    this.generalControlRoots.add(root);
    root.render(view);
    return root;
  }

  private renderGeneralTab(container: HTMLElement): void {
    this.mountGeneralControl(container.createDiv(), h(SettingsSelectListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'interface-language',
        name: t('settings.language.name'),
        description: t('settings.language.desc'),
        value: this.plugin.settings.locale,
        options: [
          { value: '', label: t('settings.language.followObsidian') },
          ...getAvailableLocales().map(locale => ({
            value: locale,
            label: getLocaleDisplayName(locale),
          })),
        ],
      }],
      onChange: async (id, value) => {
        if (id !== 'interface-language') return;
        const locale = value as Locale;
        try {
          await this.plugin.mutateSettings((settings) => {
            settings.locale = locale;
          });
        } finally {
          // A rejected save keeps the committed locale; project it back either way.
          const nextLocale = resolveLocale(this.plugin.settings.locale, getObsidianLanguage());
          const localeChanged = getLocale() !== nextLocale;
          setLocale(nextLocale);
          if (localeChanged) {
            for (const view of this.plugin.getAllViews()) {
              view.refreshComposerLocale();
            }
          }
          this.renderSettings();
        }
      },
    }));

    const sections: readonly GeneralSettingsSection[] = [
      {
        id: 'getting-started',
        title: t('settings.gettingStarted.title'),
        description: t('settings.gettingStarted.desc'),
      },
      {
        id: 'capability-matrix',
        title: t('settings.capabilityMatrix.title'),
        description: t('settings.capabilityMatrix.desc'),
      },
      { id: 'setup', title: t('settings.setup') },
      { id: 'display', title: t('settings.display') },
      { id: 'conversations', title: t('settings.conversations') },
      { id: 'content', title: t('settings.content') },
      { id: 'input', title: t('settings.input') },
      { id: 'hotkeys', title: t('settings.hotkeys') },
      { id: 'environment', title: t('settings.environment') },
      {
        id: 'diagnostics',
        title: t('settings.diagnostics.title'),
        description: t('settings.diagnostics.desc'),
      },
      { id: 'advanced', title: t('common.advanced') },
    ];
    const sectionContainers = new Map<string, HTMLElement>();
    this.generalSettingsRoot?.unmount();
    this.generalSettingsRoot = createPreactRoot(container.createDiv({
      cls: 'claudian-settings-general-layout-host',
    }));
    this.generalSettingsRoot.render(h(GeneralSettingsLayout, {
      sections,
      onSectionMount: (id, element) => {
        if (element) {
          sectionContainers.set(id, element);
        } else {
          sectionContainers.delete(id);
        }
      },
    }));

    if (sections.some(section => !sectionContainers.has(section.id))) {
      return;
    }

    const section = (id: string): HTMLElement => sectionContainers.get(id)!;
    const gettingStarted = section('getting-started');
    this.generalGettingStartedRoot?.unmount();
    this.generalGettingStartedRoot = createPreactRoot(gettingStarted);
    this.generalGettingStartedRoot.render(h(GeneralGettingStartedView, {
      steps: [
        t('settings.gettingStarted.stepProvider'),
        t('settings.gettingStarted.stepReadiness'),
        t('settings.gettingStarted.stepChat'),
      ],
      actionLabel: t('settings.gettingStarted.openChat.button'),
      actionDescription: t('settings.gettingStarted.openChat.desc'),
      onOpenChat: () => {
        (this.plugin.app as { setting?: { close?: () => void } }).setting?.close?.();
        (this.plugin.app as AppWithCommands).commands
          ?.executeCommandById('oh-my-claudian:open-view');
      },
    }));

    this.generalCapabilityMatrixRoot?.unmount();
    this.generalCapabilityMatrixRoot = createPreactRoot(section('capability-matrix'));
    this.generalCapabilityMatrixRoot.render(h(ProviderCapabilityMatrixView, {
      providerLabel: t('settings.capabilityMatrix.provider'),
      supportedLabel: t('settings.capabilityMatrix.supported'),
      unsupportedLabel: t('settings.capabilityMatrix.unsupported'),
      rows: PROVIDER_CAPABILITY_ROWS.map(row => ({
        key: row.key,
        label: t(row.label),
      })),
      providers: ProviderRegistry.getRegisteredProviderIds().map(providerId => ({
        label: ProviderRegistry.getProviderDisplayName(providerId),
        supportedKeys: PROVIDER_CAPABILITY_ROWS
          .filter(row => ProviderRegistry.getCapabilities(providerId)[row.key])
          .map(row => row.key),
      })),
    }));

    // --- Workspace and layout ---

    const setup = section('setup');
    if (this.plugin.providerHost?.cliLifecycle) {
      this.disposeCliUpdates = mountProviderCliUpdateCheck(setup, this.app, this.plugin.providerHost.cliLifecycle);
    }
    this.mountGeneralControl(setup.createDiv(), h(SettingsSelectListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'chat-view-placement',
        name: t('settings.chatViewPlacement.name'),
        description: t('settings.chatViewPlacement.desc'),
        value: this.plugin.settings.chatViewPlacement,
        options: [
          { value: 'right-sidebar', label: t('settings.chatViewPlacement.rightSidebar') },
          { value: 'left-sidebar', label: t('settings.chatViewPlacement.leftSidebar') },
          { value: 'main-tab', label: t('settings.chatViewPlacement.mainTab') },
        ],
      }],
      onChange: async (id, value) => {
        if (id !== 'chat-view-placement') return;
        await this.plugin.mutateSettings((settings) => {
          settings.chatViewPlacement = value as ChatViewPlacement;
        });
      },
    }));

    // --- Chat display ---

    const display = section('display');
    this.generalDisplayRoot?.unmount();
    this.generalDisplayRoot = createPreactRoot(display.createDiv());
    this.generalDisplayRoot.render(h(SettingsToggleListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [
        {
          id: 'accessible-colors',
          name: t('settings.accessibleColors.name'),
          description: t('settings.accessibleColors.desc'),
          value: this.plugin.settings.accessibleColors === true,
        },
        {
          id: 'enable-zen-mode',
          name: t('settings.enableZenMode.name'),
          description: t('settings.enableZenMode.desc'),
          value: this.plugin.settings.enableZenMode !== false,
        },
        {
          id: 'enable-unfocused-notifications',
          name: t('settings.enableUnfocusedNotifications.name'),
          description: t('settings.enableUnfocusedNotifications.desc'),
          value: this.plugin.settings.enableUnfocusedNotifications === true,
        },
        {
          id: 'defer-math-rendering',
          name: t('settings.deferMathRenderingDuringStreaming.name'),
          description: t('settings.deferMathRenderingDuringStreaming.desc'),
          value: this.plugin.settings.deferMathRenderingDuringStreaming ?? true,
        },
        {
          id: 'expand-file-edits-by-default',
          name: t('settings.expandFileEditsByDefault.name'),
          description: t('settings.expandFileEditsByDefault.desc'),
          value: this.plugin.settings.expandFileEditsByDefault ?? false,
        },
      ],
      onChange: async (id, value) => {
        switch (id) {
          case 'accessible-colors':
            await this.plugin.mutateSettings(settings => { settings.accessibleColors = value; });
            return;
          case 'enable-zen-mode':
            await this.plugin.mutateSettings(settings => { settings.enableZenMode = value; });
            return;
          case 'enable-unfocused-notifications': {
            await this.plugin.mutateSettings(settings => { settings.enableUnfocusedNotifications = value; });
            if (value) {
              const win = this.containerEl.ownerDocument.defaultView as (Window & { Notification?: typeof Notification }) | null;
              if (typeof win?.Notification === 'function' && win.Notification.permission === 'default') {
                void win.Notification.requestPermission?.();
              }
            }
            return;
          }
          case 'defer-math-rendering':
            await this.plugin.mutateSettings((settings) => {
              settings.deferMathRenderingDuringStreaming = value;
            });
            return;
          case 'expand-file-edits-by-default':
            await this.plugin.mutateSettings((settings) => {
              settings.expandFileEditsByDefault = value;
            });
            return;
        }
      },
    }));

    this.mountGeneralControl(display.createDiv(), h(SettingsSelectListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'enable-auto-scroll',
        name: t('settings.enableAutoScroll.name'),
        description: t('settings.enableAutoScroll.desc'),
        value: this.plugin.settings.enableAutoScroll === false ? 'off'
          : this.plugin.settings.followReplyToEnd === true ? 'always' : 'prompt',
        options: [
          { value: 'off', label: t('settings.enableAutoScroll.off') },
          { value: 'prompt', label: t('settings.enableAutoScroll.prompt') },
          { value: 'always', label: t('settings.enableAutoScroll.always') },
        ],
      }],
      onChange: async (_id, value) => {
        await this.plugin.mutateSettings(settings => {
          settings.enableAutoScroll = value !== 'off';
          settings.followReplyToEnd = value === 'always';
        });
      },
    }));

    // --- Conversations ---

    this.mountGeneralControl(display.createDiv(), h(SettingsSliderView, {
      saveLabels: this.getSettingsSaveLabels(),
      name: t('settings.chatFontScale.name'),
      description: t('settings.chatFontScale.desc'),
      min: 80,
      max: 120,
      step: 5,
      value: this.plugin.settings.chatFontScale ?? 100,
      onChange: async (value) => {
        await this.plugin.mutateSettings(settings => { settings.chatFontScale = value; });
      },
    }));

    const conversations = section('conversations');
    this.mountGeneralControl(conversations.createDiv(), h(SettingsToggleListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'enable-auto-title-generation',
        name: t('settings.autoTitle.name'),
        description: t('settings.autoTitle.desc'),
        value: this.plugin.settings.enableAutoTitleGeneration,
      }],
      onChange: async (id, value) => {
        if (id !== 'enable-auto-title-generation') {
          return;
        }
        await this.plugin.mutateSettings((settings) => {
          settings.enableAutoTitleGeneration = value;
        });
        for (const view of this.plugin.getAllViews()) view.notifyConversationListChanged();
        this.renderSettings();
      },
    }));

    this.mountGeneralControl(conversations.createDiv(), h(SettingsSelectListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'session-auto-archive-after',
        name: t('settings.sessionAutoArchive.name'),
        description: t('settings.sessionAutoArchive.desc'),
        value: this.plugin.settings.sessionAutoArchiveAfter,
        options: [
          { value: 'off', label: t('settings.sessionAutoArchive.off') },
          { value: '7d', label: t('settings.sessionAutoArchive.days', { count: 7 }) },
          { value: '14d', label: t('settings.sessionAutoArchive.days', { count: 14 }) },
          { value: '30d', label: t('settings.sessionAutoArchive.days', { count: 30 }) },
        ],
      }],
      onChange: async (id, value) => {
        if (id !== 'session-auto-archive-after') return;
        await this.plugin.mutateSettings((settings) => {
          settings.sessionAutoArchiveAfter = value as typeof settings.sessionAutoArchiveAfter;
        });
        await this.plugin.runInactiveSessionArchive();
      },
    }));

    if (this.plugin.settings.enableAutoTitleGeneration) {
      this.mountGeneralControl(conversations.createDiv(), h(SettingsSelectListView, {
        saveLabels: this.getSettingsSaveLabels(),
        items: [{
          id: 'title-generation-language',
          name: t('settings.titleLanguage.name'),
          description: t('settings.titleLanguage.desc'),
          value: this.plugin.settings.titleGenerationLocale || '',
          options: [
            { value: '', label: t('settings.titleLanguage.followInterface') },
            ...getAvailableLocales().map(locale => ({
              value: locale,
              label: getLocaleDisplayName(locale),
            })),
          ],
        }],
        onChange: async (id, value) => {
          if (id !== 'title-generation-language') {
            return;
          }
          await this.plugin.mutateSettings((settings) => {
            settings.titleGenerationLocale = value;
          });
        },
      }));

      const titleModelRoot = this.mountGeneralControl(
        conversations.createDiv(),
        h(SettingsSelectListView, this.getTitleModelSelectProps()),
      );
      this.refreshTitleModelOptions = () => {
        titleModelRoot.render(h(SettingsSelectListView, this.getTitleModelSelectProps()));
      };
    }

    // --- Content ---

    const content = section('content');
    this.mountGeneralControl(content.createDiv(), h(SettingsToggleListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'auto-attach-focused-note',
        name: t('settings.autoAttachFocusedNote.name'),
        description: t('settings.autoAttachFocusedNote.desc'),
        value: this.plugin.settings.autoAttachFocusedNote !== false,
      }],
      onChange: async (_id, value) => {
        await this.plugin.mutateSettings(settings => { settings.autoAttachFocusedNote = value; });
        for (const view of this.plugin.getAllViews()) view.refreshAutoAttachSetting();
      },
    }));
    this.mountGeneralControl(content.createDiv(), h(SettingsTextFieldsView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [
        {
          id: 'user-name',
          name: t('settings.userName.name'),
          description: t('settings.userName.desc'),
          value: this.plugin.settings.userName,
          placeholder: t('settings.userName.name'),
        },
        {
          id: 'system-prompt',
          name: t('settings.systemPrompt.name'),
          description: t('settings.systemPrompt.desc'),
          value: this.plugin.settings.systemPrompt,
          placeholder: t('settings.systemPrompt.name'),
          kind: 'textarea',
          rows: 6,
          cols: 50,
        },
        {
          id: 'excluded-tags',
          name: t('settings.excludedTags.name'),
          description: t('settings.excludedTags.desc'),
          value: this.plugin.settings.excludedTags.join('\n'),
          placeholder: 'System\nprivate\ndraft',
          kind: 'textarea',
          rows: 4,
          cols: 30,
        },
        {
          id: 'media-folder',
          name: t('settings.mediaFolder.name'),
          description: t('settings.mediaFolder.desc'),
          value: this.plugin.settings.mediaFolder,
          placeholder: 'Attachments',
          className: 'claudian-settings-media-input',
        },
      ],
      onChange: async (id, value) => {
        let promptChanged = false;
        await this.plugin.mutateSettings((settings) => {
          switch (id) {
            case 'user-name':
              promptChanged = settings.userName !== value;
              settings.userName = value;
              break;
            case 'system-prompt':
              promptChanged = settings.systemPrompt !== value;
              settings.systemPrompt = value;
              break;
            case 'excluded-tags':
              settings.excludedTags = value
                .split(/\r?\n/)
                .map(entry => entry.trim().replace(/^#/, ''))
                .filter(entry => entry.length > 0);
              break;
            case 'media-folder':
              promptChanged = settings.mediaFolder !== value.trim();
              settings.mediaFolder = value.trim();
              break;
          }
        });
        if (promptChanged) await this.restartServiceForPromptChange();
      },
    }));

    this.mountGeneralControl(content.createDiv(), h(SettingsToggleListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'use-claudian-system-prompt',
        name: t('settings.useClaudianSystemPrompt.name'),
        description: t('settings.useClaudianSystemPrompt.desc'),
        value: this.plugin.settings.useClaudianSystemPrompt === true,
      }],
      onChange: async (id, value) => {
        if (id !== 'use-claudian-system-prompt') return;
        await this.plugin.mutateSettings((settings) => {
          settings.useClaudianSystemPrompt = value;
        });
        await this.restartServiceForPromptChange();
      },
    }));

    // --- Input ---

    const input = section('input');
    const requireEnterToSend = this.plugin.settings.requireCommandOrControlEnterToSend ?? false;
    let enterToSendRoot: PreactRoot | null = null;
    const renderEnterToSend = (enabled: boolean) => h(SettingsToggleListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'require-command-or-control-enter',
        name: t('settings.requireCommandOrControlEnterToSend.name'),
        description: t(enabled
          ? 'settings.requireCommandOrControlEnterToSend.descWhenRequired'
          : 'settings.requireCommandOrControlEnterToSend.descByDefault'),
        value: enabled,
      }],
      onChange: async (id, value) => {
        if (id !== 'require-command-or-control-enter') return;
        await this.plugin.mutateSettings((settings) => {
          settings.requireCommandOrControlEnterToSend = value;
        });
        enterToSendRoot?.render(renderEnterToSend(value));
      },
    });
    enterToSendRoot = this.mountGeneralControl(input.createDiv(), renderEnterToSend(requireEnterToSend));

    this.generalNavigationMappingsRoot?.unmount();
    this.generalNavigationMappingsRoot = createPreactRoot(input.createDiv());
    this.generalNavigationMappingsRoot.render(h(NavigationMappingsView, {
      name: t('settings.navMappings.name'),
      description: t('settings.navMappings.desc'),
      placeholder: buildNavMappingText(this.plugin.settings.keyboardNavigation),
      initialValue: buildNavMappingText(this.plugin.settings.keyboardNavigation),
      validate: (value) => parseNavMappings(value).error ?? null,
      onSave: async (value) => {
        const result = parseNavMappings(value);
        if (!result.settings) {
          return buildNavMappingText(this.plugin.settings.keyboardNavigation);
        }

        await this.plugin.mutateSettings((settings) => {
          settings.keyboardNavigation.scrollUpKey = result.settings!.scrollUp;
          settings.keyboardNavigation.scrollDownKey = result.settings!.scrollDown;
          settings.keyboardNavigation.focusInputKey = result.settings!.focusInput;
        });
        return buildNavMappingText(this.plugin.settings.keyboardNavigation);
      },
      onInvalid: (error) => {
        new Notice(`${t('common.error')}: ${error}`);
      },
    }));

    // --- Hotkeys ---

    const hotkeys = section('hotkeys');
    this.generalHotkeysRoot?.unmount();
    this.generalHotkeysRoot = createPreactRoot(hotkeys);
    this.generalHotkeysRoot.render(h(HotkeySettingsView, {
      items: [
        {
          id: 'inline-edit',
          label: t('settings.inlineEditHotkey.name'),
          hotkey: getHotkeyForCommand(this.app, 'oh-my-claudian:inline-edit'),
        },
        {
          id: 'open-chat',
          label: t('settings.openChatHotkey.name'),
          hotkey: getHotkeyForCommand(this.app, 'oh-my-claudian:open-view'),
        },
        {
          id: 'new-session',
          label: t('settings.newSessionHotkey.name'),
          hotkey: getHotkeyForCommand(this.app, 'oh-my-claudian:new-session'),
        },
        {
          id: 'new-tab',
          label: t('settings.newTabHotkey.name'),
          hotkey: getHotkeyForCommand(this.app, 'oh-my-claudian:new-tab'),
        },
        {
          id: 'close-tab',
          label: t('settings.closeTabHotkey.name'),
          hotkey: getHotkeyForCommand(this.app, 'oh-my-claudian:close-current-tab'),
        },
      ],
      onOpenSettings: () => openHotkeySettings(this.app),
    }));

    // --- Environment ---

    const environment = section('environment');
    this.generalEnvironmentHandle = renderEnvironmentSettingsSection({
      container: environment,
      plugin: this.plugin.providerHost,
      scope: 'shared',
      name: t('settings.sharedEnvironment.name'),
      desc: t('settings.sharedEnvironment.desc'),
      placeholder: 'PATH=/opt/homebrew/bin:/usr/local/bin\nHTTPS_PROXY=http://proxy.example.com:8080\nSSL_CERT_FILE=/path/to/cert.pem',
    });

    // --- Diagnostics ---

    const diagnostics = section('diagnostics');
    this.mountGeneralControl(diagnostics.createDiv(), h(SettingsToggleListView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'provider-diagnostic-logs-enabled',
        name: t('settings.diagnostics.logging.name'),
        description: t('settings.diagnostics.logging.desc'),
        value: this.plugin.settings.providerDiagnosticLogsEnabled === true,
      }],
      onChange: async (id, value) => {
        if (id !== 'provider-diagnostic-logs-enabled') return;
        await this.plugin.mutateSettings((settings) => {
          settings.providerDiagnosticLogsEnabled = value;
        });
      },
    }));
    this.mountGeneralControl(diagnostics.createDiv(), h(SettingsTextFieldsView, {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'provider-diagnostic-log-directory',
        name: t('settings.diagnostics.directory.name'),
        description: t('settings.diagnostics.directory.desc'),
        value: this.plugin.settings.providerDiagnosticLogDirectory ?? '',
        placeholder: t('settings.diagnostics.directory.placeholder'),
      }],
      onChange: async (id, value) => {
        if (id !== 'provider-diagnostic-log-directory') return;
        await this.plugin.mutateSettings((settings) => {
          settings.providerDiagnosticLogDirectory = value.trim();
        });
      },
    }));
    new Setting(diagnostics)
      .setName(t('settings.diagnostics.openFolder.name'))
      .setDesc(t('settings.diagnostics.openFolder.desc'))
      .addButton(button => button
        .setButtonText(t('settings.diagnostics.openFolder.button'))
        .onClick(() => {
          void this.plugin.openProviderDiagnosticLogDirectory().catch(() => {
            new Notice(t('settings.diagnostics.openFolder.error'));
          });
        }));

    // --- Advanced ---

    const advanced = section('advanced');
    this.mountGeneralControl(advanced.createDiv(), h(SettingsSliderView, {
      saveLabels: this.getSettingsSaveLabels(),
      name: t('settings.maxWarmAgentProcesses.name'),
      description: t('settings.maxWarmAgentProcesses.desc'),
      min: MIN_WARM_AGENT_PROCESSES,
      max: MAX_WARM_AGENT_PROCESSES,
      step: 1,
      value: this.plugin.settings.maxWarmAgentProcesses ?? 5,
      onChange: async (value) => {
        await this.plugin.mutateSettings((settings) => {
          settings.maxWarmAgentProcesses = value;
        });
        try {
          const reconciled = await this.plugin.warmExecutionPool.reconcileLimit();
          if (!reconciled) {
            new Notice(
              'The new concurrent running session limit will apply as busy sessions become idle.',
            );
          }
        } catch (error) {
          new Notice(
            error instanceof Error
              ? error.message
              : 'Failed to release excess warm agent processes.',
          );
        }
      },
    }));
  }

  private getTitleModelSelectProps() {
    const settingsBag = this.plugin.settings as unknown as Record<string, unknown>;
    const titleModel = this.plugin.settings.titleGenerationModel;
    const choices = ProviderRegistry.getTitleGenerationModelOptions(settingsBag);
    if (titleModel && !choices.some(option => option.value === titleModel)) {
      choices.push({ value: titleModel, label: t('chat.modelPicker.modelUnavailable') + ' · ' + titleModel });
    }
    return {
      saveLabels: this.getSettingsSaveLabels(),
      items: [{
        id: 'title-generation-model',
        name: t('settings.titleModel.name'),
        description: t('settings.titleModel.desc'),
        value: this.plugin.settings.titleGenerationModel || '',
        options: [
          { value: '', label: t('settings.titleModel.auto') },
          ...choices,
        ],
      }],
      onChange: async (id: string, value: string) => {
        if (id !== 'title-generation-model') return;
        await this.plugin.mutateSettings((settings) => {
          ProviderSettingsCoordinator.applyTitleGenerationModelSelection(settings, value);
        });
      },
    };
  }

  private getSettingsSaveLabels() {
    return {
      saving: t('settings.saveFeedback.saving'),
      saved: t('settings.saveFeedback.saved'),
      error: t('settings.saveFeedback.error'),
    };
  }

  private notifyProviderModelOptionsChanged(providerId: ProviderId): void {
    this.plugin.notifyProviderChatOptionsChanged(providerId);
    this.refreshTitleModelOptions?.();
  }

  private scheduleCustomContextLimitRefresh(providerId: ProviderId): void {
    this.pendingCustomContextLimitRefreshProviders.add(providerId);
    if (this.customContextLimitRefreshTimer !== null) {
      window.clearTimeout(this.customContextLimitRefreshTimer);
    }
    this.customContextLimitRefreshTimer = window.setTimeout(() => {
      this.customContextLimitRefreshTimer = null;
      const providers = Array.from(this.pendingCustomContextLimitRefreshProviders);
      this.pendingCustomContextLimitRefreshProviders.clear();
      for (const pendingProviderId of providers) {
        this.notifyProviderModelOptionsChanged(pendingProviderId);
      }
    }, 150);
  }

  private renderHiddenProviderCommandSetting(
    container: HTMLElement,
    providerId: ProviderId,
    copy: { name: string; desc: string; placeholder: string },
  ): void {
    new Setting(container)
      .setName(copy.name)
      .setDesc(copy.desc)
      .addTextArea((text) => {
        text
          .setPlaceholder(copy.placeholder)
          .setValue(getHiddenProviderCommands(this.plugin.settings, providerId).join('\n'))
          .onChange(async (value) => {
            await this.plugin.mutateSettings((settings) => {
              settings.hiddenProviderCommands = {
                ...settings.hiddenProviderCommands,
                [providerId]: normalizeHiddenCommandList(value.split(/\r?\n/)),
              };
            });
            this.plugin.getView()?.updateHiddenProviderCommands();
          });
        text.inputEl.rows = 4;
        text.inputEl.cols = 30;
      });
  }

  private renderCustomContextLimits(container: HTMLElement, providerId: ProviderId): void {
    this.unmountCustomModelOverrideRoots(container);

    const uniqueModelIds = new Set<string>();
    const envVars = parseEnvironmentVariables(
      this.plugin.getActiveEnvironmentVariables(providerId),
    );
    for (const modelId of ProviderRegistry.getChatUIConfig(providerId).getCustomModelIds(envVars)) {
      uniqueModelIds.add(modelId);
    }

    if (uniqueModelIds.size === 0) {
      container.empty();
      return;
    }

    const models = [...uniqueModelIds].map(modelId => ({
      modelId,
      alias: this.plugin.settings.customModelAliases?.[modelId] ?? '',
      contextLimit: this.plugin.settings.customContextLimits?.[modelId],
    }));
    const root = createPreactRoot(container);
    this.customModelOverrideRoots.set(container, root);
    root.render(h(CustomModelOverridesView, {
      idPrefix: `claudian-${providerId}`,
      title: t('settings.customModelOverrides.name'),
      description: t('settings.customModelOverrides.desc'),
      aliasLabel: t('settings.customModelAliases.placeholder'),
      contextLimitLabel: t('settings.customContextLimits.name'),
      aliasPlaceholder: t('settings.customModelAliases.placeholder'),
      contextLimitPlaceholder: '200k',
      invalidContextLimitMessage: t('settings.customContextLimits.invalid'),
      saveLabels: this.getSettingsSaveLabels(),
      items: models,
      onSaveAlias: async (modelId, value) => {
        await this.plugin.mutateSettings((settings) => {
          settings.customModelAliases ??= {};
          if (value) {
            settings.customModelAliases[modelId] = value;
          } else {
            delete settings.customModelAliases[modelId];
          }
        });
        this.notifyProviderModelOptionsChanged(providerId);
      },
      onSaveContextLimit: async (modelId, value) => {
        await this.plugin.mutateSettings((settings) => {
          settings.customContextLimits ??= {};
          if (value === null) {
            delete settings.customContextLimits[modelId];
          } else {
            settings.customContextLimits[modelId] = value;
          }
        });
        this.scheduleCustomContextLimitRefresh(providerId);
      },
    }));
  }

  private unmountCustomModelOverrideRoots(container?: HTMLElement): void {
    for (const [rootContainer, root] of this.customModelOverrideRoots) {
      if (container && rootContainer !== container && !container.contains(rootContainer)) {
        continue;
      }
      root.unmount();
      this.customModelOverrideRoots.delete(rootContainer);
    }
  }

  private async restartServiceForPromptChange(): Promise<void> {
    try {
      await this.plugin.providerHost.runProviderExecutionTransition(
        ProviderRegistry.getRegisteredProviderIds(),
        async () => undefined,
      );
    } catch {
      // Changes will apply when the next provider execution starts.
    }
  }
}
