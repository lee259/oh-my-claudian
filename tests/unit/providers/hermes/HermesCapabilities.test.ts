import { HERMES_PROVIDER_CAPABILITIES } from '@/providers/hermes/capabilities';

it('advertises the native Hermes MCP capability without claiming checkpoint forks', () => {
  expect(HERMES_PROVIDER_CAPABILITIES.supportsMcpTools).toBe(true);
  expect(HERMES_PROVIDER_CAPABILITIES.forkMode).toBe('full-session');
});
