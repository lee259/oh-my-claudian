import { Notice } from 'obsidian';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { ResumeDropdownController } from '@/features/chat/controllers/ResumeDropdownController';
import { ResumeSessionDropdown } from '@/shared/components/ResumeSessionDropdown';

jest.mock('@/shared/components/ResumeSessionDropdown', () => ({ ResumeSessionDropdown: jest.fn().mockImplementation(() => ({ destroy: jest.fn(), updateConversations: jest.fn() })) }));
jest.mock('@/core/providers/ProviderWorkspaceRegistry', () => ({ ProviderWorkspaceRegistry: { getServices: jest.fn(), ensureInitialized: jest.fn(), providesNativeSessionList: jest.fn(() => true) } }));

it('offers native sessions and imports only the selected session', async () => {
  const openConversation = jest.fn().mockResolvedValue(undefined);
  const plugin = { getConversationList: () => [], getConversationSync: () => null,
    createConversation: jest.fn().mockResolvedValue({ id: 'native-one' }), renameConversation: jest.fn().mockResolvedValue(undefined) };
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [
    { sessionId: 'native-one', title: 'Native title', updatedAt: '2026-01-01T00:00:00Z', selectedModel: 'hermes:openrouter:model' },
  ] } as never);
  const controller = new ResumeDropdownController({ plugin: plugin as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes', openConversation });
  controller.show();
  await new Promise(resolve => setTimeout(resolve, 0));
  const args = jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)!;
  const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock; destroy: jest.Mock };
  const discovered = dropdown.updateConversations.mock.calls.at(-1)![0];
  expect(discovered).toEqual([expect.objectContaining({ title: 'Native title' })]);
  args[4].onSelect(discovered[0].id);
  args[4].onSelect(discovered[0].id);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(plugin.createConversation).toHaveBeenCalledWith({ providerId: 'hermes', sessionId: 'native-one', selectedModel: 'hermes:openrouter:model' });
  expect(plugin.createConversation).toHaveBeenCalledTimes(1);
  expect(openConversation).toHaveBeenCalledWith('native-one');
});

it('does not show a late native result after the dropdown is dismissed', async () => {
  let resolve!: (value: never[]) => void;
  jest.mocked(ResumeSessionDropdown).mockClear();
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: () => new Promise(r => { resolve = r; }) } as never);
  const input = { addEventListener: jest.fn(), removeEventListener: jest.fn() };
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [] } as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => input as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show();
  await Promise.resolve();
  const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock; destroy: jest.Mock };
  controller.destroy();
  resolve([]);
  await new Promise(done => setTimeout(done, 0));
  expect(dropdown.updateConversations).toHaveBeenCalledTimes(1);
  expect(dropdown.destroy).toHaveBeenCalled();
  expect(input.removeEventListener).toHaveBeenCalled();
});

it('shows saved conversations while native discovery is still pending', async () => {
  let resolve!: (value: never[]) => void;
  jest.mocked(ResumeSessionDropdown).mockClear();
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: () => new Promise(r => { resolve = r; }) } as never);
  const saved = { id: 'saved', providerId: 'hermes', title: 'Saved', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' };
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [saved], getConversationSync: () => null } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show();
  await Promise.resolve();
  expect(jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)?.[2]).toEqual([saved]);
  controller.destroy();
  resolve([]);
});

it('initializes provider services when native history is opened on a cold start', async () => {
  const listNativeSessions = jest.fn().mockResolvedValue([{ sessionId: 'native-cold' }]);
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReset().mockReturnValueOnce(null).mockReturnValue({ listNativeSessions } as never);
  jest.mocked(ProviderWorkspaceRegistry.ensureInitialized).mockResolvedValue(undefined);
  const host = {};
  const controller = new ResumeDropdownController({ plugin: { providerHost: host, getConversationList: () => [] } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show();
  await new Promise(done => setTimeout(done, 0));
  expect(ProviderWorkspaceRegistry.ensureInitialized).toHaveBeenCalledWith(host, 'hermes', 'native-session-list');
  expect(listNativeSessions).toHaveBeenCalledTimes(1);
  controller.destroy();
});

it('does not initialize a provider without native session discovery', async () => {
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue(null);
  jest.mocked(ProviderWorkspaceRegistry.providesNativeSessionList).mockReturnValueOnce(false);
  jest.mocked(ProviderWorkspaceRegistry.ensureInitialized).mockClear();
  const saved = { id: 'saved', providerId: 'claude', title: 'Saved', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' };
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [saved] } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'claude' });
  controller.show(); await new Promise(done => setTimeout(done, 0));
  expect(ProviderWorkspaceRegistry.ensureInitialized).not.toHaveBeenCalled();
  controller.destroy();
});

it('keeps saved conversations available and reports native list failures', async () => {
  jest.mocked(Notice).mockClear();
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => { throw new Error('connection failed'); } } as never);
  const saved = { id: 'saved', providerId: 'hermes', title: 'Saved', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' };
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [saved], getConversationSync: () => null } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show(); await new Promise(done => setTimeout(done, 0));
  expect(Notice).toHaveBeenCalledWith(expect.stringContaining('connection failed'));
  expect(jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)?.[2]).toEqual([saved]);
  controller.destroy();
});

it('reports native history initialization failures without hiding saved conversations', async () => {
  jest.mocked(Notice).mockClear();
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue(null);
  jest.mocked(ProviderWorkspaceRegistry.ensureInitialized).mockRejectedValueOnce(new Error('initialization failed'));
  const saved = { id: 'saved', providerId: 'hermes', title: 'Saved', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' };
  const controller = new ResumeDropdownController({ plugin: { providerHost: {}, getConversationList: () => [saved], getConversationSync: () => null } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show(); await new Promise(done => setTimeout(done, 0));
  expect(Notice).toHaveBeenCalledWith(expect.stringContaining('initialization failed'));
  controller.destroy();
});

it('coalesces imports from different tabs while creation is pending', async () => {
  let finish!: (value: { id: string }) => void;
  const plugin = { getConversationList: () => [], getConversationSync: () => null,
    createConversation: jest.fn().mockReturnValue(new Promise(resolve => { finish = resolve; })), renameConversation: jest.fn() };
  const openConversation = jest.fn().mockResolvedValue(undefined);
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [{ sessionId: 'native-one' }] } as never);
  const deps = { plugin: plugin as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' as const, openConversation };
  const select = async (controller: ResumeDropdownController) => {
    controller.show(); await new Promise(resolve => setTimeout(resolve, 0));
    const args = jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)!;
    const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock };
    args[4].onSelect(dropdown.updateConversations.mock.calls.at(-1)![0][0].id);
  };
  await select(new ResumeDropdownController(deps)); await select(new ResumeDropdownController(deps));
  expect(plugin.createConversation).toHaveBeenCalledTimes(1);
  finish({ id: 'native-one' });
  await new Promise(resolve => setTimeout(resolve, 0));
});

it('does not switch away from a conversation chosen during a slow native import', async () => {
  let finish!: (value: { id: string }) => void;
  let current: string | null = 'first';
  const plugin = { getConversationList: () => [], getConversationSync: () => null,
    createConversation: jest.fn().mockReturnValue(new Promise(resolve => { finish = resolve; })) };
  const openConversation = jest.fn().mockResolvedValue(undefined);
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [{ sessionId: 'native-one' }] } as never);
  const controller = new ResumeDropdownController({ plugin: plugin as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => current, getProviderId: () => 'hermes', openConversation });
  controller.show(); await new Promise(done => setTimeout(done, 0));
  const args = jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)!;
  const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock };
  args[4].onSelect(dropdown.updateConversations.mock.calls.at(-1)![0][0].id);
  await Promise.resolve(); await Promise.resolve();
  current = 'second'; finish({ id: 'native-one' });
  await new Promise(done => setTimeout(done, 0));
  expect(openConversation).not.toHaveBeenCalled();
});

it('ignores native results after switching to another conversation', async () => {
  let resolve!: (value: { sessionId: string }[]) => void;
  let conversationId = 'first';
  jest.mocked(ResumeSessionDropdown).mockClear();
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: () => new Promise(r => { resolve = r; }) } as never);
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [] } as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => conversationId, getProviderId: () => 'hermes' });
  controller.show();
  await Promise.resolve();
  const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock; destroy: jest.Mock };
  conversationId = 'second';
  resolve([{ sessionId: 'native' }]);
  await new Promise(done => setTimeout(done, 0));
  expect(dropdown.updateConversations).toHaveBeenCalledTimes(1);
  expect(dropdown.destroy).toHaveBeenCalled();
  controller.destroy();
});

it('does not duplicate native sessions already represented by a Claudian conversation', async () => {
  jest.mocked(ResumeSessionDropdown).mockClear();
  const lookup = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
    resolveSessionIdForConversation: () => 'native-one',
  } as never);
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [
    { sessionId: 'native-one', title: 'Native duplicate' },
  ] } as never);
  const existing = { id: 'claudian-one', providerId: 'hermes', title: 'Existing', createdAt: 1, lastActivityAt: 1, messageCount: 1, preview: '' };
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [existing], getConversationSync: () => ({}) } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  try {
    controller.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)?.[2]).toEqual([existing]);
  } finally { lookup.mockRestore(); }
});

it('keeps archived conversations out of both the initial list and native refresh', async () => {
  const lookup = jest.spyOn(ProviderRegistry, 'getConversationHistoryService').mockReturnValue({
    resolveSessionIdForConversation: () => 'native-archived',
  } as never);
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [
    { sessionId: 'native-archived' }, { sessionId: 'local-archived' }, { sessionId: 'fresh' },
  ] } as never);
  const active = { id: 'active', providerId: 'claude' };
  const archived = { id: 'local-archived', providerId: 'hermes', isArchived: true };
  const controller = new ResumeDropdownController({
    plugin: { getConversationList: () => [active, archived], getConversationSync: () => archived } as never,
    conversationController: {} as never, getInputContainerEl: () => ({}) as never,
    getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes',
  });
  try {
    controller.show();
    await new Promise(resolve => setTimeout(resolve, 0));
    const dropdown = jest.mocked(ResumeSessionDropdown);
    expect(dropdown.mock.calls.at(-1)?.[2]).toEqual([active]);
    const view = dropdown.mock.results.at(-1)!.value as { updateConversations: jest.Mock };
    expect(view.updateConversations.mock.calls.at(-1)?.[0]).toEqual([
      active, expect.objectContaining({ id: 'native:hermes:fresh' }),
    ]);
  } finally {
    controller.destroy();
    lookup.mockRestore();
  }
});

it('hides native sessions previously deleted from Claudian', async () => {
  jest.mocked(ResumeSessionDropdown).mockClear();
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [
    { sessionId: 'deleted', title: 'Deleted' }, { sessionId: 'kept', title: 'Kept' },
  ] } as never);
  const controller = new ResumeDropdownController({ plugin: { getConversationList: () => [], getConversationSync: () => null,
    isConversationDeleted: async () => false, listDeletedNativeSessionIds: async () => ['deleted'] } as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show(); await new Promise(done => setTimeout(done, 0));
  const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock };
  expect(dropdown.updateConversations.mock.calls.at(-1)![0].map((item: { title: string }) => item.title)).toEqual(['Kept']);
  controller.destroy();
});

it('does not import a native session deleted while the picker is open', async () => {
  jest.mocked(Notice).mockClear();
  let deleted = false;
  const plugin = { getConversationList: () => [], getConversationSync: () => null, isConversationDeleted: async () => false,
    listDeletedNativeSessionIds: async () => deleted ? ['native-one'] : [], createConversation: jest.fn() };
  jest.mocked(ProviderWorkspaceRegistry.getServices).mockReturnValue({ listNativeSessions: async () => [{ sessionId: 'native-one' }] } as never);
  const controller = new ResumeDropdownController({ plugin: plugin as never, conversationController: {} as never,
    getInputContainerEl: () => ({}) as never, getInputEl: () => ({ addEventListener: jest.fn(), removeEventListener: jest.fn() }) as never,
    getCurrentConversationId: () => null, getProviderId: () => 'hermes' });
  controller.show(); await new Promise(done => setTimeout(done, 0));
  const args = jest.mocked(ResumeSessionDropdown).mock.calls.at(-1)!;
  const dropdown = jest.mocked(ResumeSessionDropdown).mock.results.at(-1)!.value as { updateConversations: jest.Mock };
  deleted = true;
  args[4].onSelect(dropdown.updateConversations.mock.calls.at(-1)![0][0].id);
  await new Promise(done => setTimeout(done, 0));
  expect(plugin.createConversation).not.toHaveBeenCalled();
});
