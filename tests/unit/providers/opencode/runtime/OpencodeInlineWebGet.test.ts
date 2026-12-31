import { buildAgentConfig } from '@/providers/opencode/runtime/OpencodeExecutionAgents';
import { allowsInlineWebGet, supportsInlineWebGet } from '@/providers/opencode/runtime/OpencodeInlineWebGet';

const options = {
  profile: 'readonly',
  systemInstructions: { kind: 'explicit', purpose: 'inline-edit', instructions: 'edit' },
  obsidianWorkspaceToolBridgeConnection: { token: 'test', endpoint: 'http://localhost' },
} as const;

describe('OpenCode inline web reads', () => {
  it('limits discovery to opted-in 2.7.0 read-only inline editing with a bridge', () => {
    expect(supportsInlineWebGet('2.7.0', options, true)).toBe(true);
    for (const version of [undefined, '1.17.0', '2.6.0', '2.7.0-beta', '2.7.1']) {
      expect(supportsInlineWebGet(version, options, true)).toBe(false);
    }
    expect(supportsInlineWebGet('2.7.0', options, false)).toBe(false);
    for (const profile of ['managed', 'passive'] as const) {
      expect(supportsInlineWebGet('2.7.0', { ...options, profile }, true)).toBe(false);
    }
    expect(supportsInlineWebGet('2.7.0', { ...options, obsidianWorkspaceToolBridgeConnection: undefined }, true)).toBe(false);
    for (const purpose of ['title', 'main', 'instruction', undefined] as const) {
      expect(supportsInlineWebGet('2.7.0', { ...options, systemInstructions: { ...options.systemInstructions, purpose } }, true)).toBe(false);
    }
  });

  it('grants only the named MCP tools without execute', () => {
    const permission = buildAgentConfig('readonly', true, true).definition?.permission;
    expect(permission).toMatchObject({ '*': 'deny', claudian_obsidian_vault: 'allow', claudian_obsidian_web_get: 'allow' });
    expect(permission).not.toHaveProperty('claudian_obsidian_*');
    expect(permission).not.toHaveProperty('execute');
  });

  it('honors read-only agent rules in separate native configuration documents', () => {
    const agent = (permissions: unknown) => ({
      type: 'document', info: { agents: { 'claudian-execution-readonly': { permissions } } },
    });
    const allow = { action: 'webfetch', resource: '*', effect: 'allow' };
    const managed = agent([{ action: '*', resource: '*', effect: 'deny' }, allow,
      { ...allow, action: 'claudian_obsidian_web_get' }]);
    expect(allowsInlineWebGet([managed])).toBe(true);
    for (const rules of [[{ ...allow, effect: 'deny' }], [{ ...allow, action: '*', effect: 'ask' }],
      [{ ...allow, action: 'claudian_obsidian_web_get', effect: 'deny' }], 'unknown']) {
      expect(allowsInlineWebGet([agent(rules), managed])).toBe(false);
    }
  });

  it('fails closed on unknown catalogs, native restrictions and scoped permission rules', () => {
    const config = (permissions: unknown) => [{ type: 'document', info: { permissions, agents: {
      'claudian-execution-readonly': { permissions: ['webfetch', 'claudian_obsidian_web_get']
        .map(action => ({ action, resource: '*', effect: 'allow' })) },
    } } }];
    expect(allowsInlineWebGet([{ type: 'document', info: {} }])).toBe(false);
    expect(allowsInlineWebGet(config([{ action: 'shell', resource: '*', effect: 'deny' }]))).toBe(true);
    for (const value of [[], null, [{}], config({}), config([null]),
      config([{ action: 'webfetch', resource: '*', effect: 'deny' }]),
      config([{ action: 'webfetch', resource: 'https://example.org', effect: 'allow' }]),
      config([{ action: '*', resource: '*', effect: 'ask' }]),
      config([{ action: 'claudian_obsidian_*', resource: '*', effect: 'deny' }])]) {
      expect(allowsInlineWebGet(value)).toBe(false);
    }
  });
});
