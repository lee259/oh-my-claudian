import { type FunctionComponent, h } from 'preact';

import { createPreactRoot, type PreactRoot } from '../ui/PreactRoot';
import { getComposerTextbox } from './ComposerInput';
import {
  type SelectableDropdownGroup,
  type SelectableDropdownGroupStyle,
  SelectableDropdownView,
  type SelectableDropdownViewProps,
} from './SelectableDropdownView';

export interface SelectableDropdownOptions {
  listClassName: string;
  itemClassName: string;
  emptyClassName: string;
  fixed?: boolean;
  fixedClassName?: string;
  scrollSelectedIntoView?: boolean;
  /** Ignore pointer entry caused by keyboard scrolling until the pointer actually moves. */
  shouldSelectOnHover?: () => boolean;
  /** Defaults to the list itself. Grouped menus may scroll a surrounding panel. */
  scrollContainer?: HTMLElement;
  accessibility?: { inputEl: HTMLElement; label: string };
  groupStyle?: SelectableDropdownGroupStyle;
}

export interface SelectableDropdownRenderOptions<T> {
  items: T[];
  selectedIndex: number;
  emptyText: string;
  renderItem: (item: T, itemEl: HTMLElement) => void;
  getItemClass?: (item: T) => string | string[] | undefined;
  /** Consecutive options with the same label share a group. */
  getGroupLabel?: (item: T) => string;
  onItemClick?: (item: T, index: number, e: MouseEvent) => void;
  onItemHover?: (item: T, index: number) => void;
}

let nextListboxId = 0;

export class SelectableDropdown<T> {
  private readonly listboxId = `claudian-suggestions-${++nextListboxId}`;
  private readonly writtenAttributes = new Map<string, string>();
  private containerEl: HTMLElement;
  private dropdownEl: HTMLElement | null = null;
  private listboxLabelEl: HTMLElement | null = null;
  private options: SelectableDropdownOptions;
  private items: T[] = [];
  private itemEls: HTMLElement[] = [];
  private selectedIndex = 0;
  private renderedIndex: number | null = null;
  private root: PreactRoot | null = null;

  constructor(containerEl: HTMLElement, options: SelectableDropdownOptions) {
    this.containerEl = containerEl;
    this.options = options;
  }

  isVisible(): boolean {
    return this.dropdownEl?.hasClass('visible') ?? false;
  }

  getElement(): HTMLElement | null {
    return this.dropdownEl;
  }

  getSelectedIndex(): number {
    return this.selectedIndex;
  }

  getSelectedItem(): T | null {
    return this.items[this.selectedIndex] ?? null;
  }

  getItems(): T[] {
    return this.items;
  }

  hide(): void {
    this.releaseInputAttributes();
    if (this.dropdownEl) {
      this.dropdownEl.removeClass('visible');
    }
  }

  destroy(): void {
    this.releaseInputAttributes();
    this.root?.unmount();
    this.root = null;
    if (this.dropdownEl) {
      this.dropdownEl.remove();
      this.dropdownEl = null;
    }
    if (this.listboxLabelEl) {
      this.listboxLabelEl.remove();
      this.listboxLabelEl = null;
    }
  }

  render(options: SelectableDropdownRenderOptions<T>): void {
    this.items = options.items;
    this.selectedIndex = options.selectedIndex;

    if (!this.dropdownEl) {
      this.dropdownEl = this.createDropdownElement();
    }

    this.itemEls = [];
    this.renderedIndex = null;
    this.releaseInputAttributes();

    const groups: SelectableDropdownGroup[] = [];
    const getGroupLabel = options.getGroupLabel;
    if (this.options.groupStyle && getGroupLabel) {
      options.items.forEach((item, index) => {
        const label = getGroupLabel(item);
        const group = groups.at(-1);
        if (group?.label === label) group.end = index + 1;
        else groups.push({ label, start: index, end: index + 1 });
      });
    }

    if (!this.canMountPreact()) {
      this.renderLegacy(options, groups);
      this.renderedIndex = this.selectedIndex;
      this.dropdownEl.addClass('visible');
      this.updateInputAccessibility();
      return;
    }

    this.root ??= createPreactRoot(this.dropdownEl);

    const view = SelectableDropdownView as FunctionComponent<SelectableDropdownViewProps<T>>;
    this.root?.render(
      h(view, {
        items: options.items,
        itemClassName: this.options.itemClassName,
        emptyClassName: this.options.emptyClassName,
        emptyText: options.emptyText,
        groups: groups.length ? groups : undefined,
        groupStyle: this.options.groupStyle,
        renderItem: options.renderItem,
        getItemClass: options.getItemClass,
        onItemClick: (item, index, e) => {
          this.selectedIndex = index;
          this.updateSelection(false);
          options.onItemClick?.(item, index, e);
        },
        onItemHover: (item, index) => {
          if (this.options.shouldSelectOnHover?.() === false) return;
          this.selectedIndex = index;
          this.updateSelection(false);
          options.onItemHover?.(item, index);
        },
        itemEls: this.itemEls,
        listboxId: this.options.accessibility ? this.listboxId : undefined,
      }),
    );

    this.dropdownEl.addClass('visible');
    this.updateSelection(false);
  }

  private renderLegacy(options: SelectableDropdownRenderOptions<T>, groups: readonly SelectableDropdownGroup[]): void {
    this.dropdownEl?.empty();

    if (options.items.length === 0) {
      const emptyEl = this.dropdownEl?.createDiv({ cls: this.options.emptyClassName });
      emptyEl?.setText(options.emptyText);
      return;
    }

    let parent = this.dropdownEl!;
    let nextGroup = 0;
    const groupStyle = this.options.groupStyle;
    for (let i = 0; i < options.items.length; i++) {
      const group = groups[nextGroup];
      if (groupStyle && group?.start === i) {
        const headingId = `${this.listboxId}-group-${i}`;
        parent = this.dropdownEl!.createDiv({
          cls: groupStyle.groupClassName,
          attr: { role: 'group', 'aria-labelledby': headingId },
        });
        parent.createDiv({
          cls: groupStyle.headingClassName,
          text: group.label,
          attr: { id: headingId },
        });
        nextGroup++;
      }
      const item = options.items[i];
      const itemEl = parent.createDiv({ cls: this.options.itemClassName });
      const extraClass = options.getItemClass?.(item);

      if (Array.isArray(extraClass)) {
        extraClass.forEach(cls => itemEl.addClass(cls));
      } else if (extraClass) {
        itemEl.addClass(extraClass);
      }

      if (i === this.selectedIndex) {
        itemEl.addClass('selected');
      }

      if (this.options.accessibility) {
        itemEl.setAttribute('aria-selected', String(i === this.selectedIndex));
        itemEl.setAttribute('role', 'option');
        itemEl.setAttribute('id', `${this.listboxId}-option-${i}`);
      }
      options.renderItem(item, itemEl);
      itemEl.addEventListener('click', (e) => {
        this.selectedIndex = i;
        this.updateSelection(false);
        options.onItemClick?.(item, i, e);
      });
      itemEl.addEventListener('mouseenter', () => {
        if (this.options.shouldSelectOnHover?.() === false) return;
        this.selectedIndex = i;
        this.updateSelection(false);
        options.onItemHover?.(item, i);
      });
      this.itemEls.push(itemEl);
    }
  }

  updateSelection(scrollSelectedIntoView = true): void {
    const selected = this.itemEls[this.selectedIndex];
    if (this.renderedIndex === null) {
      // Preact may reuse rows from a previous result set with different selection.
      this.itemEls.forEach((row, index) => this.setRowSelected(row, index === this.selectedIndex));
    } else if (this.renderedIndex !== this.selectedIndex) {
      const previous = this.itemEls[this.renderedIndex];
      if (previous) this.setRowSelected(previous, false);
      if (selected) this.setRowSelected(selected, true);
    }
    this.renderedIndex = this.selectedIndex;

    const panel = this.options.scrollContainer ?? this.dropdownEl;
    if (selected && panel && scrollSelectedIntoView && this.options.scrollSelectedIntoView !== false) {
      const bounds = panel.getBoundingClientRect();
      const row = selected.getBoundingClientRect();
      if (row.top < bounds.top) panel.scrollTop -= bounds.top - row.top;
      else if (row.bottom > bounds.bottom) panel.scrollTop += row.bottom - bounds.bottom;
    }
    this.updateInputAccessibility();
  }

  private setRowSelected(row: HTMLElement, selected: boolean): void {
    if (this.options.accessibility) row.setAttribute('aria-selected', String(selected));
    if (selected) row.addClass('selected');
    else row.removeClass('selected');
  }

  private updateInputAccessibility(): void {
    if (!this.options.accessibility || !this.isVisible()) return;
    this.setInputAttribute('aria-autocomplete', 'list');
    this.setInputAttribute('aria-haspopup', 'listbox');
    this.setInputAttribute('aria-controls', this.listboxId);
    const selectedId = this.itemEls[this.selectedIndex]?.getAttribute('id');
    if (selectedId) {
      this.setInputAttribute('aria-activedescendant', selectedId);
    } else {
      const input = getComposerTextbox(this.options.accessibility.inputEl);
      if (input.getAttribute('aria-activedescendant') === this.writtenAttributes.get('aria-activedescendant')) {
        input.removeAttribute('aria-activedescendant');
      }
      this.writtenAttributes.delete('aria-activedescendant');
    }
  }

  private setInputAttribute(attribute: string, value: string): void {
    this.writtenAttributes.set(attribute, value);
    if (this.options.accessibility) getComposerTextbox(this.options.accessibility.inputEl).setAttribute(attribute, value);
  }

  private releaseInputAttributes(): void {
    const input = this.options.accessibility ? getComposerTextbox(this.options.accessibility.inputEl) : undefined;
    const controls = input?.getAttribute('aria-controls');
    // A different popup may have taken over the same textarea.
    if (!controls || controls === this.listboxId) {
      for (const [attribute, value] of this.writtenAttributes) {
        if (input?.getAttribute(attribute) === value) input.removeAttribute(attribute);
      }
    }
    this.writtenAttributes.clear();
  }

  moveSelection(delta: number, scrollSelectedIntoView = true): void {
    const maxIndex = this.items.length - 1;
    this.selectedIndex = Math.max(0, Math.min(maxIndex, this.selectedIndex + delta));
    this.updateSelection(scrollSelectedIntoView);
  }

  private createDropdownElement(): HTMLElement {
    const className = this.options.fixed && this.options.fixedClassName
      ? `${this.options.listClassName} ${this.options.fixedClassName}`
      : this.options.listClassName;

    const element = this.containerEl.createDiv({ cls: className });
    if (this.options.accessibility) {
      const labelId = `${this.listboxId}-label`;
      this.listboxLabelEl = this.containerEl.createDiv({
        cls: 'claudian-sr-only',
        text: this.options.accessibility.label,
      });
      this.listboxLabelEl.setAttribute('id', labelId);
      element.setAttribute('id', this.listboxId);
      element.setAttribute('role', 'listbox');
      element.setAttribute('aria-labelledby', labelId);
    }
    return element;
  }

  private canMountPreact(): boolean {
    return this.containerEl.nodeType === 1
      && this.containerEl.ownerDocument?.nodeType === 9;
  }
}
