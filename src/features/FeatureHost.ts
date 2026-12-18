import type { App } from 'obsidian';

import type { SharedAppStorage } from '../core/bootstrap/storage';
import type { ProviderHost } from '../core/providers/ProviderHost';
import type { ProviderId } from '../core/providers/types';
import type { ClaudianSettings } from '../core/types';

export interface FeatureHost {
  readonly app: App;
  readonly providerHost: ProviderHost;
  readonly settings: ClaudianSettings;
  readonly storage: SharedAppStorage;
  getActiveModelSelection(): { providerId: ProviderId; model?: string | null; explicitDraft?: boolean } | null;
  getActiveEnvironmentVariables(providerId?: ProviderId): string;
  mutateSettings(
    mutation: (settings: ClaudianSettings) => void | Promise<void>,
  ): Promise<void>;
}
