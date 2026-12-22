import type { MouseEventHandler } from 'preact';

export interface SelectableDropdownGroup {
  label: string;
  start: number;
  end: number;
}

export interface SelectableDropdownGroupStyle {
  groupClassName: string;
  headingClassName: string;
}

export interface SelectableDropdownViewProps<T> {
  items: T[];
  listboxId?: string;
  itemClassName: string;
  emptyClassName: string;
  emptyText: string;
  groups?: readonly SelectableDropdownGroup[];
  groupStyle?: SelectableDropdownGroupStyle;
  renderItem: (item: T, itemEl: HTMLElement) => void;
  getItemClass?: (item: T) => string | string[] | undefined;
  onItemClick?: (item: T, index: number, e: MouseEvent) => void;
  onItemHover?: (item: T, index: number) => void;
  itemEls: Array<HTMLElement | undefined>;
}

export function SelectableDropdownView<T>({
  items,
  listboxId,
  itemClassName,
  emptyClassName,
  emptyText,
  groups,
  groupStyle,
  renderItem,
  getItemClass,
  onItemClick,
  onItemHover,
  itemEls,
}: SelectableDropdownViewProps<T>) {
  if (items.length === 0) {
    return <div className={emptyClassName}>{emptyText}</div>;
  }

  const renderOption = (item: T, index: number) => {
    const extraClass = getItemClass?.(item);
    const className = [
      itemClassName,
      ...(Array.isArray(extraClass) ? extraClass : [extraClass ?? '']),
    ].filter(Boolean).join(' ');

    const assignItemElement = (itemEl: HTMLElement | null): void => {
      if (!itemEl) return;
      itemEls[index] = itemEl;
      // Legacy callers populate the item element imperatively. Clear that
      // content before Preact reuses the element for a later render.
      itemEl.replaceChildren();
      renderItem(item, itemEl);
    };

    const handleClick: MouseEventHandler<HTMLDivElement> = event => {
      onItemClick?.(item, index, event);
    };

    return (
      <div
        className={className}
        id={listboxId ? `${listboxId}-option-${index}` : undefined}
        role={listboxId ? 'option' : undefined}
        ref={assignItemElement}
        onClick={handleClick}
        onMouseEnter={() => onItemHover?.(item, index)}
      />
    );
  };

  if (!groups || !groupStyle) return items.map(renderOption);
  return groups.map(({ label, start, end }) => {
    const headingId = `${listboxId ?? 'claudian-dropdown'}-group-${start}`;
    return (
      <div key={start} className={groupStyle.groupClassName} role="group" aria-labelledby={headingId}>
        <div id={headingId} className={groupStyle.headingClassName}>{label}</div>
        {items.slice(start, end).map((item, offset) => renderOption(item, start + offset))}
      </div>
    );
  });
}
