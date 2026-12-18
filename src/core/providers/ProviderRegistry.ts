import { getLocale } from '../../i18n/i18n';
import { getVaultPath } from '../../utils/path';
import type { AuxiliaryExecutionContext } from '../auxiliary/AuxiliaryExecutionContext';
import { InlineEditService as SharedInlineEditService } from '../auxiliary/InlineEditService';
import { InstructionRefineService as SharedInstructionRefineService } from '../auxiliary/InstructionRefineService';
import { TitleGenerationService as SharedTitleGenerationService } from '../auxiliary/TitleGenerationService';
import type {
  ProviderExecutionBackend,
  ProviderInteractionPort,
} from '../execution';
import { resolveTitleGenerationLocale } from '../prompt/titleGeneration';
import type { SkillMigrationService } from '../skills/SkillMigration';
import type { VaultFileAdapter } from '../storage/VaultFileAdapter';
import type { AskUserAnswers, ToolCallInfo } from '../types';
import { findAvailableModel } from './availableModel';
import type { ProviderCliSettingsProjection } from './cli/CachedProviderCliResolver';
import type { ProviderCliLifecycleAdapter } from './cli/ProviderCliLifecycle';
import { decodeProviderModelSelectionId } from './modelSelection';
import type {
  ProviderDiagnosticCollectorContext,
  ProviderDiagnosticData,
} from './ProviderDiagnostics';
import type { ProviderHost } from './ProviderHost';
import { ProviderWorkspaceRegistry } from './ProviderWorkspaceRegistry';
import {
  DEFAULT_CHAT_PROVIDER_ID,
  type InlineEditService,
  type InstructionRefineService,
  type ProviderCapabilities,
  type ProviderChatUIConfig,
  type ProviderConversationHistoryService,
  type ProviderId,
  type ProviderModelPolicy,
  type ProviderQuestionReply,
  type ProviderRegistration,
  type ProviderSettingsReconciler,
  type ProviderSettingsStorageAdapter,
  type ProviderSubagentAdapter,
  type ProviderSubagentHistoryService,
  type ProviderTaskResultInterpreter,
  type ProviderUIOption,
  type TitleGenerationCallback,
  type TitleGenerationService,
} from './types';

/**
 * Registry for provider behavior and application-facing adapter contracts.
 *
 * Bootstrap concerns (default settings, shared storage, CLI resolution,
 * workspace command/agent services) are composed explicitly in `main.ts`
 * through `src/core/bootstrap/` and `src/providers/<id>/app/`.
 */
export class ProviderRegistry {
  static getCliLifecycleAdapter(providerId: ProviderId): ProviderCliLifecycleAdapter | null {
    return this.getProviderRegistration(providerId).cliLifecycle ?? null;
  }
  private static registrations: Partial<Record<ProviderId, ProviderRegistration>> = {};

  static register(
    providerId: ProviderId,
    registration: ProviderRegistration,
  ): void {
    this.registrations[providerId] = registration;
  }

  private static getProviderRegistration(providerId: ProviderId): ProviderRegistration {
    const registration = this.registrations[providerId];
    if (!registration) {
      throw new Error(`Provider "${providerId}" is not registered.`);
    }
    return registration;
  }

  static getFileEditEvidenceReader(providerId: ProviderId): ProviderRegistration['readFileEditEvidence'] {
    return this.getProviderRegistration(providerId).readFileEditEvidence;
  }

  static createExecutionBackend(
    plugin: ProviderHost,
    providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID,
  ): ProviderExecutionBackend {
    return this.getProviderRegistration(providerId).createExecutionBackend(plugin);
  }

  static createSubagentHistoryService(
    plugin: ProviderHost,
    providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID,
  ): ProviderSubagentHistoryService | null {
    const factory = this.getProviderRegistration(providerId).createSubagentHistoryService;
    return factory?.(plugin) ?? null;
  }

  static getOfficialSkillCommands(providerId: ProviderId, name: string): string[] {
    return this.getProviderRegistration(providerId).officialSkillCommands?.(name) ?? [name];
  }

  static getOfficialSkillLocation(providerId: ProviderId) {
    const { officialSkillRoot: root, getUserSkillLocations } = this.getProviderRegistration(providerId);
    if (!root || !getUserSkillLocations) return undefined;
    return async (environment: NodeJS.ProcessEnv, cwd?: string) => ({
      root, ...await getUserSkillLocations(environment, cwd),
    });
  }

  static getSkillConsumers(source?: ProviderId): ProviderId[] {
    const root = source ? this.getProviderRegistration(source).officialSkillRoot : '.agents/skills';
    if (!root) return [];
    return this.getRegisteredProviderIds().filter(id => this.getProviderRegistration(id).officialSkillRoot === root);
  }

  static createRegisteredSkillMigrationService(files: VaultFileAdapter): SkillMigrationService | null {
    for (const id of this.getRegisteredProviderIds()) {
      const service = this.getProviderRegistration(id).createSkillMigrationService?.(files);
      if (service) return service;
    }
    return null;
  }

  static createTitleGenerationService(plugin: ProviderHost, providerId?: ProviderId): TitleGenerationService {
    if (!providerId) {
      return new RoutedTitleGenerationService(plugin);
    }
    const registration = this.getProviderRegistration(providerId);
    return new SharedTitleGenerationService({
      ...this.createAuxiliaryExecutionContext(plugin, providerId),
      resolveLocale: () => resolveTitleGenerationLocale(plugin.settings, getLocale()),
      resolveModel: registration.resolveTitleGenerationModel
        ? () => registration.resolveTitleGenerationModel?.(plugin)
        : undefined,
    });
  }

  static resolveTitleGenerationProviderId(settings: Record<string, unknown>): ProviderId | null {
    const titleModel = typeof settings.titleGenerationModel === 'string'
      ? settings.titleGenerationModel.trim()
      : '';

    if (!titleModel) {
      return this.isEnabled(DEFAULT_CHAT_PROVIDER_ID, settings)
        ? DEFAULT_CHAT_PROVIDER_ID
        : this.resolveSettingsProviderId(settings);
    }

    return this.resolveProviderForModel(titleModel, settings, {
      onlyEnabledProviders: true,
    });
  }

  static createInstructionRefineService(plugin: ProviderHost, providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID): InstructionRefineService {
    return new SharedInstructionRefineService(
      this.createAuxiliaryExecutionContext(plugin, providerId),
    );
  }

  static createInlineEditService(plugin: ProviderHost, providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID): InlineEditService {
    return new SharedInlineEditService(
      this.createAuxiliaryExecutionContext(plugin, providerId),
    );
  }

  private static createAuxiliaryExecutionContext(
    plugin: ProviderHost,
    providerId: ProviderId,
  ): AuxiliaryExecutionContext {
    return {
      backend: this.createExecutionBackend(plugin, providerId),
      interactionPort: PASSIVE_AUXILIARY_INTERACTION_PORT,
      lifecycleRegistry: plugin.executionLifecycleRegistry,
      nativePersistence: this.getCapabilities(providerId).supportsEphemeralSessions
        ? 'disabled-if-supported'
        : 'provider-default',
      vaultWorkingDirectory: getVaultPath(plugin.app) ?? '.',
    };
  }

  static getConversationHistoryService(
    providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID,
  ): ProviderConversationHistoryService {
    return this.getProviderRegistration(providerId).historyService;
  }

  static getTaskResultInterpreter(
    providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID,
  ): ProviderTaskResultInterpreter {
    return this.getProviderRegistration(providerId).taskResultInterpreter;
  }

  static getSubagentAdapter(
    providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID,
  ): ProviderSubagentAdapter | null {
    return this.getProviderRegistration(providerId).subagentAdapter ?? null;
  }

  static formatQuestionReply(
    providerId: ProviderId,
    tool: ToolCallInfo,
    answers: AskUserAnswers,
  ): ProviderQuestionReply | null {
    return this.getProviderRegistration(providerId).formatQuestionReply?.(tool, answers) ?? null;
  }

  static getCapabilities(
    providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID,
    providerState?: Record<string, unknown>,
  ): ProviderCapabilities {
    const registration = this.getProviderRegistration(providerId);
    return registration.getConversationCapabilities?.(providerState) ?? registration.capabilities;
  }

  static async collectDiagnostics(
    providerId: ProviderId,
    context: ProviderDiagnosticCollectorContext,
  ): Promise<ProviderDiagnosticData | null> {
    const collector = this.getProviderRegistration(providerId).collectDiagnostics;
    return collector ? collector(context) : null;
  }

  static getEnvironmentKeyPatterns(providerId: ProviderId): RegExp[] {
    return this.getProviderRegistration(providerId).environmentKeyPatterns ?? [];
  }

  static projectCliInputs(providerId: ProviderId, settings: Record<string, unknown>): ProviderCliSettingsProjection {
    return this.getProviderRegistration(providerId).projectCliInputs(settings);
  }

  static getModelPolicy(providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID): ProviderModelPolicy {
    return this.getProviderRegistration(providerId).modelPolicy;
  }

  static getChatUIConfig(providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID): ProviderChatUIConfig {
    return this.getProviderRegistration(providerId).chatUIConfig;
  }

  static getTitleGenerationModelOptions(
    settings: Record<string, unknown>,
  ): ProviderUIOption[] {
    const options: ProviderUIOption[] = [];
    const seenValues = new Set<string>();

    for (const providerId of this.getRegisteredProviderIds()) {
      if (!this.isEnabled(providerId, settings)) {
        continue;
      }

      for (const option of this.getModelPolicy(providerId).getModelOptions(settings)) {
        if (seenValues.has(option.value)) {
          continue;
        }
        seenValues.add(option.value);
        options.push({
          ...option,
          label: `${this.getProviderDisplayName(providerId)}: ${option.label}`,
        });
      }
    }

    return options;
  }

  static getSettingsReconciler(providerId: ProviderId = DEFAULT_CHAT_PROVIDER_ID): ProviderSettingsReconciler {
    return this.getProviderRegistration(providerId).settingsReconciler;
  }

  static getSettingsStorageAdapter(providerId: ProviderId): ProviderSettingsStorageAdapter {
    const registration = this.getProviderRegistration(providerId);
    if (!('settingsStorage' in registration)) {
      throw new Error(`Provider "${providerId}" does not own settings storage normalization.`);
    }
    return registration.settingsStorage as ProviderSettingsStorageAdapter;
  }

  static getRegisteredProviderIds(): ProviderId[] {
    return Object.keys(this.registrations);
  }

  static getEnabledProviderIds(settings: Record<string, unknown>): ProviderId[] {
    return this.getRegisteredProviderIds()
      .filter(providerId => this.getProviderRegistration(providerId).isEnabled(settings))
      .sort((a, b) => (
        this.getProviderRegistration(a).blankTabOrder - this.getProviderRegistration(b).blankTabOrder
      ));
  }

  /** Provider order as presented from top to bottom in the blank-tab model selector. */
  static getBlankTabProviderIds(settings: Record<string, unknown>): ProviderId[] {
    return this.getEnabledProviderIds(settings).reverse();
  }

  static getProviderDisplayName(providerId: ProviderId): string {
    return this.getProviderRegistration(providerId).displayName;
  }

  static getProviderSettingsTabLabel(providerId: ProviderId): string {
    const registration = this.getProviderRegistration(providerId);
    return registration.settingsTabLabel ?? registration.displayName;
  }

  static isEnabled(providerId: ProviderId, settings: Record<string, unknown>): boolean {
    return this.getProviderRegistration(providerId).isEnabled(settings);
  }

  static setEnabled(
    providerId: ProviderId,
    settings: Record<string, unknown>,
    enabled: boolean,
  ): void {
    const registration = this.getProviderRegistration(providerId);
    if (registration.setEnabled) {
      registration.setEnabled(settings, enabled);
      return;
    }

    if (registration.isEnabled(settings) !== enabled) {
      throw new Error(`Provider "${providerId}" enablement is not configurable.`);
    }
  }

  static resolveSettingsProviderId(settings: Record<string, unknown>): ProviderId {
    const current = settings.settingsProvider;
    if (typeof current === 'string') {
      const currentProvider = current;
      if (
        this.getRegisteredProviderIds().includes(currentProvider)
        && this.isEnabled(currentProvider, settings)
      ) {
        return currentProvider;
      }
    }

    if (this.isEnabled(DEFAULT_CHAT_PROVIDER_ID, settings)) {
      return DEFAULT_CHAT_PROVIDER_ID;
    }

    return this.getEnabledProviderIds(settings)[0] ?? DEFAULT_CHAT_PROVIDER_ID;
  }

  static resolveProviderForModel(
    model: string,
    settings: Record<string, unknown> = {},
    options: { onlyEnabledProviders?: boolean } = {},
  ): ProviderId | null {
    const value = model.trim();
    if (!value) return null;
    const ids = options.onlyEnabledProviders
      ? this.getEnabledProviderIds(settings)
      : this.getRegisteredProviderIds();
    const decoded = decodeProviderModelSelectionId(value);
    if (decoded && !ids.includes(decoded.providerId)) return null;
    const owners = (decoded ? [decoded.providerId] : ids).filter(id => {
      const policy = this.getModelPolicy(id);
      if (options.onlyEnabledProviders) return findAvailableModel(id, policy, value, settings) !== null;
      return decoded !== null || policy.ownsModel(value, settings);
    });
    return owners.length === 1 ? owners[0] : null;
  }

  static getCustomModelIds(envVars: Record<string, string>): Set<string> {
    const ids = new Set<string>();
    for (const providerId of this.getRegisteredProviderIds()) {
      for (const modelId of this.getModelPolicy(providerId).getCustomModelIds(envVars)) {
        ids.add(modelId);
      }
    }
    return ids;
  }
}

const PASSIVE_AUXILIARY_INTERACTION_PORT: ProviderInteractionPort = {
  requestApproval: async request => ({
    decision: 'cancel',
    interactionId: request.interactionId,
  }),
  askUserQuestion: async request => ({
    answers: null,
    interactionId: request.interactionId,
  }),
  requestPlanDecision: async request => ({
    decision: null,
    interactionId: request.interactionId,
  }),
  dismissInteraction: () => undefined,
};

interface ActiveTitleGeneration {
  service?: TitleGenerationService;
}

class RoutedTitleGenerationService implements TitleGenerationService {
  private readonly activeGenerations = new Map<string, ActiveTitleGeneration>();

  constructor(private readonly plugin: ProviderHost) {}

  canGenerate(): boolean {
    return ProviderRegistry.resolveTitleGenerationProviderId(this.plugin.settings) !== null;
  }

  async generateTitle(
    conversationId: string,
    userMessage: string,
    callback: TitleGenerationCallback,
  ): Promise<void> {
    const providerId = ProviderRegistry.resolveTitleGenerationProviderId(
      this.plugin.settings,
    );
    const generation: ActiveTitleGeneration = {};
    const previous = this.activeGenerations.get(conversationId);
    this.activeGenerations.set(conversationId, generation);
    try {
      previous?.service?.cancel();
      if (!providerId) return;
      const requested = this.plugin.settings.titleGenerationModel;
      await ProviderWorkspaceRegistry.ensureInitialized(this.plugin, providerId, 'title-generation');
      if (this.plugin.settings.titleGenerationModel !== requested
        || ProviderRegistry.resolveTitleGenerationProviderId(this.plugin.settings) !== providerId) return;
      if (this.activeGenerations.get(conversationId) !== generation) return;
      const service = ProviderRegistry.createTitleGenerationService(this.plugin, providerId);
      generation.service = service;
      await service.generateTitle(conversationId, userMessage, async (convId, result) => {
        if (this.activeGenerations.get(conversationId) !== generation) {
          return;
        }
        await callback(convId, result);
      });
    } finally {
      if (this.activeGenerations.get(conversationId) === generation) {
        this.activeGenerations.delete(conversationId);
      }
    }
  }

  cancel(): void {
    const services = new Set<TitleGenerationService>(
      [...this.activeGenerations.values()].flatMap(({ service }) => service ? [service] : []),
    );
    this.activeGenerations.clear();
    for (const service of services) {
      service.cancel();
    }
  }
}
