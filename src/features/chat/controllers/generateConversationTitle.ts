import type { TitleGenerationService } from '@/core/providers/types';

import type { ChatFeatureHost } from '../ChatFeatureHost';

/** Automatic titles and manual retries share the same conditional publication path. */
export async function generateConversationTitle(
  host: Pick<ChatFeatureHost, 'completeTitleGeneration'>,
  service: TitleGenerationService,
  id: string,
  token: symbol,
  content: string,
  refresh: () => void,
): Promise<void> {
  let settled = false;
  try {
    await service.generateTitle(id, content, async (target, result) => {
      if (target !== id || settled) return;
      const changed = await host.completeTitleGeneration(id, token, result.success ? result.title : null);
      settled = true;
      if (changed) refresh();
    });
  } catch {
    // Workspace initialization can fail before the service invokes its callback.
  }
  if (!settled && await host.completeTitleGeneration(id, token, null)) refresh();
}
