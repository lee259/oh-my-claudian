import { hermesChatUIConfig } from '@/providers/hermes/ui/HermesChatUIConfig';

describe('Hermes approval mode UI', () => {
  it('uses a user-defined model context limit when present', () => {
    expect(hermesChatUIConfig.getContextWindowSize('hermes:custom:model', { 'hermes:custom:model': 32000 })).toBe(32000);
    expect(hermesChatUIConfig.getContextWindowSize('hermes:custom:model', { 'custom:model': 64000 })).toBe(64000);
    expect(hermesChatUIConfig.getContextWindowSize('hermes:custom:model', { 'hermes:custom:model': 0 })).toBe(200000);
  });
  it('exposes the three native approval choices and persists the selection', () => {
    const settings: Record<string, unknown> = {};
    expect(hermesChatUIConfig.getPermissionModeOptions!(settings).map(option => option.value))
      .toEqual(['default', 'accept_edits', 'dont_ask']);
    hermesChatUIConfig.applyPermissionMode!('accept_edits', settings);
    expect(hermesChatUIConfig.resolvePermissionMode!(settings)).toBe('accept_edits');
    hermesChatUIConfig.applyPermissionMode!('dont_ask', settings);
    expect(hermesChatUIConfig.resolvePermissionMode!(settings)).toBe('dont_ask');
    hermesChatUIConfig.applyPermissionMode!('unknown', settings);
    expect(hermesChatUIConfig.resolvePermissionMode!(settings)).toBe('default');
  });
});
