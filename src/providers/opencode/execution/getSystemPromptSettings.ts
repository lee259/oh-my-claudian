import type { SystemPromptSettings } from '@/core/prompt/mainAgent';
import type { ProviderHost } from '@/core/providers/ProviderHost';

export function getSystemPromptSettings(
  plugin: Pick<ProviderHost, 'settings'>,
  vaultPath: string,
): SystemPromptSettings {
  return {
    customPrompt: plugin.settings.systemPrompt,
    mediaFolder: plugin.settings.mediaFolder,
    userName: plugin.settings.userName,
    vaultPath,
  };
}
