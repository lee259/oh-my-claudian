import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderChatUIConfig } from '@/core/providers/types';
import {
  getTabConversationSelections,
  getTabSettingsSnapshot,
} from '@/features/chat/tabs/TabProviderSettings';

function createUiConfig(overrides: Partial<ProviderChatUIConfig> = {}): ProviderChatUIConfig {
  return {
    getModelOptions: () => [{ value: 'claude-opus', label: 'Opus' }],
    getReasoningOptions: () => [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
    ],
    getDefaultReasoningValue: () => 'high',
    isAdaptiveReasoningModel: () => true,
    resolvePermissionModeOption: (settings: Record<string, unknown>) => String(settings.permissionMode ?? 'normal'),
    applyPermissionMode: (mode: string, settings: Record<string, unknown>) => {
      settings.permissionMode = mode;
    },
    ...overrides,
  } as unknown as ProviderChatUIConfig;
}

function createTab(conversationId: string | null = 'conv-1') {
  return {
    id: 'tab-1',
    providerId: 'claude' as const,
    conversationId,
    draftModel: null,
    session: {
      explicitDraftModel: false,
      permissionSelections: new Map(),
      reasoningSelections: new Map(),
      serviceTierSelections: new Map(),
    },
  } as any;
}

describe('TabProviderSettings per-session persistence', () => {
  beforeEach(() => {
    jest.spyOn(ProviderRegistry, 'getModelPolicy').mockReturnValue({
      getModelOptions: () => [{ value: 'claude-opus', label: 'Opus' }],
      getReasoningOptions: () => [
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
      ],
      getDefaultReasoningValue: () => 'high',
      isAdaptiveReasoningModel: () => true,
      getServiceTierPolicy: (s: Record<string, unknown>) => ({ selectedValue: String(s.serviceTier ?? 'standard') }),
      normalizeModel: (model: unknown) => (typeof model === 'string' && model ? model : null),
      getDefaultModel: () => 'claude-opus',
    } as any);
    jest.spyOn(ProviderSettingsCoordinator, 'getProviderSettingsSnapshot').mockImplementation(
      (settings: Record<string, unknown>) => ({ ...settings }) as any,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('restores persisted conversation effort, permission mode, and service tier over global defaults', () => {
    jest.spyOn(ProviderRegistry, 'getChatUIConfig').mockReturnValue(createUiConfig());
    const tab = createTab('conv-1');
    const plugin = {
      settings: {
        model: 'claude-opus',
        effortLevel: 'high',
        thinkingBudget: 'high',
        permissionMode: 'normal',
        serviceTier: 'standard',
      },
      getConversationSync: jest.fn(() => ({
        id: 'conv-1',
        providerId: 'claude',
        selectedModel: 'claude-opus',
        selectedReasoning: 'low',
        selectedPermissionMode: 'yolo',
        selectedServiceTier: 'fast',
      })),
    } as any;

    const snapshot = getTabSettingsSnapshot(tab, plugin);

    expect(snapshot.effortLevel).toBe('low');
    expect(snapshot.permissionMode).toBe('yolo');
    expect(snapshot.serviceTier).toBe('fast');
  });

  it('captures active controls for new conversation creation and omits reasoning when unsupported', () => {
    jest.spyOn(ProviderRegistry, 'getChatUIConfig').mockReturnValue(createUiConfig({
      getReasoningOptions: () => [],
    }));
    const tab = createTab(null);
    tab.session.permissionSelections.set('claude', 'plan');
    tab.session.serviceTierSelections.set('claude', 'fast');
    const plugin = {
      settings: {
        model: 'claude-opus',
        effortLevel: 'high',
        thinkingBudget: 'high',
        permissionMode: 'normal',
        serviceTier: 'standard',
      },
      getConversationSync: jest.fn(() => null),
    } as any;

    expect(getTabConversationSelections(tab, plugin)).toEqual({
      selectedPermissionMode: 'plan',
      selectedServiceTier: 'fast',
    });
  });
});
