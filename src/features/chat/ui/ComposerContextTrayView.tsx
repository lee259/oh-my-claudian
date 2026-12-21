import { t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

import type { ComposerContextItem, ComposerContextSlot } from './ComposerContextTray';

export interface ContextTrayEntry {
  slot: ComposerContextSlot;
  item: ComposerContextItem;
}

export interface ContextTrayLayout {
  hiddenIndices: ReadonlySet<number>;
  showMore: boolean;
  expanded: boolean;
}

export function ComposerLinkedNote({ item }: { item?: ComposerContextItem }) {
  if (!item) return null;
  return (
    <div className="claudian-linked-note-row">
      <button type="button" className="claudian-linked-note-open" onClick={item.onActivate}
        aria-label={t('chat.composer.scopeNote', { note: item.id })} data-tooltip-position="top">
        <ObsidianIcon icon={item.icon ?? 'file-text'} />
        <span>{item.label.replace(/\.md$/i, '')}</span>
      </button>
      {item.onRemove && (
        <button type="button" className="claudian-linked-note-remove" onClick={item.onRemove}
          aria-label={item.removeLabel ?? t('common.remove')} data-tooltip-position="top">
          <ObsidianIcon icon="x" />
        </button>
      )}
    </div>
  );
}

export function ComposerContextTrayView({ entries, layout, onToggleMore, onAlignPreview }: {
  entries: readonly ContextTrayEntry[];
  layout: ContextTrayLayout;
  onToggleMore: () => void;
  onAlignPreview: (chip: HTMLElement) => void;
}) {
  const hiddenCount = layout.hiddenIndices.size;
  const chips = entries.map(({ slot, item }, index) => {
    const classes = [
      'claudian-context-chip', `claudian-context-chip--${item.kind}`,
      item.preview && 'claudian-context-chip--preview',
      item.onRemove && 'claudian-context-chip--removable',
      layout.hiddenIndices.has(index) && 'claudian-context-chip--overflow-hidden',
    ].filter(Boolean).join(' ');
    const label = item.ariaLabel ?? item.label;
    const content = <>
      {item.preview?.imageSrc && <img className="claudian-context-chip-thumbnail" src={item.preview.imageSrc}
        alt="" draggable={false} decoding="async" />}
      {item.icon && <ObsidianIcon className="claudian-context-chip-icon" icon={item.icon} />}
      {!item.preview?.imageSrc && <span className="claudian-context-chip-label">{item.label}</span>}
      {item.detail && <span className="claudian-context-chip-detail">{item.detail}</span>}
    </>;
    return (
      <div key={`${slot}:${item.id}`} className={classes} data-context-slot={slot} data-context-id={item.id}
        tabIndex={item.preview ? 0 : undefined} role={item.preview ? 'group' : undefined}
        aria-label={item.preview ? label : undefined}
        onMouseEnter={item.preview ? event => onAlignPreview(event.currentTarget) : undefined}
        onFocusIn={item.preview ? event => onAlignPreview(event.currentTarget) : undefined}>
        {item.preview && <div className="claudian-context-chip-preview">
          <div className="claudian-context-chip-preview-header">
            <div className="claudian-context-chip-preview-source">
              <div className="claudian-context-chip-preview-heading">{item.preview.heading}</div>
              {item.detail && <div className="claudian-context-chip-preview-detail">{item.detail}</div>}
            </div>
            <div className="claudian-context-chip-preview-actions">
              {item.preview.sourceAction && <button className="claudian-context-chip-preview-action" type="button"
                aria-label={item.preview.sourceAction.label} data-tooltip-position="top" onClick={item.preview.sourceAction.onOpen}>
                <ObsidianIcon icon="locate-fixed" />
              </button>}
              <button className="claudian-context-chip-preview-action claudian-context-chip-preview-action--delete"
                type="button" aria-label={item.preview.deleteLabel} data-tooltip-position="top" onClick={item.preview.onDelete}>
                <ObsidianIcon icon="trash-2" />
              </button>
            </div>
          </div>
          {item.preview.imageSrc
            ? <img className="claudian-context-chip-preview-image" src={item.preview.imageSrc}
              alt={item.preview.content} draggable={false} decoding="async" />
            : <div className="claudian-context-chip-preview-content" aria-live="polite">{item.preview.content}</div>}
        </div>}
        {item.onActivate
          ? <button className="claudian-context-chip-main" type="button" title={!item.preview ? item.title : undefined}
            aria-label={label} onClick={item.onActivate}>{content}</button>
          : <span className="claudian-context-chip-main" title={!item.preview ? item.title : undefined} aria-label={label}>{content}</span>}
        {item.onRemove && <button className="claudian-context-chip-remove" type="button"
          aria-label={item.removeLabel ?? `Remove ${label}`} onClick={item.onRemove}>×</button>}
      </div>
    );
  });
  const firstImage = entries.findIndex(entry => entry.slot === 'images');
  const more = entries.length > 0 && (
    <button className={`claudian-context-more${layout.showMore ? '' : ' claudian-hidden'}`}
      type="button" aria-expanded={layout.expanded}
      aria-label={layout.showMore && !layout.expanded ? t('chat.composer.showMore', { count: hiddenCount }) : undefined}
      onClick={onToggleMore}>
      {layout.showMore ? (layout.expanded ? t('chat.composer.showLess') : t('chat.composer.more', { count: hiddenCount })) : ''}
    </button>
  );
  return (
    <>
      {firstImage !== 0 && chips.length > 0 && (
        <div className="claudian-context-group" key="text">
          {firstImage < 0 ? chips : chips.slice(0, firstImage)}
          {firstImage < 0 && more}
        </div>
      )}
      {firstImage >= 0 && (
        <div className="claudian-context-group claudian-context-images" key="images">
          {chips.slice(firstImage)}
          {more}
        </div>
      )}
    </>
  );
}
