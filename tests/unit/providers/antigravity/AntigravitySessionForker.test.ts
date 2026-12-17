import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { AntigravitySessionForker } from '@/providers/antigravity/app/AntigravitySessionForker';
import { getAntigravityConversationCapabilities } from '@/providers/antigravity/capabilities';

const mockFork = jest.fn();
let mockVersion: string | undefined;

jest.mock('@/providers/antigravity/execution/AntigravityNativeConnection', () => ({
  ANTIGRAVITY_ACP_ARGS: ['acp'],
  AntigravityNativeConnection: class {
    launch = { cwd: '/vault' };
    async initialize() {
      return { agentInfo: { version: mockVersion }, agentCapabilities: { sessionCapabilities: { fork: {} } } };
    }
    forkSession = mockFork;
    async shutdown() {}
  },
}));

jest.mock('@/providers/antigravity/runtime/AntigravityExecutionContext', () => ({
  resolveAntigravityLaunchSpec: async () => ({ cwd: '/vault' }),
}));

describe('AntigravitySessionForker', () => {
  const forker = new AntigravitySessionForker({} as ProviderRuntimeHost);
  beforeEach(() => { mockFork.mockReset().mockResolvedValue({ sessionId: 'child' }); });

  it.each([undefined, 'invalid', '1.5.25', '1.5.27', '1.5.28-beta'])('blocks targeted copies on %s but preserves whole-session forks', async version => {
    mockVersion = version;
    await expect(forker.fork('parent', 'step-1')).rejects.toThrow();
    expect(mockFork).not.toHaveBeenCalled();
    await expect(forker.fork('parent')).resolves.toBe('child');
    expect(mockFork).toHaveBeenCalledWith({ sessionId: 'parent', cwd: '/vault', mcpServers: [] });
  });

  it.each(['1.5.28', '1.5.31', '1.6.0'])('passes the exact native step on %s', async version => {
    mockVersion = version;
    await expect(forker.fork('parent', 'step-1')).resolves.toBe('child');
    expect(mockFork).toHaveBeenCalledWith(expect.objectContaining({
      _meta: { jetbrains: { air: { fork: { messageId: 'step-1' } } } },
    }));
  });

  it('enables conversation-only rewind and live forks only on checkpoint sessions', () => {
    expect(getAntigravityConversationCapabilities().supportsForkDuringTurn).not.toBe(true);
    expect(getAntigravityConversationCapabilities().supportsRewind).toBe(false);
    expect(getAntigravityConversationCapabilities().forkMode).toBe('full-session');
    expect(getAntigravityConversationCapabilities({ checkpointForks: true })).toMatchObject({
      forkMode: 'checkpoint', supportsForkDuringTurn: true, supportsRewind: true, rewindConversationOnly: true,
    });
  });
});
