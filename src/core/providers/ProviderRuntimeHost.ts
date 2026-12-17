import type {
  ProviderCliResolutionContext,
  ProviderId,
} from './types';

/** Selection data a provider configuration decoder may use to retain referenced models. */
export interface ProviderSelectionInputs {
  readonly referencedModelIds: readonly string[];
}

/** A single provider's live launch inputs. No document, workspace or mutation authority. */
export interface ProviderLaunchHost {
  readonly vaultPath: string | null;
  readonly additionalArguments: readonly string[];
  readonly config: Readonly<Record<string, unknown>>;
  readonly environmentText: string;
  readonly clientVersion?: string;
  readonly workingDirectory: string;

  resolveCliPath(context?: ProviderCliResolutionContext): Promise<string | null>;
}

/** The smallest writable view for provider-owned catalog and configuration changes. */
export interface ProviderRuntimeHost extends Omit<ProviderLaunchHost, 'additionalArguments' | 'vaultPath'> {
  readonly selection: ProviderSelectionInputs;
  updateConfig(
    mutation: (
      config: Record<string, unknown>,
      selection: ProviderSelectionInputs,
    ) => boolean | Promise<boolean>,
  ): Promise<boolean>;
  notifyChatOptionsChanged(): void;
}

export type ProviderRuntimeHostProviderId = ProviderId;
