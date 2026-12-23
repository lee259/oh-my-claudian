import type { Ref } from 'preact';
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'preact/hooks';

import { t } from '@/i18n/i18n';

import type {
  ProviderIconSvg,
  ProviderId,
  ProviderReasoningOption,
  ProviderServiceTierToggleConfig,
  ProviderUIOption,
} from '../../../core/providers/types';
import type { StoredChatModelSelection } from '../../../core/types/settings';
import { ObsidianIcon } from '../../../shared/ui/ObsidianIcon';

export interface ModelControls {
  label: string;
  open: () => void;
}

export interface ModelSelectorViewProps {
  controlsRef?: Ref<ModelControls | null>;
  id: string;
  models: ProviderUIOption[];
  currentModel: string;
  currentProviderId?: ProviderId;
  providerBound?: boolean;
  favoriteModels?: StoredChatModelSelection[];
  onFavoriteToggle?: (model: ProviderUIOption) => void;
  displayModelLabel: string;
  providerIcon?: ProviderIconSvg;
  modelTitle: string;
  reasoningReturnPoints?: Map<string, string>;
  reasoningOptions: ProviderReasoningOption[];
  reasoningValue: string;
  reasoningDefaultValue: string;
  reasoningLabel: string;
  serviceTier: ProviderServiceTierToggleConfig | null;
  onModelChange: (model: ProviderUIOption) => void;
  onReasoningChange: (value: string) => void | Promise<void>;
  onServiceTierChange: (serviceTier: string) => void;
}

function effortLabel(option: ProviderReasoningOption): string {
  // Only translate canonical labels. Keep provider-specific names and budget units.
  if (option.label.toLowerCase() !== option.value) return option.label;
  switch (option.value) {
    case 'low': return t('chat.modelPicker.lowEffort');
    case 'medium': return t('chat.modelPicker.mediumEffort');
    case 'high': return t('chat.modelPicker.highEffort');
    case 'xhigh': return t('chat.modelPicker.xhighEffort');
    default: return option.label;
  }
}

function ProviderIcon({ icon }: { icon: ProviderIconSvg }) {
  if (icon.kind === 'composite') {
    return (
      <svg aria-hidden="true" className="claudian-provider-icon claudian-model-provider-icon" viewBox={icon.viewBox} fill="none">
        {icon.children.map((child, index) => child.tag === 'path'
          ? <path key={index} {...child.attributes} />
          : child.tag === 'image' ? <image key={index} {...child.attributes} />
          : <g key={index} {...child.attributes}>
            {child.children.map((nestedChild, nestedIndex) => (
              <path key={nestedIndex} {...nestedChild.attributes} />
            ))}
          </g>)}
      </svg>
    );
  }

  return (
    <svg aria-hidden="true" className="claudian-provider-icon claudian-model-provider-icon" viewBox={icon.viewBox} fill="none">
      <path d={icon.path} fill={icon.fill ?? 'currentColor'} />
    </svg>
  );
}

export function ModelSelectorView({
  id,
  controlsRef,
  models: catalog,
  providerBound = false,
  currentModel,
  currentProviderId = catalog.find(model => model.value === currentModel)?.providerId ?? '',
  favoriteModels = [],
  onFavoriteToggle,
  displayModelLabel,
  providerIcon,
  reasoningOptions,
  reasoningReturnPoints,
  reasoningValue,
  reasoningDefaultValue,
  reasoningLabel,
  serviceTier,
  onModelChange,
  onReasoningChange,
  onServiceTierChange,
}: ModelSelectorViewProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const openedSettings = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const optionsRef = useRef<HTMLDivElement>(null);
  const openFromKeyboardRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [reasoningPreviewIndex, setReasoningPreviewIndex] = useState<number | null>(null);
  const reasoningInteractionRef = useRef(0);
  // A draft may have only one enabled provider. Session binding alone determines the layout.
  const models = providerBound
    ? catalog.filter(model => !model.providerId || model.providerId === currentProviderId)
    : catalog;
  const showSearch = !providerBound || models.length > 6;
  const providers = Array.from(new Map([...models].reverse().map(model => {
    const providerId = model.providerId ?? currentProviderId;
    return [providerId, { id: providerId, label: model.group ?? providerId, icon: model.providerIcon ?? providerIcon }] as const;
  })).values());
  const activeFilter = !providerBound && (providers.some(provider => provider.id === filter) || filter === 'favorites')
    ? filter
    : 'all';
  const favoriteKeys = new Set(favoriteModels.map(favorite => JSON.stringify([favorite.providerId, favorite.model])));
  const isFavorite = (model: ProviderUIOption): boolean => favoriteKeys.has(
    JSON.stringify([model.providerId ?? currentProviderId, model.value]),
  );
  const normalizedQuery = showSearch ? query.trim().toLocaleLowerCase() : '';
  const visibleModels = [...models].reverse().filter(model => (
    (activeFilter === 'all'
      || (activeFilter === 'favorites' ? isFavorite(model) : (model.providerId ?? currentProviderId) === activeFilter))
    && (!normalizedQuery || [model.label, model.value, model.group ?? ''].some(value => value.toLocaleLowerCase().includes(normalizedQuery)))
  ));
  const isCurrentModel = (model: ProviderUIOption) => model.value === currentModel
    && (model.providerId ?? currentProviderId) === currentProviderId;
  const selectedModelIndex = visibleModels.findIndex(isCurrentModel);
  const hasCurrentModel = models.some(isCurrentModel);
  const reasoningHasChoice = reasoningOptions.length > 1
    || (reasoningOptions.length === 1 && reasoningOptions[0]?.value !== reasoningDefaultValue);
  const selectionKey = JSON.stringify([currentProviderId, currentModel]);
  const [browseKey, setBrowseKey] = useState<string | null>(null);
  const modelNameRef = useRef<HTMLButtonElement>(null);
  const hasControls = hasCurrentModel && (reasoningHasChoice || serviceTier !== null);
  const browsing = !hasControls || browseKey === selectionKey;
  const resetBrowsing = (): void => {
    setFilter('all');
    setQuery('');
  };
  const toggle = reasoningOptions.find(option => option.effortStyle === 'infinity');
  const stops = toggle ? reasoningOptions.filter(option => option !== toggle) : reasoningOptions;
  const activeToggle = toggle && toggle.value === reasoningValue ? toggle : null;
  const returnKey = JSON.stringify([currentProviderId, currentModel]);
  const previous = reasoningReturnPoints?.get(returnKey);
  const resume = stops.find(option => option.value === previous)
    ?? stops.find(option => option.value === reasoningDefaultValue) ?? stops.at(-1);
  const sliderValue = activeToggle ? resume?.value : reasoningValue;
  const committedReasoningIndex = Math.max(0, stops.findIndex(option => option.value === sliderValue));
  const selectedIndex = reasoningPreviewIndex !== null && stops[reasoningPreviewIndex]
    ? reasoningPreviewIndex
    : committedReasoningIndex;
  const selectedReasoning = activeToggle ?? stops[selectedIndex];
  const sliderProgress = selectedIndex / Math.max(1, stops.length - 1);
  // Keep the full name for the picker and accessible label, even in a narrow sidebar.
  const namespaceEnd = /\s|\/$/.test(displayModelLabel) ? 0 : displayModelLabel.lastIndexOf('/') + 1;
  const localLabel = displayModelLabel.slice(namespaceEnd);
  const capacity = localLabel.match(/\[\d+(?:\.\d+)?[km]\]$/i)?.[0] ?? '';
  const modelName = localLabel.slice(0, localLabel.length - capacity.length);
  const family = namespaceEnd && modelName.match(/^([a-zA-Z]{5,})-[a-zA-Z]/)?.[1];
  const compactName = family && !models.some(model => model.label !== displayModelLabel
    && model.label.split('/').at(-1)?.startsWith(family)) ? family : modelName;
  const serviceTierOptions = serviceTier?.options ?? [];
  const standardTier = serviceTierOptions[0];
  const selectedTier = serviceTierOptions.find(option => option.value === serviceTier?.selectedValue);
  const isServiceTierActive = Boolean(
    serviceTier && standardTier && selectedTier && selectedTier.value !== standardTier.value,
  );
  const isFastModeActive = isServiceTierActive && selectedTier?.value === serviceTier?.fastValue;

  useLayoutEffect(() => {
    setQuery('');
    setFilter('all');
  }, [providerBound, showSearch]);

  useEffect(() => {
    reasoningInteractionRef.current++;
    setReasoningPreviewIndex(null);
  }, [currentModel, currentProviderId]);

  useEffect(() => {
    if (!open || !browsing || !optionsRef.current) return;
    const listEl = optionsRef.current;
    if (normalizedQuery) {
      if (!listEl.contains(listEl.ownerDocument.activeElement)) {
        listEl.scrollTop = 0;
      }
      return;
    }
    const selectedRow = listEl.querySelector<HTMLElement>('.claudian-model-row.selected');
    if (selectedRow && typeof selectedRow.scrollIntoView === 'function') {
      selectedRow.scrollIntoView({ block: 'nearest' });
    } else if (!listEl.contains(listEl.ownerDocument.activeElement)) {
      listEl.scrollTop = 0;
    }
  }, [open, browsing, activeFilter, normalizedQuery]);

  useLayoutEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    if (!root) return;
    const ownerDocument = root.ownerDocument;
    if (!browsing) {
      modelNameRef.current?.focus();
    } else if (!showSearch || openFromKeyboardRef.current) {
      const selectedOption = root?.querySelector<HTMLButtonElement>('.claudian-model-option[aria-pressed="true"]');
      (selectedOption ?? root.querySelector<HTMLButtonElement>('.claudian-model-option') ?? triggerRef.current)?.focus();
      openFromKeyboardRef.current = false;
    } else {
      searchRef.current?.focus();
    }

    const handlePointerDown = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const handleKeydown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || !root.contains(ownerDocument.activeElement)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      (openedSettings.current ? settingsTriggerRef.current ?? triggerRef.current : triggerRef.current)?.focus();
    };
    ownerDocument.addEventListener('pointerdown', handlePointerDown, true);
    // Obsidian can stop Escape at the window before it reaches the document.
    ownerDocument.defaultView?.addEventListener('keydown', handleKeydown, true);
    return () => {
      ownerDocument.removeEventListener('pointerdown', handlePointerDown, true);
      ownerDocument.defaultView?.removeEventListener('keydown', handleKeydown, true);
    };
  }, [open, browsing, providerBound, showSearch]);

  const moveModelFocus = (event: KeyboardEvent): void => {
    const navigationKeys = ['ArrowDown', 'ArrowUp', 'Home', 'End'];
    if (!navigationKeys.includes(event.key)) return;
    const options = Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('.claudian-model-option') ?? []);
    if (options.length === 0) return;
    event.preventDefault();
    const index = options.indexOf(event.currentTarget as HTMLButtonElement);
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? options.length - 1
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
    options[nextIndex]?.focus();
  };

  const updateReasoningPreview = (event: Event): void => {
    const index = Number((event.currentTarget as HTMLInputElement).value);
    if (stops[index]) {
      reasoningInteractionRef.current++;
      setReasoningPreviewIndex(index);
    }
  };

  const renderModelOption = (model: ProviderUIOption, index: number) => {
    const selected = index === selectedModelIndex;
    const favorite = isFavorite(model);
    const showProvider = !providerBound && (activeFilter === 'all' || activeFilter === 'favorites');
    return (
      <div
        className={`claudian-model-row${selected ? ' selected' : ''}`}
        key={`${model.providerId ?? currentProviderId}:${model.value}`}
        role="listitem"
      >
        <button
          aria-pressed={selected}
          className={`claudian-model-option${selected ? ' selected' : ''}`}
          data-model-value={model.value}
          tabIndex={selected || (selectedModelIndex === -1 && index === 0) ? 0 : -1}
          type="button"
          onClick={() => {
            if (providerBound && (selected || !hasControls)) {
              setOpen(false);
              triggerRef.current?.focus();
            } else if (selected) setBrowseKey(null);
            onModelChange(model);
          }}
          onKeyDown={moveModelFocus}
        >
          {showProvider && (model.providerIcon ?? providerIcon) && <ProviderIcon icon={(model.providerIcon ?? providerIcon)!} />}
          <span className="claudian-model-option-label">{model.label}</span>
          {selected && <ObsidianIcon className="claudian-model-option-check" icon="check" />}
        </button>
        {!providerBound && onFavoriteToggle && (
          <button
            aria-label={t(favorite ? 'chat.modelPicker.removeNamedFavorite' : 'chat.modelPicker.addNamedFavorite', { model: model.label })}
            aria-pressed={favorite}
            className={`claudian-model-favorite${favorite ? ' is-favorite' : ''}`}
            data-tooltip-position="top"
            type="button"
            onClick={() => {
              if (activeFilter === 'favorites') searchRef.current?.focus();
              onFavoriteToggle(model);
            }}
          >
            <ObsidianIcon icon="star" />
          </button>
        )}
      </div>
    );
  };
  const renderFilter = (value: string, label: string, icon?: ProviderIconSvg, fallbackIcon = 'layers') => (
    <button
      aria-label={label}
      aria-pressed={activeFilter === value}
      className={`claudian-model-provider-filter${activeFilter === value ? ' is-active' : ''}`}
      data-provider-filter={value}
      data-tooltip-position="right"
      key={value}
      type="button"
      onClick={() => setFilter(value)}
    >
      {icon ? <ProviderIcon icon={icon} /> : <ObsidianIcon icon={fallbackIcon} />}
    </button>
  );

  const displayReasoning = selectedReasoning
    ? effortLabel(selectedReasoning)
    : reasoningValue || t('chat.modelPicker.defaultReasoning');
  const stacked = !browsing && reasoningHasChoice;
  const showModels = () => {
    resetBrowsing();
    setBrowseKey(selectionKey);
  };

  const togglePanel = (modelsView: boolean) => {
    if (open && browsing === modelsView) {
      setOpen(false);
      return;
    }
    openedSettings.current = !modelsView;
    openFromKeyboardRef.current = false;
    resetBrowsing();
    setBrowseKey(modelsView ? selectionKey : null);
    setOpen(true);
  };

  useImperativeHandle(controlsRef ?? null, () => hasControls ? {
    label: reasoningHasChoice ? `${reasoningLabel} · ${displayReasoning}` : t('chat.modelPicker.currentSettings'),
    open: () => {
      togglePanel(false);
      // The settings trigger is hidden at this width. Escape returns to the model button.
      openedSettings.current = false;
    },
  } : null);

  return (
    <div
      className={`claudian-model-selector${open ? ' claudian-model-selector--open' : ''}`}
      ref={rootRef}
      onBlur={(event) => {
        if (!rootRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <button
        aria-controls={id}
        aria-expanded={open && browsing}
        aria-haspopup="dialog"
        aria-label={`${t('chat.modelPicker.model')}: ${displayModelLabel}`}
        className="claudian-model-btn"
        data-tooltip-position="top"
        ref={triggerRef}
        type="button"
        onClick={() => togglePanel(true)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          openedSettings.current = false;
          openFromKeyboardRef.current = true;
          setBrowseKey(selectionKey);
          if (!open) resetBrowsing();
          setOpen(true);
        }}
      >
        {providerIcon && <ProviderIcon icon={providerIcon} />}
        <span className="claudian-model-label">
          {namespaceEnd > 0 && <span className="claudian-model-namespace">{displayModelLabel.slice(0, namespaceEnd)}</span>}
          {compactName}
          {compactName !== modelName && <span className="claudian-model-variant">{modelName.slice(compactName.length)}</span>}
          {capacity && <span className="claudian-model-capacity">{capacity}</span>}
        </span>
        {!hasControls && <ObsidianIcon className="claudian-model-chevron" icon="chevron-down" />}
      </button>
      {hasControls && (
        <button
          ref={settingsTriggerRef}
          type="button"
          className="claudian-model-settings-trigger"
          aria-controls={id}
          aria-haspopup="dialog"
          aria-expanded={open && !browsing}
          aria-label={[
            t('chat.modelPicker.currentSettings'),
            reasoningHasChoice ? `${reasoningLabel}: ${displayReasoning}` : null,
            isServiceTierActive
              ? isFastModeActive
                ? t('chat.modelPicker.fastMode')
                : t('chat.modelPicker.speedActive', { label: selectedTier?.label ?? '' })
              : null,
          ].filter(Boolean).join(', ')}
          onClick={() => togglePanel(false)}
        >
          {reasoningHasChoice && <span className="claudian-model-secondary claudian-thinking-current" data-effort={activeToggle?.effortStyle}>{displayReasoning}</span>}
          {isServiceTierActive && <ObsidianIcon className="claudian-model-secondary claudian-service-tier-indicator" icon="zap" />}
          <ObsidianIcon className="claudian-model-chevron" icon="chevron-down" />
        </button>
      )}

      <div
        aria-labelledby={`${id}-dialog-label`}
        className="claudian-model-dropdown"
        data-bound={providerBound}
        data-effort={activeToggle?.effortStyle}
        data-view={browsing ? 'list' : 'controls'}
        hidden={!open}
        id={id}
        role="dialog"
        tabIndex={-1}
      >
        <span id={`${id}-dialog-label`} className="claudian-sr-only">{t('chat.modelPicker.options')}</span>
        <div className="claudian-model-browser">
          {!providerBound && <nav hidden={!browsing} aria-labelledby={`${id}-filter-label`} className="claudian-model-provider-rail">
            <span id={`${id}-filter-label`} className="claudian-sr-only">{t('chat.modelPicker.filter')}</span>
            {renderFilter('favorites', t('chat.modelPicker.favorites'), undefined, 'star')}
            {renderFilter('all', t('chat.modelPicker.all'))}
            <div className="claudian-model-provider-divider" />
            <div className="claudian-model-provider-list">
              {providers.map(provider => renderFilter(provider.id, provider.label || t('chat.modelPicker.currentProvider'), provider.icon))}
            </div>
          </nav>}
          <div className="claudian-model-browser-main">
            {providerBound && browsing && !showSearch && <div className="claudian-model-bound-heading">{t('chat.modelPicker.model')}</div>}
            {showSearch && <div hidden={!browsing} className="claudian-model-search">
              <ObsidianIcon icon="search" />
              <input
                aria-label={t('chat.modelPicker.search')}
                autoComplete="off"
                placeholder={t('chat.modelPicker.search')}
                ref={searchRef}
                spellcheck={false}
                type="search"
                value={query}
                onInput={event => setQuery(event.currentTarget.value)}
                onKeyDown={event => {
                  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                  const options = rootRef.current?.querySelectorAll<HTMLButtonElement>('.claudian-model-option');
                  if (!options?.length) return;
                  event.preventDefault();
                  options[event.key === 'ArrowDown' ? 0 : options.length - 1]?.focus();
                }}
              />
              {query && (
                <button
                  aria-label={t('chat.modelPicker.clearSearch')}
                  className="claudian-model-search-clear"
                  type="button"
                  onClick={() => { setQuery(''); searchRef.current?.focus(); }}
                >
                  <ObsidianIcon icon="x" />
                </button>
              )}
            </div>}
            <div hidden={!browsing} className="claudian-model-options" ref={optionsRef}>
              <span id={`${id}-list-label`} className="claudian-sr-only">{t('chat.modelPicker.model')}</span>
              {visibleModels.length > 0
                ? <div aria-labelledby={`${id}-list-label`} className="claudian-model-list" role="list">{visibleModels.map(renderModelOption)}</div>
                : <div className="claudian-model-empty" role="status">{
                  models.length === 0
                    ? t('chat.modelPicker.empty')
                    : normalizedQuery
                      ? t('chat.modelPicker.noMatches')
                      : t('chat.modelPicker.noFavorites')
                }</div>}
            </div>
            {providerBound && browsing && hasControls && (
              <button type="button" className="claudian-model-bound-settings" onClick={() => setBrowseKey(null)}>
                <span>{reasoningHasChoice ? reasoningLabel : t('chat.modelPicker.currentSettings')}</span>
                {reasoningHasChoice && <span>{displayReasoning}</span>}
                <ObsidianIcon icon="chevron-right" />
              </button>
            )}
            {hasControls && (!providerBound || !browsing) && (
              <section aria-labelledby={`${id}-settings-label`} className="claudian-model-menu-footer">
                <span id={`${id}-settings-label`} className="claudian-sr-only">{t('chat.modelPicker.currentSettings')}</span>
                <div className="claudian-model-settings-heading">
                  <button
                    ref={modelNameRef}
                    type="button"
                    className="claudian-model-settings-name"
                    aria-expanded={browsing}
                    aria-label={browsing
                      ? t('chat.modelPicker.currentSettings')
                      : [`${t('chat.modelPicker.chooseModel')}: ${displayModelLabel}`,
                        stacked && `${reasoningLabel}: ${displayReasoning}`].filter(Boolean).join(', ')}
                    data-tooltip-position="top"
                    onClick={browsing ? () => setBrowseKey(null) : showModels}
                  >
                    {stacked && <span className="claudian-model-current-effort">{displayReasoning}</span>}
                    <span className="claudian-model-current-caption">
                      <span>{displayModelLabel}</span>
                      {browsing && <ObsidianIcon icon="chevron-down" />}
                    </span>
                  </button>
                  {serviceTier && standardTier && (
                    serviceTierOptions.length === 2 && serviceTierOptions[1]?.value === serviceTier.fastValue
                      ? (
                        <button
                          aria-checked={isFastModeActive}
                          aria-label={t('chat.modelPicker.fastMode')}
                          className={`claudian-model-service-tier${isFastModeActive ? ' active' : ''}`}
                          data-tooltip-position="top"
                          role="switch"
                          type="button"
                          onClick={() => onServiceTierChange(
                            isFastModeActive ? standardTier.value : serviceTier.fastValue!,
                          )}
                        >
                          <ObsidianIcon className="claudian-model-service-tier-icon" icon="zap" />
                          {browsing && <>
                            <span>{t('chat.modelPicker.fast')}</span>
                            <span aria-hidden="true" className="claudian-toggle-switch" />
                          </>}
                        </button>
                      )
                      : (
                        <div
                          aria-label={t('chat.modelPicker.speed')}
                          aria-orientation="horizontal"
                          className="claudian-model-service-tiers"
                          role="listbox"
                        >
                          {serviceTierOptions.map((option, index) => (
                            <button
                              aria-label={option.label}
                              aria-selected={option.value === serviceTier.selectedValue}
                              className={`claudian-model-service-tier-option${option.value === serviceTier.selectedValue ? ' selected' : ''}`}
                              data-tooltip-position="top"
                              key={option.value}
                              role="option"
                              type="button"
                              onClick={() => onServiceTierChange(option.value)}
                            >
                              <span aria-hidden="true" className="claudian-model-service-tier-glyph">
                                {index === 0
                                  ? <ObsidianIcon icon="zap-off" />
                                  : Array.from({ length: index }, (_, zapIndex) => (
                                    <ObsidianIcon icon="zap" key={`${option.value}:${zapIndex}`} />
                                  ))}
                              </span>
                              <span className="claudian-model-service-tier-label">{option.label}</span>
                            </button>
                          ))}
                        </div>
                      )
                  )}
                </div>
                <div className="claudian-model-settings-controls">
                  {reasoningHasChoice && (
                    <section aria-labelledby={`${id}-reasoning-label`} className="claudian-thinking-selector">
                      <div className="claudian-model-slider-heading">
                        <span id={`${id}-reasoning-label`} className="claudian-model-slider-label">{reasoningLabel}</span>
                        <span className="claudian-model-slider-value">{displayReasoning}</span>
                      </div>
                      {stops.length > 1 && (<>
                        <div className="claudian-model-slider-endpoints" aria-hidden="true">
                          <span>{t('chat.modelPicker.faster')}</span>
                          <span>{t('chat.modelPicker.smarter')}</span>
                        </div>
                        <div className="claudian-model-slider">
                          <div aria-hidden="true" className="claudian-model-slider-track">
                            <span
                              className="claudian-model-slider-fill"
                              style={{ width: `calc(${sliderProgress * 100}% + ${(0.5 - sliderProgress)} * var(--claudian-model-slider-thumb-width, 24px))` }}
                            />
                          </div>
                          <div aria-hidden="true" className="claudian-model-slider-stops">
                            {stops.map((option, index) => (
                              <span
                                className={`claudian-model-slider-tick${index <= selectedIndex ? ' is-filled' : ''}${option.value === reasoningDefaultValue ? ' is-recommended' : ''}`}
                                key={option.value}
                              />
                            ))}
                          </div>
                          <span
                            aria-hidden="true"
                            className="claudian-model-slider-thumb"
                            style={{ insetInlineStart: `calc(${sliderProgress * 100}% - ${sliderProgress} * var(--claudian-model-slider-thumb-width, 24px))` }}
                          />
                          <input
                            aria-label={reasoningLabel}
                            aria-description={stops[selectedIndex]?.description}
                            aria-valuetext={stops[selectedIndex] && effortLabel(stops[selectedIndex])}
                            className="claudian-model-slider-input"
                            max={String(stops.length - 1)}
                            min="0"
                            step="1"
                            type="range"
                            value={String(selectedIndex)}
                            onInput={updateReasoningPreview}
                            onChange={(event) => {
                              const index = Number(event.currentTarget.value);
                              const option = stops[index];
                              if (!option) return;
                              const interaction = ++reasoningInteractionRef.current;
                              setReasoningPreviewIndex(index);
                              void (async () => {
                                try {
                                  await onReasoningChange(option.value);
                                } finally {
                                  if (reasoningInteractionRef.current === interaction) setReasoningPreviewIndex(null);
                                }
                              })();
                            }}
                          />
                        </div>
                      </>)}
                      {toggle && (
                        <button
                          type="button"
                          className="claudian-model-effort-toggle"
                          aria-label={toggle.label}
                          aria-pressed={Boolean(activeToggle)}
                          data-tooltip-position="top"
                          disabled={!resume}
                          onClick={() => {
                            if (!resume) return;
                            reasoningInteractionRef.current++;
                            setReasoningPreviewIndex(null);
                            if (!activeToggle) reasoningReturnPoints?.set(returnKey, reasoningValue);
                            void onReasoningChange(activeToggle ? resume.value : toggle.value);
                          }}
                        >
                          <ObsidianIcon icon="infinity" />
                        </button>
                      )}
                    </section>
                  )}

                </div>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
