import { getDefaultHiddenProviderCommands } from '../../core/providers/commands/hiddenCommands';
import { DEFAULT_REASONING_VALUE } from '../../core/providers/reasoning';
import { DEFAULT_CHAT_PROVIDER_ID } from '../../core/providers/types';
import { type ClaudianSettings } from '../../core/types/settings';
import { getBuiltInProviderDefaultConfigs } from '../../providers/defaultProviderConfigs';

export const DEFAULT_CLAUDIAN_SETTINGS: ClaudianSettings = {
  userName: '',

  permissionMode: 'normal',

  model: 'haiku',
  thinkingBudget: 'off',
  effortLevel: DEFAULT_REASONING_VALUE,
  serviceTier: 'default',
  enableAutoTitleGeneration: true,
  titleGenerationLocale: '',
  titleGenerationModel: '',

  excludedTags: [],
  autoAttachFocusedNote: true,
  mediaFolder: '',
  systemPrompt: '',
  useClaudianSystemPrompt: true,
  persistentExternalContextPaths: [],

  sharedEnvironmentVariables: '',
  envSnippets: [],
  customContextLimits: {},
  customModelAliases: {},

  keyboardNavigation: {
    scrollUpKey: 'w',
    scrollDownKey: 's',
    focusInputKey: 'i',
  },
  requireCommandOrControlEnterToSend: false,

  locale: '',

  providerConfigs: getBuiltInProviderDefaultConfigs(),
  providerAdditionalArguments: {},

  settingsProvider: DEFAULT_CHAT_PROVIDER_ID,
  lastSelectedChatModel: null,
  favoriteModels: [],
  savedProviderModel: {},
  savedProviderEffort: {},
  savedProviderServiceTier: {},
  savedProviderThinkingBudget: {},
  savedProviderPermissionMode: {},
  pendingProviderSessionInvalidations: {},

  lastCustomModel: '',

  maxWarmAgentProcesses: 5,
  providerDiagnosticLogsEnabled: false,
  providerDiagnosticLogDirectory: '',
  enableZenMode: true,
  zenHistoryHeight: null,
  accessibleColors: false,
  zenModePosition: null,
  enableAutoScroll: true,
  showTabTitlesByDefault: true,
  chatFontScale: 100,
  deferMathRenderingDuringStreaming: true,
  expandFileEditsByDefault: false,
  chatViewPlacement: 'right-sidebar',
  sessionAutoArchiveAfter: 'off',

  hiddenProviderCommands: getDefaultHiddenProviderCommands(),
};
