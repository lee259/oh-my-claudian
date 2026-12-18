import { Notice } from 'obsidian';
import { useRef, useState } from 'preact/hooks';

import { t } from '@/i18n/i18n';
import { isImeKeyEvent } from '@/utils/keyboard';

import type {
  ProviderModelPickerModel,
  ProviderModelPickerOptions,
  ProviderModelPickerState,
} from './ProviderModelPicker';

const ALL_PROVIDERS_KEY = '';

interface AliasEdits {
  drafts: Map<string, string>;
  queue: Promise<void>;
}

// Keep edits local to one settings panel, including when its provider page is rebuilt.
const panelEdits = new WeakMap<Element, Map<string, AliasEdits>>();

function getAliasEdits({ container, modifier }: ProviderModelPickerOptions): AliasEdits {
  const panel = container.closest?.('.claudian-settings') ?? container;
  const providers = panelEdits.get(panel) ?? new Map<string, AliasEdits>();
  panelEdits.set(panel, providers);
  let edits = providers.get(modifier);
  if (!edits) {
    edits = { drafts: new Map(), queue: Promise.resolve() };
    providers.set(modifier, edits);
  }
  return edits;
}

function ModelAliasInput({
  modelId, drafts, savedValue, defaultLabel, onCommit,
}: {
  modelId: string;
  drafts: Map<string, string>;
  savedValue: string;
  defaultLabel: string;
  onCommit(this: void, value: string): Promise<void>;
}) {
  const cancelled = useRef(false);
  const [, refresh] = useState(0);
  const setDraft = (value: string | null) => {
    if (value === null) drafts.delete(modelId);
    else drafts.set(modelId, value);
    refresh(version => version + 1);
  };
  return (
    <input
      className="claudian-provider-model-picker-selected-alias"
      type="text"
      placeholder={defaultLabel}
      value={drafts.get(modelId) ?? savedValue}
      aria-label={t('settings.customModelAliases.ariaLabel', { model: defaultLabel })}
      aria-description={t('settings.customModelAliases.ariaDescription')}
      onInput={event => setDraft(event.currentTarget.value)}
      onFocus={() => { cancelled.current = false; }}
      onBlur={event => {
        if (cancelled.current) return;
        const submitted = event.currentTarget.value;
        void onCommit(submitted).then(() => {
          if (drafts.get(modelId) === submitted) setDraft(null);
        }).catch(() => {
          new Notice(t('settings.modelPicker.aliasSaveFailed'));
        });
      }}
      onKeyDown={event => {
        if (isImeKeyEvent(event)) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          event.currentTarget.blur();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancelled.current = true;
          setDraft(null);
          event.currentTarget.value = savedValue;
          event.currentTarget.blur();
        }
      }}
    />
  );
}

export interface ProviderModelPickerViewProps {
  options: ProviderModelPickerOptions;
  state: ProviderModelPickerState;
  loadingCatalog: boolean;
  catalogLoadFailed: boolean;
  onLoadCatalog(this: void, force: boolean): void;
  onAliasesChange(this: void, aliases: Record<string, string>): Promise<void>;
  onSelectedIdsChange(this: void, selectedIds: string[]): Promise<void>;
}

function reorderProviderModelIds(
  selectedIds: readonly string[],
  modelId: string,
  targetIndex: number,
): string[] {
  const currentIndex = selectedIds.indexOf(modelId);
  if (currentIndex < 0) return [...selectedIds];
  const next = [...selectedIds];
  next.splice(currentIndex, 1);
  next.splice(Math.max(0, Math.min(targetIndex, next.length)), 0, modelId);
  return next;
}

export function ProviderModelPickerView({
  options,
  state,
  loadingCatalog,
  catalogLoadFailed,
  onLoadCatalog,
  onAliasesChange,
  onSelectedIdsChange,
}: ProviderModelPickerViewProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [providerFilter, setProviderFilter] = useState(ALL_PROVIDERS_KEY);
  const [draggedModelId, setDraggedModelId] = useState<string | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(
    options.initiallyOpen ?? state.selectedIds.length === 0,
  );
  const providers = new Map<string, { count: number; label: string }>();
  for (const model of state.models) {
    if (!model.providerKey || !model.providerLabel) continue;
    const existing = providers.get(model.providerKey);
    if (existing) existing.count += 1;
    else providers.set(model.providerKey, { count: 1, label: model.providerLabel });
  }
  const effectiveProviderFilter = providers.has(providerFilter) || providerFilter === ALL_PROVIDERS_KEY
    ? providerFilter
    : ALL_PROVIDERS_KEY;
  const filteredModels = state.models.filter((model) => {
    if (effectiveProviderFilter !== ALL_PROVIDERS_KEY && model.providerKey !== effectiveProviderFilter) {
      return false;
    }
    const query = searchQuery.trim().toLowerCase();
    return !query || [model.id, model.name, model.providerLabel ?? '', model.description ?? '']
      .some(value => value.toLowerCase().includes(query));
  });
  const selectedIds = new Set(state.selectedIds);
  const catalogStatus = catalogLoadFailed ? 'failed' : state.catalogStatus ?? 'empty';

  // Provider callbacks replace the alias map. Rebase each edit after earlier saves settle.
  const [edits] = useState(() => getAliasEdits(options));
  const persistAlias = (modelId: string, value: string): Promise<void> => {
    const save = edits.queue.then(async () => {
      const aliases = Object.fromEntries(Object.entries(options.getState().aliases));
      const existing = Object.hasOwn(aliases, modelId) ? aliases[modelId] : '';
      const next = value.trim();
      if (next === existing) return;
      if (next) {
        Object.defineProperty(aliases, modelId, {
          value: next, enumerable: true, configurable: true, writable: true,
        });
      } else {
        delete aliases[modelId];
      }
      await onAliasesChange(aliases);
    });
    edits.queue = save.catch(() => undefined);
    return save;
  };

  const persistSelectedIds = async (nextIds: string[]): Promise<boolean> => {
    try {
      await onSelectedIdsChange(nextIds);
      return true;
    } catch (error: unknown) {
      new Notice(error instanceof Error ? error.message : t('common.error'));
      return false;
    }
  };

  const selectedModels = state.selectedIds.map((modelId) => {
    const model = state.models.find(candidate => candidate.id === modelId) ?? {
      id: modelId,
      isAvailable: false,
      name: modelId,
    };
    const defaultLabel = model.aliasPlaceholder
      ?? (model.providerLabel ? `${model.providerLabel}/${model.name}` : model.name);
    const move = (offset: number): void => {
      const currentIndex = state.selectedIds.indexOf(modelId);
      const targetIndex = currentIndex + offset;
      if (targetIndex < 0 || targetIndex >= state.selectedIds.length) return;
      void persistSelectedIds(reorderProviderModelIds(state.selectedIds, modelId, targetIndex));
    };
    return (
      <div
        className={`claudian-provider-model-picker-selected-row${model.isAvailable === false ? ' claudian-provider-model-picker-selected-row--unavailable' : ''}`}
        data-model-id={modelId}
        key={modelId}
        onDragOver={(event) => {
          if (!draggedModelId || draggedModelId === modelId) return;
          event.preventDefault();
          event.currentTarget.classList.add('claudian-provider-model-picker-selected-row--drop-target');
        }}
        onDragLeave={(event) => event.currentTarget.classList.remove('claudian-provider-model-picker-selected-row--drop-target')}
        onDrop={(event) => {
          event.preventDefault();
          event.currentTarget.classList.remove('claudian-provider-model-picker-selected-row--drop-target');
          const sourceModelId = draggedModelId ?? event.dataTransfer?.getData('text/plain') ?? '';
          setDraggedModelId(null);
          if (!sourceModelId || sourceModelId === modelId) return;
          const targetIndex = state.selectedIds.indexOf(modelId);
          void persistSelectedIds(reorderProviderModelIds(state.selectedIds, sourceModelId, targetIndex));
        }}
      >
        <button
          type="button"
          className="claudian-provider-model-picker-selected-drag"
          aria-label={t('settings.modelPicker.reorderLabel', { model: defaultLabel })}
          data-tooltip-position="top"
          draggable={state.selectedIds.length > 1}
          onDragStart={(event) => {
            setDraggedModelId(modelId);
            event.currentTarget.closest('.claudian-provider-model-picker-selected-row')
              ?.classList.add('claudian-provider-model-picker-selected-row--dragging');
            event.dataTransfer?.setData('text/plain', modelId);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
          }}
          onDragEnd={(event) => {
            setDraggedModelId(null);
            event.currentTarget.closest('.claudian-provider-model-picker-selected-row')
              ?.classList.remove('claudian-provider-model-picker-selected-row--dragging');
          }}
          onKeyDown={(event) => {
            const offset = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
            if (offset === 0) return;
            event.preventDefault();
            move(offset);
          }}
        >
          ⋮⋮
        </button>
        <div className="claudian-provider-model-picker-selected-info">
          <div className="claudian-provider-model-picker-selected-title">
            {model.providerLabel && (
              <span className="claudian-provider-model-picker-selected-badge">{model.providerLabel}</span>
            )}
            <span className="claudian-provider-model-picker-selected-name">{model.name}</span>
          </div>
          {model.isAvailable === false && model.unavailableMessage && (
            <div className="claudian-provider-model-picker-selected-unavailable">{model.unavailableMessage}</div>
          )}
          <div className="claudian-provider-model-picker-selected-id">{model.id}</div>
        </div>
        <div className="claudian-provider-model-picker-selected-controls">
          {options.showAliases !== false && (
            <label className="claudian-provider-model-picker-selected-alias-field">
              <span className="claudian-provider-model-picker-selected-alias-label">{t('settings.modelPicker.aliasLabel')}</span>
              <ModelAliasInput
                modelId={model.id}
                drafts={edits.drafts}
                savedValue={Object.hasOwn(state.aliases, model.id) ? state.aliases[model.id] : ''}
                defaultLabel={defaultLabel}
                onCommit={value => persistAlias(model.id, value)}
              />
            </label>
          )}
          <button
            type="button"
            className="claudian-provider-model-picker-selected-remove"
            aria-label={t('settings.modelPicker.removeLabel', { model: defaultLabel })}
            onClick={() => void persistSelectedIds(state.selectedIds.filter(id => id !== model.id))}
          >
            ×
          </button>
        </div>
      </div>
    );
  });

  return (
    <div
      className={`claudian-provider-model-picker claudian-provider-model-picker--${options.modifier}`}
      data-catalog-status={catalogStatus}
    >
      <div className="claudian-provider-model-picker-summary">
        <span>{t('settings.modelPicker.visible')}</span>
        <span className="claudian-provider-model-picker-summary-value">{state.selectedIds.length}</span>
        <span>
          {t('settings.modelPicker.ofDiscovered', { count: state.discoveredCount })}
          {providers.size > 0 && (providers.size === 1
            ? t('settings.modelPicker.oneProvider')
            : t('settings.modelPicker.manyProviders', { count: providers.size }))}
        </span>
      </div>
      <div className={`claudian-provider-model-picker-selected${state.selectedIds.length ? '' : ' claudian-hidden'}`}>
        {state.selectedIds.length > 0 && (
          <>
            <div className="claudian-provider-model-picker-selected-header">
              <span className="claudian-provider-model-picker-selected-label">{t('settings.modelPicker.selected', { count: state.selectedIds.length })}</span>
              <button
                type="button"
                className="claudian-provider-model-picker-selected-clear"
                aria-label={t('settings.modelPicker.clearAllLabel', { provider: options.providerName })}
                onClick={() => void persistSelectedIds([])}
              >
                {t('common.clearAll')}
              </button>
            </div>
            <div className="claudian-provider-model-picker-selected-rows">{selectedModels}</div>
          </>
        )}
      </div>
      <details
        className="claudian-provider-model-picker-catalog"
        open={catalogOpen}
        onToggle={(event) => {
          const isOpen = event.currentTarget.open;
          setCatalogOpen(isOpen);
          if (isOpen) onLoadCatalog(false);
        }}
      >
        <summary className="claudian-provider-model-picker-catalog-summary">
          <span className="claudian-provider-model-picker-catalog-caret">▸</span>
          <span className="claudian-provider-model-picker-catalog-title">{t('settings.modelPicker.browse')}</span>
          <span className="claudian-provider-model-picker-catalog-count">
            {loadingCatalog
              ? t('settings.modelPicker.loadingModels')
              : state.discoveredCount > 0
              ? t('settings.modelPicker.available', { count: state.discoveredCount })
              : t('settings.modelPicker.noneDiscovered')}
          </span>
        </summary>
        <div className="claudian-provider-model-picker-controls">
          <input
            className="claudian-provider-model-picker-search"
            type="search"
            aria-label={t('settings.modelPicker.filterLabel', { provider: options.providerName })}
            placeholder={options.searchPlaceholder ?? t('settings.modelPicker.searchPlaceholder')}
            value={searchQuery}
            onInput={(event) => setSearchQuery(event.currentTarget.value)}
          />
          <select
            className={`claudian-provider-model-picker-provider${providers.size === 0 ? ' claudian-hidden' : ''}`}
            value={effectiveProviderFilter}
            aria-label={t('settings.modelPicker.providerFilterLabel')}
            onChange={(event) => setProviderFilter(event.currentTarget.value)}
          >
            <option value={ALL_PROVIDERS_KEY}>{t('settings.modelPicker.allProviders', { count: state.models.length })}</option>
            {[...providers.entries()]
              .sort(([, left], [, right]) => left.label.localeCompare(right.label))
              .map(([key, provider]) => (
                <option value={key} key={key}>{`${provider.label} (${provider.count})`}</option>
              ))}
          </select>
          <button
            type="button"
            className="claudian-provider-model-picker-action"
            disabled={loadingCatalog}
            onClick={() => onLoadCatalog(true)}
          >
            {loadingCatalog
              ? t('settings.modelPicker.loading')
              : state.discoveredCount > 0
              ? t('common.refresh')
              : t('settings.modelPicker.discover')}
          </button>
        </div>
        <div className="claudian-provider-model-picker-list">
          {catalogLoadFailed && !loadingCatalog && filteredModels.length > 0 && (
            <div className="claudian-provider-model-picker-empty" role="alert">
              {options.failedCatalogText}
            </div>
          )}
          {filteredModels.length === 0 ? (
            <div className="claudian-provider-model-picker-empty">
              {loadingCatalog
                ? options.loadingCatalogText
                : catalogLoadFailed
                ? options.failedCatalogText
                : state.models.length === 0
                ? options.emptyCatalogText
                : t('settings.modelPicker.noMatch')}
            </div>
          ) : filteredModels.map((model: ProviderModelPickerModel) => {
            const isSelected = selectedIds.has(model.id);
            const badgeLabel = model.isAvailable === false
              ? t('settings.modelPicker.unavailable')
              : model.catalogBadge ?? model.providerLabel;
            return (
              <label
                className={`claudian-provider-model-picker-row${isSelected ? ' claudian-provider-model-picker-row--selected' : ''}`}
                title={model.id}
                key={model.id}
              >
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={(event) => {
                    const selecting = event.currentTarget.checked;
                    const currentIds = options.getState().selectedIds;
                    const nextIds = selecting
                      ? [...currentIds, model.id]
                      : currentIds.filter(id => id !== model.id);
                    void persistSelectedIds(nextIds)
                      .then(async (saved) => {
                        if (saved && selecting) await options.onModelSelected?.(model);
                      })
                      .catch((error: unknown) => {
                        new Notice(error instanceof Error ? error.message : t('common.error'));
                      });
                  }}
                />
                <div className="claudian-provider-model-picker-row-text">
                  <div className="claudian-provider-model-picker-row-header">
                    <span className="claudian-provider-model-picker-row-name">{model.name}</span>
                    {badgeLabel && (
                      <span
                        className={`claudian-provider-model-picker-row-badge${model.isAvailable === false ? ' claudian-provider-model-picker-row-badge--unavailable' : ''}`}
                        title={model.isAvailable === false
                          ? model.unavailableTitle ?? t('settings.modelPicker.unavailableTitle', { provider: options.providerName })
                          : undefined}
                      >
                        {badgeLabel}
                      </span>
                    )}
                  </div>
                  <div className="claudian-provider-model-picker-row-meta">{model.id}</div>
                  {model.description && <div className="claudian-provider-model-picker-row-desc">{model.description}</div>}
                </div>
              </label>
            );
          })}
        </div>
      </details>
    </div>
  );
}
