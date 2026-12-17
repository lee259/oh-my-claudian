import { createProviderLaunchHost } from '@/core/providers/createProviderLaunchHost';
import { getRuntimeEnvironmentText } from '@/core/providers/providerEnvironment';
import type { ProviderHost } from '@/core/providers/ProviderHost';

import type { PiDiscoveryHost } from '../runtime/PiModelDiscoveryService';
import { getPiProviderSettings } from '../settings';

export function createPiDiscoveryHost(plugin: ProviderHost): PiDiscoveryHost {
  const launch = createProviderLaunchHost(plugin, 'pi');
  return {
    get current() { return getPiProviderSettings(plugin.settings); },
    get workingDirectory() { return launch.workingDirectory; },
    get environmentText() { return getRuntimeEnvironmentText(plugin.settings, 'pi'); },
    resolveCliPath: context => launch.resolveCliPath(context),
  };
}
