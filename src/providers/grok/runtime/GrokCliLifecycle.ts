import { createHostCliLifecycleAdapter } from '@/core/providers/cli/HostCliLifecycleAdapter';

import { grokCliMetadata } from './GrokCliMetadata';
import { buildGrokLaunchEnvironment } from './GrokRuntimeEnvironment';

export const grokCliLifecycle = createHostCliLifecycleAdapter('grok', grokCliMetadata, {
  identityPattern: /grok\s+build|\bstdio\b/iu,
  environment: (host, cliPath) => buildGrokLaunchEnvironment(host.environmentText, cliPath ?? ''),
});
