import { setIcon } from 'obsidian';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';
import { isImeKeyEvent } from '@/utils/keyboard';

import { getBuiltInCommandsForDropdown } from '../../core/commands/builtInCommands';
import type { ProviderCommandDropdownConfig } from '../../core/providers/commands/ProviderCommandCatalog';
import type {
  ProviderCommandDiscoverySnapshot,
  ProviderCommandDiscoverySource,
} from '../../core/providers/commands/ProviderCommandDiscoveryStore';
import type {
  ProviderCommandEntry,
  ProviderCommandKind,
} from '../../core/providers/commands/ProviderCommandEntry';
import type { ProviderId } from '../../core/providers/types';
import type { SlashCommand } from '../../core/types';
import { normalizeArgumentHint } from '../../utils/slashCommand';
import { positionFixedPanel } from './positionFixedPanel';
import { SelectableDropdown } from './SelectableDropdown';

const GROUP_ORDER = { session: 0, agent: 1, skill: 2 } as const;
const GROUP_LABELS = {
  session: 'chat.slashMenu.sessionActions',
  agent: 'chat.slashMenu.agentCommands',
  skill: 'chat.slashMenu.skills',
} as const;

export interface SlashSessionAction {
  name: string;
  description: string;
  label: string;
  canRun: () => boolean;
  /** Absent when the row inserts a session command to finish in the draft. */
  run?: () => void;
}

interface DropdownItem {
  name: string;
  description?: string;
  argumentHint?: string;
  displayPrefix: string;
  insertPrefix: string;
  group: keyof typeof GROUP_ORDER;
  action?: SlashSessionAction;
  slashCommand?: SlashCommand;
  providerEntry?: ProviderCommandEntry;
}

interface ProviderCommandMatch {
  nameKey: string;
  kind: ProviderCommandKind;
  atInputStartOnly: boolean;
}

export interface SlashCommandDropdownCallbacks {
  onSelect: (command: SlashCommand) => void;
  onHide: () => void;
}

export interface SlashCommandDropdownOptions {
  fixed?: boolean;
  hiddenCommands?: Set<string>;
  /** Whether to include Oh My Claudian chat-action built-ins such as /clear and /fast. */
  includeBuiltIns?: boolean;
  /** Active provider identity, independent of optional catalog availability. */
  providerId?: ProviderId;
  providerConfig?: ProviderCommandDropdownConfig;
  /** Provider-protocol discovery state owned by the active chat tab. */
  providerDiscovery?: ProviderCommandDiscoverySource<ProviderCommandEntry>;
  /** Leading-slash actions owned by the current chat presentation. */
  sessionActions?: readonly SlashSessionAction[];
}

type ProviderDiscoveryViewState = Exclude<
  ProviderCommandDiscoverySnapshot<ProviderCommandEntry>,
  { status: 'idle' }
>;

export class SlashCommandDropdown {
  private containerEl: HTMLElement;
  private dropdownEl: HTMLElement | null = null;
  private scrollEl: HTMLElement | null = null;
  private commandList: SelectableDropdown<DropdownItem> | null = null;
  private providerStateEl: HTMLElement | null = null;
  private inputEl: ComposerInputElement | HTMLInputElement;
  private callbacks: SlashCommandDropdownCallbacks;
  private enabled = true;
  private onInput: () => void;
  private triggerStartIndex = -1;
  private activeTriggerChar = '/';
  private selectedIndex = 0;
  private selectionWasExplicit = false;
  private lastSearchText: string | null = null;
  private providerRefreshEnabled = false;
  private filteredItems: DropdownItem[] = [];
  private isFixed: boolean;
  private includeBuiltIns: boolean;
  private hiddenCommands: Set<string>;
  private readonly sessionActions: ReadonlyMap<string, SlashSessionAction>;

  private providerId: ProviderId | null;
  private providerConfig: ProviderCommandDropdownConfig | null;
  private providerDiscovery: ProviderCommandDiscoverySource<ProviderCommandEntry> | null = null;
  private providerDiscoveryUnsubscribe: (() => void) | null = null;
  private providerSnapshot: ProviderCommandDiscoverySnapshot<ProviderCommandEntry> | null = null;
  private providerCommandsByToken: Map<string, ProviderCommandMatch[]> | null = null;

  constructor(
    containerEl: HTMLElement,
    inputEl: ComposerInputElement | HTMLInputElement,
    callbacks: SlashCommandDropdownCallbacks,
    options: SlashCommandDropdownOptions = {}
  ) {
    this.containerEl = containerEl;
    this.inputEl = inputEl;
    this.callbacks = callbacks;
    this.isFixed = options.fixed ?? false;
    this.includeBuiltIns = options.includeBuiltIns ?? true;
    this.hiddenCommands = options.hiddenCommands ?? new Set();
    this.sessionActions = new Map(options.sessionActions?.map(action => [action.name, action]));
    this.providerId = options.providerId ?? options.providerConfig?.providerId ?? null;
    this.providerConfig = options.providerConfig ?? null;
    this.bindProviderDiscovery(options.providerDiscovery ?? null);

    this.onInput = () => this.handleInputChange();
    this.inputEl.addEventListener('input', this.onInput);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.providerRefreshEnabled = false;
      this.hide();
    }
  }

  setHiddenCommands(commands: Set<string>): void {
    this.hiddenCommands = commands;
  }

  setProviderCatalog(
    config: ProviderCommandDropdownConfig,
    providerDiscovery: ProviderCommandDiscoverySource<ProviderCommandEntry>,
  ): void {
    this.clearProviderView();
    this.providerId = config.providerId;
    this.providerConfig = config;
    this.bindProviderDiscovery(providerDiscovery);
  }

  setProviderId(providerId: ProviderId): void {
    this.providerId = providerId;
  }

  clearProviderCatalog(): void {
    this.clearProviderView();
    this.providerConfig = null;
    this.bindProviderDiscovery(null);
  }

  /** Returns the kind of an exact command token using the same precedence as the dropdown. */
  resolveCommandKind(token: string, atInputStart: boolean): ProviderCommandKind | null {
    const key = token.toLocaleLowerCase();
    if (this.includeBuiltIns && atInputStart && key.startsWith('/')) {
      const name = key.slice(1);
      if (getBuiltInCommandsForDropdown(this.providerId ?? undefined).some(command =>
        command.name.toLocaleLowerCase() === name)) {
        return 'command';
      }
    }

    this.providerCommandsByToken ??= this.indexProviderCommands();
    const match = this.providerCommandsByToken.get(key)?.find(candidate =>
      (!candidate.atInputStartOnly || (this.includeBuiltIns && atInputStart))
      && !this.hiddenCommands.has(candidate.nameKey));
    return match?.kind ?? null;
  }

  private indexProviderCommands(): Map<string, ProviderCommandMatch[]> {
    const byToken = new Map<string, ProviderCommandMatch[]>();
    const builtInCount = this.providerConfig?.builtInCommands?.length ?? 0;
    for (const [index, { name, insertPrefix, kind }] of this.getProviderEntries(true).entries()) {
      const key = `${insertPrefix}${name}`.toLocaleLowerCase();
      const match = { nameKey: name.toLocaleLowerCase(), kind, atInputStartOnly: index < builtInCount };
      const matches = byToken.get(key);
      // Keep discovery order so duplicates retain the existing first-visible-match behavior.
      if (matches) matches.push(match);
      else byToken.set(key, [match]);
    }
    return byToken;
  }

  handleInputChange(): void {
    if (!this.enabled) return;

    const text = this.getInputValue();
    const cursorPos = this.getCursorPosition();
    const textBeforeCursor = text.substring(0, cursorPos);
    const triggerChars = this.providerConfig?.triggerChars ?? ['/'];

    // Scan backward from cursor for the nearest valid trigger char.
    // Valid trigger: at position 0, or preceded by whitespace.
    let triggerIndex = -1;
    let triggerChar = '';

    for (let i = cursorPos - 1; i >= 0; i--) {
      const ch = textBeforeCursor.charAt(i);
      if (/\s/.test(ch)) break;
      if (triggerChars.includes(ch)) {
        if (i === 0 || /\s/.test(textBeforeCursor.charAt(i - 1))) {
          triggerIndex = i;
          triggerChar = ch;
        }
        break;
      }
    }

    if (triggerIndex === -1) {
      this.providerRefreshEnabled = false;
      this.hide();
      return;
    }

    if ((this.inputEl as ComposerInputElement).isChipRange?.(triggerIndex, cursorPos)) {
      this.providerRefreshEnabled = false;
      this.hide();
      return;
    }

    const searchText = textBeforeCursor.substring(triggerIndex + 1);

    if (/\s/.test(searchText)) {
      this.providerRefreshEnabled = false;
      this.hide();
      return;
    }

    this.providerRefreshEnabled = true;
    this.triggerStartIndex = triggerIndex;
    this.activeTriggerChar = triggerChar;
    const isAtPosition0 = triggerIndex === 0;
    void this.showDropdown(searchText, isAtPosition0);
  }

  handleKeydown(e: KeyboardEvent): boolean {
    if (!this.enabled || !this.isVisible() || isImeKeyEvent(e)) return false;

    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && this.filteredItems.length === 0) return false;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        this.navigate(1);
        return true;
      case 'ArrowUp':
        e.preventDefault();
        this.navigate(-1);
        return true;
      case 'Enter':
      case 'Tab':
        if (e.shiftKey || (e.key === 'Tab' && (e.ctrlKey || e.metaKey || e.altKey))) return false;
        if (e.key === 'Tab' && this.filteredItems.length === 0) return false;
        e.preventDefault();
        this.selectItem();
        return true;
      case 'Escape':
        e.preventDefault();
        this.providerRefreshEnabled = false;
        this.hide();
        return true;
    }
    return false;
  }

  isVisible(): boolean {
    return this.dropdownEl?.hasClass('visible') ?? false;
  }

  hide(): void {
    this.selectionWasExplicit = false;
    this.lastSearchText = null;
    this.commandList?.hide();
    if (this.dropdownEl) {
      this.dropdownEl.removeClass('visible');
    }
    this.triggerStartIndex = -1;
    this.callbacks.onHide();
  }

  destroy(): void {
    this.providerDiscoveryUnsubscribe?.();
    this.providerDiscoveryUnsubscribe = null;
    this.providerDiscovery = null;
    this.providerSnapshot = null;
    this.providerCommandsByToken = null;
    this.inputEl.removeEventListener('input', this.onInput);
    this.commandList?.destroy();
    this.commandList = null;
    this.providerStateEl = null;
    this.dropdownEl?.remove();
    this.dropdownEl = null;
    this.scrollEl = null;
  }

  private get providerDiscoveryState(): ProviderDiscoveryViewState | null {
    return this.providerSnapshot?.status === 'idle' ? { status: 'loading' } : this.providerSnapshot;
  }

  private bindProviderDiscovery(
    providerDiscovery: ProviderCommandDiscoverySource<ProviderCommandEntry> | null,
  ): void {
    this.providerDiscoveryUnsubscribe?.();
    this.providerDiscovery = providerDiscovery;
    this.providerSnapshot = providerDiscovery?.getSnapshot() ?? null;
    this.providerCommandsByToken = null;
    this.providerDiscoveryUnsubscribe = providerDiscovery?.subscribe(() => {
      this.providerSnapshot = providerDiscovery.getSnapshot();
      this.providerCommandsByToken = null;
      if (this.isVisible() || this.providerRefreshEnabled) {
        this.handleInputChange();
      }
    }) ?? null;
  }

  private clearProviderView(): void {
    this.filteredItems = [];
    this.hide();
    this.commandList?.destroy();
    this.commandList = null;
    this.providerStateEl = null;
    this.scrollEl?.empty();
  }

  private getInputValue(): string {
    return this.inputEl.value;
  }

  private getCursorPosition(): number {
    return this.inputEl.selectionStart || 0;
  }

  private replaceInputRange(from: number, to: number, value: string): void {
    const replace = (this.inputEl as ComposerInputElement).replaceText;
    if (replace) replace(from, to, value);
    else this.inputEl.value = this.inputEl.value.slice(0, from) + value + this.inputEl.value.slice(to);
  }

  private setCursorPosition(pos: number): void {
    this.inputEl.selectionStart = pos;
    this.inputEl.selectionEnd = pos;
  }

  private showDropdown(searchText: string, isAtPosition0 = true): void {
    const searchLower = searchText.toLowerCase();
    if (this.lastSearchText !== searchText) this.selectionWasExplicit = false;
    this.lastSearchText = searchText;
    const selected = this.selectionWasExplicit ? this.filteredItems[this.selectedIndex] : undefined;
    const selectedKey = selected ? `${selected.displayPrefix}:${selected.providerEntry?.id ?? selected.name}` : null;
    const includeBuiltIns = this.includeBuiltIns
      && isAtPosition0
      && this.activeTriggerChar === '/';

    const defaultIndex = this.updateFilteredItems(searchLower, includeBuiltIns);
    this.finishRender(searchText, selectedKey, defaultIndex);
    if (this.providerSnapshot?.status === 'idle') {
      void this.providerDiscovery?.load().catch(() => {});
    }
  }

  private updateFilteredItems(searchLower: string, includeBuiltIns: boolean): number {
    const rankedItems = this.buildItemList(includeBuiltIns)
      .filter(item =>
        item.name.toLowerCase().includes(searchLower)
        || item.description?.toLowerCase().includes(searchLower)
      )
      .sort((a, b) => {
        const rankDiff = this.getSearchRank(a, searchLower) - this.getSearchRank(b, searchLower);
        if (rankDiff !== 0) return rankDiff;
        const kindRank = (item: DropdownItem): number => {
          if (item.providerEntry?.showKind === false) return 1;
          return item.providerEntry?.kind === 'skill' ? 2 : 0;
        };
        const kindDiff = kindRank(a) - kindRank(b);
        if (kindDiff !== 0) return kindDiff;
        const prefixDiff = a.displayPrefix.localeCompare(b.displayPrefix);
        if (prefixDiff !== 0) return prefixDiff;
        return `${a.displayPrefix}${a.name}`.localeCompare(`${b.displayPrefix}${b.name}`);
      });
    const bestMatch = searchLower ? rankedItems[0] : undefined;
    this.filteredItems = rankedItems.sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group]);
    return bestMatch ? this.filteredItems.indexOf(bestMatch) : 0;
  }

  private getSearchRank(item: DropdownItem, searchLower: string): number {
    if (!searchLower) return 0;
    const nameLower = item.name.toLowerCase();
    if (nameLower === searchLower) return 0;
    if (nameLower.startsWith(searchLower)) return 1;
    if (nameLower.includes(searchLower)) return 2;
    if (item.description?.toLowerCase().includes(searchLower)) return 3;
    return 4;
  }

  private finishRender(searchText: string, selectedKey: string | null, defaultIndex: number): void {
    const hasProviderState = this.providerDiscoveryState?.status !== 'ready'
      && this.providerDiscoveryState !== null;
    if (
      searchText.length > 0
      && this.filteredItems.length === 0
      && !hasProviderState
      && !this.isSkillOnlyTrigger()
    ) {
      this.hide();
      return;
    }

    const previousIndex = selectedKey === null ? -1 : this.filteredItems.findIndex(item =>
      `${item.displayPrefix}:${item.providerEntry?.id ?? item.name}` === selectedKey);
    this.selectedIndex = previousIndex < 0 ? defaultIndex : previousIndex;
    this.render();
  }

  private getProviderEntries(includeBuiltIns: boolean): readonly ProviderCommandEntry[] {
    const discovered = this.providerSnapshot?.status === 'ready' ? this.providerSnapshot.items : [];
    const builtIns = includeBuiltIns ? this.providerConfig?.builtInCommands : undefined;
    return builtIns?.length ? [...builtIns, ...discovered] : discovered;
  }

  private buildItemList(includeBuiltIns: boolean): DropdownItem[] {
    const seenInvocations = new Set<string>();
    const items: DropdownItem[] = [];

    if (includeBuiltIns) {
      for (const action of this.sessionActions.values()) {
        seenInvocations.add(`/${action.name}`);
        if (action.canRun()) {
          items.push({
            name: action.name, description: action.description, displayPrefix: '/',
            insertPrefix: '/', group: 'session', action,
          });
        }
      }
      const builtIns = getBuiltInCommandsForDropdown(this.providerId ?? undefined);
      for (const cmd of builtIns) {
        const invocation = `/${cmd.name.toLowerCase()}`;
        if (!seenInvocations.has(invocation)) {
          seenInvocations.add(invocation);
          items.push({
            name: cmd.name,
            description: cmd.description,
            argumentHint: cmd.argumentHint,
            displayPrefix: '/',
            insertPrefix: '/',
            group: 'session',
            slashCommand: cmd,
          });
        }
      }
    }

    for (const entry of this.getProviderEntries(includeBuiltIns).filter(
      entry => entry.displayPrefix === this.activeTriggerChar
        || (this.activeTriggerChar === '/' && entry.kind === 'skill'),
    )) {
      const nameLower = entry.name.toLowerCase();
      const invocation = `${entry.insertPrefix}${nameLower}`;
      if (seenInvocations.has(invocation) || this.hiddenCommands.has(nameLower)) {
        continue;
      }
      seenInvocations.add(invocation);
      items.push({
        name: entry.name,
        description: entry.description,
        argumentHint: entry.argumentHint,
        displayPrefix: entry.displayPrefix,
        insertPrefix: entry.insertPrefix,
        group: entry.kind === 'skill' && entry.showKind !== false ? 'skill' : 'agent',
        providerEntry: entry,
        slashCommand: {
          id: entry.id,
          name: entry.name,
          description: entry.description,
          content: entry.content,
          argumentHint: entry.argumentHint,
          allowedTools: entry.allowedTools,
          model: entry.model,
          source: entry.source,
          kind: entry.kind,
          disableModelInvocation: entry.disableModelInvocation,
          userInvocable: entry.userInvocable,
          context: entry.context,
          agent: entry.agent,
          hooks: entry.hooks,
        },
      });
    }

    return items;
  }

  private render(): void {
    if (!this.dropdownEl || !this.scrollEl) {
      const cls = 'claudian-slash-dropdown claudian-panel claudian-panel--popup';
      this.dropdownEl = this.containerEl.createDiv({
        cls: this.isFixed ? `${cls} claudian-slash-dropdown-fixed claudian-panel--fixed` : cls,
      });
      this.scrollEl = this.dropdownEl.createDiv({ cls: 'claudian-slash-scroll' });
      this.createShortcutFooter(this.dropdownEl);
    }

    if (
      this.filteredItems.length > 0
      || !this.providerDiscoveryState
      || (this.isSkillOnlyTrigger() && this.providerDiscoveryState.status === 'ready')
    ) {
      this.commandList ??= new SelectableDropdown(this.scrollEl, {
        listClassName: 'claudian-slash-list',
        scrollContainer: this.scrollEl,
        itemClassName: 'claudian-slash-item claudian-panel-option',
        emptyClassName: 'claudian-slash-empty claudian-panel-message',
        groupStyle: { groupClassName: 'claudian-slash-group', headingClassName: 'claudian-slash-group-heading' },
        accessibility: { inputEl: this.inputEl, label: t('common.inputSuggestions') },
      });
      this.commandList.render({
        items: this.filteredItems,
        selectedIndex: this.selectedIndex,
        emptyText: t(this.isSkillOnlyTrigger() ? 'chat.slashMenu.noMatchingSkills' : 'chat.slashMenu.noMatchingCommands'),
        getGroupLabel: item => t(GROUP_LABELS[item.group]),
        renderItem: (item, itemEl) => {
          const kind = item.providerEntry?.showKind === false ? null : item.providerEntry?.kind ?? 'command';
          const iconEl = itemEl.createSpan({
            cls: 'claudian-slash-icon claudian-panel-icon',
            attr: { 'aria-hidden': 'true' },
          });
          setIcon(iconEl, kind === 'skill' ? 'sparkles' : kind === 'command' ? 'terminal' : 'slash');

          const name = `${item.displayPrefix}${item.name}`;
          itemEl.createSpan({ cls: 'claudian-slash-name', text: name, attr: { title: name } });

          const insertHint = !item.action?.run && item.group !== 'skill';
          itemEl.createSpan({
            cls: insertHint ? 'claudian-slash-action claudian-slash-action--insert' : 'claudian-slash-action',
            text: item.action?.label ?? t(item.group === 'skill' ? 'chat.slashMenu.addSkill' : 'chat.slashMenu.insertCommand'),
          });

          if (item.argumentHint) {
            const hint = normalizeArgumentHint(item.argumentHint);
            itemEl.createSpan({ cls: 'claudian-slash-hint', text: hint, attr: { title: hint } });
          }

          if (item.description) {
            itemEl.createDiv({
              cls: 'claudian-slash-desc',
              text: item.description,
              attr: { title: item.description },
            });
          }
        },
        onItemClick: (_item, index) => {
          this.selectedIndex = index;
          this.selectItem();
        },
        onItemHover: (_item, index) => {
          this.selectedIndex = index;
          this.selectionWasExplicit = true;
        },
      });
    } else {
      this.commandList?.destroy();
      this.commandList = null;
    }

    this.renderProviderDiscoveryState();

    this.dropdownEl.addClass('visible');

    if (this.isFixed) {
      positionFixedPanel(this.inputEl, this.dropdownEl, this.scrollEl);
    }
    this.commandList?.updateSelection();
  }

  private renderProviderDiscoveryState(): void {
    if (!this.scrollEl) return;

    const state = this.providerDiscoveryState;
    if (!state || state.status === 'ready') {
      if (this.providerStateEl) {
        // Remove the state marker before detaching so DOM adapters that retain
        // removed children cannot expose stale provider status to selectors.
        this.providerStateEl.className = '';
        this.providerStateEl.empty();
        this.providerStateEl.remove();
        this.providerStateEl = null;
      }
      return;
    }

    const stateEl = this.providerStateEl ?? this.scrollEl.createDiv();
    this.providerStateEl = stateEl;
    stateEl.className = `claudian-slash-provider-state claudian-panel-message is-${state.status}`;
    stateEl.empty();
    const messageEl = stateEl.createSpan({
      cls: 'claudian-slash-provider-state-message',
      attr: { role: 'status' },
    });

    switch (state.status) {
      case 'loading':
        messageEl.setText(t(this.isSkillOnlyTrigger() ? 'chat.slashMenu.loadingSkills' : 'chat.slashMenu.loadingCommands'));
        break;
      case 'empty':
        messageEl.setText(t(this.isSkillOnlyTrigger() ? 'chat.slashMenu.noSkills' : 'chat.slashMenu.noCommands'));
        break;
      case 'requires-session':
        messageEl.setText(state.message);
        break;
      case 'error': {
        messageEl.setText(state.message);
        const retryEl = stateEl.createEl('button', {
          cls: 'claudian-slash-provider-retry',
          text: t(this.isSkillOnlyTrigger() ? 'chat.slashMenu.retrySkills' : 'chat.slashMenu.retryCommands'),
          attr: { type: 'button' },
        });
        retryEl.addEventListener('click', () => {
          void this.providerDiscovery?.retry().catch(() => {});
        });
        break;
      }
    }
  }

  private isSkillOnlyTrigger(): boolean {
    return this.providerConfig?.skillPrefix === this.activeTriggerChar
      && this.providerConfig.commandPrefix !== this.activeTriggerChar;
  }

  private createShortcutFooter(dropdown: HTMLElement): void {
    const footer = dropdown.createDiv({ cls: 'claudian-slash-shortcuts' });
    const shortcuts = [
      { keys: ['↑', '↓'], label: t('chat.slashMenu.navigate'), requiresItems: true },
      { keys: ['↵', 'Tab'], label: t('chat.slashMenu.select'), requiresItems: true },
      { keys: ['Esc'], label: t('common.close'), requiresItems: false },
    ];
    for (const { keys, label, requiresItems } of shortcuts) {
      const shortcut = footer.createSpan({
        cls: requiresItems ? 'claudian-slash-shortcut claudian-slash-shortcut--selection' : 'claudian-slash-shortcut',
      });
      for (const key of keys) {
        shortcut.createEl('kbd', { text: key });
      }
      shortcut.createSpan({ cls: 'claudian-slash-shortcut-label', text: label });
    }
  }

  private navigate(direction: number): void {
    this.commandList?.moveSelection(direction);
    this.selectedIndex = this.commandList?.getSelectedIndex() ?? this.selectedIndex;
    this.selectionWasExplicit = true;
  }

  private notifyInput(): void {
    const EventConstructor = this.inputEl.ownerDocument?.defaultView?.Event ?? Event;
    this.inputEl.dispatchEvent(new EventConstructor('input', { bubbles: true }));
  }

  private selectItem(): void {
    if (this.filteredItems.length === 0) return;

    const selected = this.filteredItems[this.selectedIndex];
    if (!selected) return;

    const text = this.getInputValue();
    const from = this.triggerStartIndex;
    const token = text.slice(from).match(/^\S+/)?.[0] ?? '';
    const to = from + token.length;
    const cursor = this.getCursorPosition();
    // A caret move or selection can leave the old menu visible without firing input.
    if (from < 0 || cursor !== this.inputEl.selectionEnd || cursor > to
      || text.slice(from, cursor) !== this.activeTriggerChar + this.lastSearchText) {
      this.providerRefreshEnabled = false;
      this.hide();
      return;
    }

    const hasArgumentSeparator = text[to] === ' ' || text[to] === '\t';

    if (selected.action && !selected.action.canRun()) {
      this.providerRefreshEnabled = false;
      this.hide();
      return;
    }

    if (selected.action?.run) {
      this.providerRefreshEnabled = false;
      this.hide();
      this.replaceInputRange(from, to + Number(hasArgumentSeparator), '');
      this.setCursorPosition(from);
      this.inputEl.focus();
      this.notifyInput();
      selected.action.run();
      return;
    }

    const invocation = `${selected.insertPrefix}${selected.name}`;
    const insertion = hasArgumentSeparator ? invocation : `${invocation} `;
    const input = this.inputEl as ComposerInputElement;
    if (selected.group === 'skill' && selected.providerEntry && input.replaceWithPickedSkill) {
      const { id, providerId } = selected.providerEntry;
      input.replaceWithPickedSkill(from, to, insertion, { id, providerId, token: invocation });
    } else {
      this.replaceInputRange(from, to, insertion);
    }
    this.setCursorPosition(from + invocation.length + 1);

    this.providerRefreshEnabled = false;
    this.hide();
    if (!input.replaceWithPickedSkill || selected.group !== 'skill') this.notifyInput();
    if (selected.slashCommand) {
      this.callbacks.onSelect(selected.slashCommand);
    }
    this.inputEl.focus();
  }
}
