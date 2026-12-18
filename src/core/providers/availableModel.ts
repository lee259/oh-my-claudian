import { toProviderRuntimeModelId } from './modelSelection';
import type { ProviderId, ProviderModelPolicy } from './types';

/** Only match actual options and provider-declared aliases. Never synthesize a default. */
export function findAvailableModel(
  providerId: ProviderId, modelPolicy: ProviderModelPolicy, model: string, settings: Record<string, unknown>,
): string | null {
  const options = modelPolicy.getModelOptions(settings);
  const findOption = (candidateModel: string): string | null => {
    const runtimeModel = toProviderRuntimeModelId(providerId, candidateModel);
    const option = options.find(candidate =>
      candidate.value === candidateModel
      || toProviderRuntimeModelId(providerId, candidate.value) === runtimeModel
    );
    return option?.value ?? null;
  };
  const exactOption = findOption(model);
  if (exactOption) {
    return exactOption;
  }

  const normalizedModel = modelPolicy.normalizeAvailableModelSelection?.(model, {
    ...settings,
    model,
  })?.trim();
  return normalizedModel && normalizedModel !== model
    ? findOption(normalizedModel)
    : null;
}
