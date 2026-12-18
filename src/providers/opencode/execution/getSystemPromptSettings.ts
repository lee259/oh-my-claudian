import type { SystemPromptSettings } from '@/core/prompt/mainAgent';
import type { ProviderWorkerHost } from '@/core/providers/createProviderWorkerHost';

export function getSystemPromptSettings(
  plugin: Pick<ProviderWorkerHost, 'settings'>,
  vaultPath: string,
): SystemPromptSettings {
  return {
    customPrompt: plugin.settings.systemPrompt,
    mediaFolder: plugin.settings.mediaFolder,
    userName: plugin.settings.userName,
    vaultPath,
  };
}
