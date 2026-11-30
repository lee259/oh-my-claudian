import { ProviderRegistry } from '../core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '../core/providers/ProviderWorkspaceRegistry';
import { antigravityProviderRegistration } from './antigravity/registration';
import { claudeProviderRegistration } from './claude/registration';
import { codexProviderRegistration } from './codex/registration';
import { cursorProviderRegistration } from './cursor/registration';
import { deepseekProviderRegistration } from './deepseek/registration';
import { grokProviderRegistration } from './grok/registration';
import { hermesProviderRegistration } from './hermes/registration';
import { ompProviderRegistration } from './omp/registration';
import { opencodeProviderRegistration } from './opencode/registration';
import { piProviderRegistration } from './pi/registration';

let builtInProvidersRegistered = false;

export const BUILT_IN_PROVIDER_MODULES = [
  antigravityProviderRegistration,
  claudeProviderRegistration,
  codexProviderRegistration,
  cursorProviderRegistration,
  grokProviderRegistration,
  opencodeProviderRegistration,
  ompProviderRegistration,
  piProviderRegistration,
  deepseekProviderRegistration,
  hermesProviderRegistration,
] as const;

export function registerBuiltInProviders(): void {
  if (builtInProvidersRegistered) {
    return;
  }

  for (const providerModule of BUILT_IN_PROVIDER_MODULES) {
    ProviderRegistry.register(providerModule.id, providerModule);
    ProviderWorkspaceRegistry.register(providerModule.id, providerModule.workspace);
  }
  builtInProvidersRegistered = true;
}

registerBuiltInProviders();
