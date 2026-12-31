import * as fs from 'fs';
import { Setting } from 'obsidian';

import { createOpencodeWorkerHost } from '@/providers/opencode/app/OpencodeWorkerHost';

import { assessProviderReadiness } from '../../../core/providers/ProviderReadiness';
import { ProviderSettingsCoordinator } from '../../../core/providers/ProviderSettingsCoordinator';
import type {
  ProviderSettingsTabRenderer,
  ProviderSettingsTabRendererContext,
} from '../../../core/providers/types';
import { t } from '../../../i18n/i18n';
import { OPENCODE_PROVIDER_ICON } from '../../../shared/icons';
import { renderCliLifecycleSection } from '../../../shared/settings/CliLifecycleSection';
import { renderEnvironmentSettingsSection } from '../../../shared/settings/EnvironmentSettingsSection';
import { renderHostnameCliPathSetting } from '../../../shared/settings/HostnameCliPathSetting';
import { renderNativeMcpSettingsSection } from '../../../shared/settings/NativeMcpSettingsSection';
import { renderProviderAdditionalArgumentsSetting } from '../../../shared/settings/ProviderAdditionalArgumentsSetting';
import { renderProviderEnablementSetting } from '../../../shared/settings/ProviderEnablementSetting';
import {
  renderLastEnabledProviderWarning,
  renderProviderModelEnablementWarning,
} from '../../../shared/settings/ProviderModelEnablementWarning';
import {
  type ProviderModelPickerModel,
  type ProviderModelPickerState,
  renderProviderModelPicker,
} from '../../../shared/settings/ProviderModelPicker';
import { renderProviderReadinessPanel } from '../../../shared/settings/ProviderReadinessPanel';
import { getHostnameKey } from '../../../utils/env';
import { normalizeConfiguredCliPath } from '../../../utils/path';
import { maybeGetOpencodeWorkspaceServices } from '../app/workspaceAccess';
import { clearOpencodeDiscoveryState } from '../discoveryState';
import { sameStringList } from '../internal/compareCollections';
import { OpencodeMetadataService } from '../metadata/OpencodeMetadataService';
import {
  buildOpencodeBaseModels,
  encodeOpencodeModelId,
  type OpencodeDiscoveredModel,
  splitOpencodeModelLabel,
} from '../models';
import { opencodeCliMetadata } from '../runtime/OpencodeCliMetadata';
import {
  getOpencodeProviderSettings,
  normalizeOpencodeVisibleModels,
  OPENCODE_DEFAULT_ENVIRONMENT_VARIABLES,
  updateOpencodeProviderSettings,
} from '../settings';
import { OpencodeAgentSettings } from './OpencodeAgentSettings';

export const opencodeSettingsTabRenderer: ProviderSettingsTabRenderer = {
  render(container, context) {
    const opencodeWorkspace = maybeGetOpencodeWorkspaceServices();
    const settingsBag = context.plugin.settings as unknown as Record<string, unknown>;
    const hostnameKey = getHostnameKey();
    let refreshCliInstallationSummary = async (): Promise<void> => {};
    const readinessPanel = renderProviderReadinessPanel({
      container,
      icon: OPENCODE_PROVIDER_ICON,
      providerName: 'OpenCode',
      async getSnapshot() {
        const current = getOpencodeProviderSettings(settingsBag);
        return assessProviderReadiness({
          cliAvailable: context.plugin.cliLifecycle?.getSnapshot('opencode')
            ? context.plugin.cliLifecycle.getSnapshot('opencode')?.status === 'ready' : undefined,
          cliPath: typeof context.plugin.getResolvedProviderCliPath === 'function'
            ? await context.plugin.getResolvedProviderCliPath('opencode')
            : null,
          discoveredModelCount: current.discoveredModels.length,
          enabled: current.enabled,
          selectedModelCount: current.visibleModels.length,
        });
      },
      async onRefresh() {
        const workspaceService = maybeGetOpencodeWorkspaceServices()?.metadataService;
        const metadataService = workspaceService
          ?? new OpencodeMetadataService(createOpencodeWorkerHost(context.plugin, 'metadata'));
        try {
          await metadataService.loadCatalog();
        } finally {
          if (!workspaceService) await metadataService.dispose();
        }
        context.notifyProviderModelOptionsChanged('opencode');
      },
    });
    const management = readinessPanel.management;

    renderProviderEnablementSetting({
      container: readinessPanel.enablement,
      description: t('settings.providerEnablement.desc', { provider: 'OpenCode' }),
      getValue: () => getOpencodeProviderSettings(settingsBag).enabled,
      name: t('settings.providerEnablement.name', { provider: 'OpenCode' }),
      onChange: async (value) => {
        if (!ProviderSettingsCoordinator.canApplyProviderEnablement(
          settingsBag,
          'opencode',
          value,
        )) {
          lastProviderWarning.showFor();
          return;
        }

        let accepted = true;
        await context.plugin.runProviderExecutionTransition(['opencode'], async () => {
          await context.plugin.mutateSettings((settings) => {
            accepted = ProviderSettingsCoordinator.applyProviderEnablement(
              settings,
              'opencode',
              value,
            );
          });
        });
        if (accepted) {
          lastProviderWarning.hide();
        } else {
          lastProviderWarning.showFor();
        }
        modelWarning.context.notifyProviderModelOptionsChanged('opencode');
        await readinessPanel.refresh();
      },
    });

    const lastProviderWarning = renderLastEnabledProviderWarning(management);

    const modelWarning = renderProviderModelEnablementWarning(management, context, {
      getHasEnabledModels: () => getOpencodeProviderSettings(settingsBag).visibleModels.length > 0,
      getIsEnabled: () => getOpencodeProviderSettings(settingsBag).enabled,
      providerId: 'opencode',
      providerName: 'OpenCode',
    });

    new Setting(management)
      .setName(t('settings.opencode.inlineWebGet'))
      .setDesc(t('settings.opencode.inlineWebGetDesc'))
      .addToggle(toggle => toggle
        .setValue(getOpencodeProviderSettings(settingsBag).inlineWebGet)
        .onChange(async value => {
          await context.plugin.applyProviderRuntimeSettings(['opencode'], settings => {
            updateOpencodeProviderSettings(settings, { inlineWebGet: value });
          });
        }));

    renderHostnameCliPathSetting({
      container: management,
      description: t('settings.opencode.cliPathDesc'),
      getValue: () => getOpencodeProviderSettings(settingsBag).cliPathsByHost[hostnameKey] || '',
      name: t('settings.cliPath.genericName'),
      onChange: async (value) => {
        const cliPathsByHost = {
          ...getOpencodeProviderSettings(settingsBag).cliPathsByHost,
        };
        if (value) {
          cliPathsByHost[hostnameKey] = value;
        } else {
          delete cliPathsByHost[hostnameKey];
        }

        await context.plugin.applyProviderRuntimeSettings(
          ['opencode'],
          (settings) => {
            updateOpencodeProviderSettings(settings, { cliPathsByHost });
            clearOpencodeDiscoveryState(settings);
          },
          () => opencodeWorkspace?.cliResolver?.reset(),
        );
        await refreshCliInstallationSummary();
        await readinessPanel.refresh();
      },
      placeholder: process.platform === 'win32'
        ? 'C:\\Users\\you\\AppData\\Roaming\\npm\\opencode.cmd'
        : '/usr/local/bin/opencode',
      validate: validateCliPath,
    });

    new Setting(container).setName(t('settings.models')).setHeading();
    renderOpencodeModelPicker(container, modelWarning.context, settingsBag);


    new Setting(container).setName(t('settings.commands')).setHeading();
    context.renderHiddenProviderCommandSetting(container, 'opencode', {
      name: t('settings.hiddenSlashCommands.name'),
      desc: t('settings.opencode.hiddenCommandsDesc'),
      placeholder: 'compact\nreview\nfix',
    });

    if (opencodeWorkspace?.agentStorage) {
      new Setting(container).setName(t('settings.subagents.name')).setHeading();

      const subagentsDesc = container.createDiv({ cls: 'claudian-sp-settings-desc' });
      subagentsDesc.createEl('p', {
        cls: 'setting-item-description',
        text: t('settings.opencodeAgents.manageDesc'),
      });

      const subagentsContainer = container.createDiv({ cls: 'claudian-slash-commands-container' });
      new OpencodeAgentSettings(
        subagentsContainer,
        opencodeWorkspace.agentStorage,
        context.plugin.app,
        async () => {
          await context.plugin.runProviderExecutionTransition(['opencode'], async () => {
            await opencodeWorkspace.refreshAgentMentions?.();
          });
        },
      );
    }

    renderNativeMcpSettingsSection(container, {
      descriptionAfterCommand: ' and they will be available in Oh My Claudian. ',
      descriptionBeforeCommand: 'OpenCode manages MCP servers through its own CLI. Configure them with ',
      documentationLabel: 'Learn more',
      documentationUrl: 'https://opencode.ai/docs/mcp-servers/',
      heading: t('settings.mcpServers.name'),
      setupCommand: 'opencode mcp add',
    });

    renderEnvironmentSettingsSection({
      container,
      plugin: context.plugin,
      scope: 'provider:opencode',
      heading: t('settings.environment'),
      name: t('settings.opencode.environment.name'),
      desc: t('settings.opencode.environment.desc'),
      placeholder: `${OPENCODE_DEFAULT_ENVIRONMENT_VARIABLES}\nOPENCODE_DB=/path/to/opencode.db`,
      renderCustomContextLimits: (target) => context.renderCustomContextLimits(target, 'opencode'),
    });

    const cliLifecycle = renderCliLifecycleSection({
      providerId: 'opencode',
      lifecycle: context.plugin.cliLifecycle,
      container: readinessPanel.cliDetail,
      metadata: opencodeCliMetadata,
      resolveCliPath: () => context.plugin.getResolvedProviderCliPath('opencode'),
      getRuntimeEnvText: () => context.plugin.getActiveEnvironmentVariables('opencode'),
      app: context.plugin.app,
      onCliChanged: async () => { await readinessPanel.refresh(); },
      onCheckAgain: () => readinessPanel.refresh(true),
      onProbe: (info, cliPath) => {
        const current = getOpencodeProviderSettings(settingsBag);
        void readinessPanel.refresh();
        readinessPanel.setInstallationSummary({
          version: info.version ?? '',
          sourceText: t(current.cliPathsByHost[hostnameKey] || current.cliPath
            ? 'settings.cliInstallation.customPath'
            : 'settings.cliInstallation.automaticPath'),
          path: cliPath,
        });
      },
    });
    refreshCliInstallationSummary = cliLifecycle?.refresh ?? refreshCliInstallationSummary;
    renderProviderAdditionalArgumentsSetting(container, context.plugin, 'opencode');
  },
};

function renderOpencodeModelPicker(
  container: HTMLElement,
  context: ProviderSettingsTabRendererContext,
  settingsBag: Record<string, unknown>,
): void {
  const getState = (): ProviderModelPickerState => {
    const current = getOpencodeProviderSettings(settingsBag);
    return {
      aliases: current.modelAliases,
      discoveredCount: current.discoveredModels.length,
      models: buildOpencodePickerModels(current.discoveredModels, current.visibleModels),
      selectedIds: current.visibleModels,
    };
  };

  const warmModelMetadata = async (rawId: string): Promise<void> => {
    const workspaceService = maybeGetOpencodeWorkspaceServices()?.metadataService;
    const metadataService = workspaceService
      ?? new OpencodeMetadataService(createOpencodeWorkerHost(context.plugin, 'metadata'));
    try {
      if (
        await metadataService.warmModelMetadata(encodeOpencodeModelId(rawId))
      ) {
        context.notifyProviderModelOptionsChanged('opencode');
      }
    } catch {
      // Metadata warmup is opportunistic; the first chat turn can still discover it.
    } finally {
      if (!workspaceService) await metadataService.dispose();
    }
  };

  renderProviderModelPicker({
    container,
    emptyCatalogText: 'Start OpenCode once to load its model catalog. Oh My Claudian will then let you pick visible models.',
    failedCatalogText: 'Could not load the OpenCode model catalog. Check the CLI path and login state, then try again.',
    getState,
    async loadCatalog() {
      const workspaceService = maybeGetOpencodeWorkspaceServices()?.metadataService;
      const metadataService = workspaceService
        ?? new OpencodeMetadataService(createOpencodeWorkerHost(context.plugin, 'metadata'));
      try {
        const loaded = await metadataService.loadCatalog();
        const discoveredCount = getOpencodeProviderSettings(settingsBag).discoveredModels.length;
        if (!loaded) {
          return 'failed';
        }
        if (discoveredCount > 0) {
          context.notifyProviderModelOptionsChanged('opencode');
          return 'loaded';
        }
        return 'empty';
      } catch {
        return 'failed';
      } finally {
        if (!workspaceService) await metadataService.dispose();
      }
    },
    loadCatalogOnRender: true,
    loadingCatalogText: 'Loading OpenCode model catalog...',
    modifier: 'opencode',
    async onAliasesChange(modelAliases) {
      await context.plugin.mutateSettings((settings) => {
        updateOpencodeProviderSettings(settings, { modelAliases });
      });
      context.notifyProviderModelOptionsChanged('opencode');
    },
    onModelSelected: async (model) => warmModelMetadata(model.id),
    async onSelectedIdsChange(visibleModels) {
      const current = getOpencodeProviderSettings(settingsBag);
      const normalized = normalizeOpencodeVisibleModels(visibleModels, current.discoveredModels);
      if (sameStringList(current.visibleModels, normalized)) {
        return;
      }

      await context.plugin.mutateSettings((settings) => {
        updateOpencodeProviderSettings(settings, { visibleModels: normalized });
      });
      context.notifyProviderModelOptionsChanged('opencode');
    },
    providerName: 'OpenCode',
  });
}

function validateCliPath(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  const expandedPath = normalizeConfiguredCliPath(trimmed);
  if (!fs.existsSync(expandedPath)) {
    return t('settings.cliPath.validation.notExist');
  }
  if (!fs.statSync(expandedPath).isFile()) {
    return t('settings.cliPath.validation.notFile');
  }
  return null;
}

function buildOpencodePickerModels(
  discoveredModels: OpencodeDiscoveredModel[],
  visibleModels: string[],
): ProviderModelPickerModel[] {
  const models: ProviderModelPickerModel[] = [];
  const discoveredIds = new Set<string>();

  for (const model of buildOpencodeBaseModels(discoveredModels)) {
    const { modelLabel, providerLabel } = splitOpencodeModelLabel(model.label || model.rawId);
    discoveredIds.add(model.rawId);
    models.push({
      description: model.description ?? '',
      id: model.rawId,
      isAvailable: true,
      name: modelLabel,
      providerKey: providerLabel.toLowerCase(),
      providerLabel,
    });
  }

  for (const rawId of visibleModels) {
    if (discoveredIds.has(rawId)) {
      continue;
    }

    const { modelLabel, providerLabel } = splitOpencodeModelLabel(rawId);
    models.push({
      id: rawId,
      isAvailable: false,
      name: modelLabel,
      providerKey: providerLabel.toLowerCase(),
      providerLabel,
      unavailableMessage: 'Not currently reported by OpenCode',
    });
  }

  return models.sort((left, right) => {
    const providerCmp = (left.providerLabel ?? '').localeCompare(right.providerLabel ?? '');
    if (providerCmp !== 0) {
      return providerCmp;
    }
    return left.name.localeCompare(right.name);
  });
}
