import type { App } from 'obsidian';
import { Modal, Notice, Setting } from 'obsidian';
import { h } from 'preact';

import {
  getEnvironmentScopeUpdates,
  resolveEnvironmentSnippetScope,
} from '../../core/providers/providerEnvironment';
import type { ProviderHost } from '../../core/providers/ProviderHost';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import {
  type EnvironmentScope,
  type EnvSnippet,
} from '../../core/types';
import { t } from '../../i18n/i18n';
import { formatContextLimit, parseContextLimit, parseEnvironmentVariables } from '../../utils/env';
import { confirmDelete } from '../modals/ConfirmModal';
import { createPreactRoot, type PreactRoot } from '../ui/PreactRoot';
import { EnvSnippetListView } from './EnvSnippetListView';

const snippetInputs = new WeakSet<Event>();

function defineOwnEntry<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function copyOwnEntries<T>(record: Record<string, T> | undefined): Record<string, T> {
  const copy: Record<string, T> = {};
  if (!record) return copy;
  for (const key of Object.keys(record)) {
    defineOwnEntry(copy, key, record[key]);
  }
  return copy;
}

export class EnvSnippetModal extends Modal {
  plugin: ProviderHost;
  snippet: EnvSnippet | null;
  snippetScope: EnvironmentScope;
  onSave: (snippet: EnvSnippet) => void | Promise<void>;

  constructor(
    app: App,
    plugin: ProviderHost,
    snippet: EnvSnippet | null,
    scope: EnvironmentScope,
    onSave: (snippet: EnvSnippet) => void | Promise<void>,
    private readonly initialEnvironment?: string,
  ) {
    super(app);
    this.plugin = plugin;
    this.snippet = snippet;
    this.snippetScope = scope;
    this.onSave = onSave;
  }

  onOpen() {
    const { contentEl } = this;
    this.setTitle(this.snippet ? t('settings.envSnippets.modal.titleEdit') : t('settings.envSnippets.modal.titleSave'));

    this.modalEl.addClass('claudian-env-snippet-modal');

    let nameEl: HTMLInputElement;
    let descEl: HTMLInputElement;
    let envVarsEl: HTMLTextAreaElement;
    const contextLimitInputs: Map<string, HTMLInputElement> = new Map();
    const modelAliasInputs: Map<string, HTMLInputElement> = new Map();
    let contextLimitsContainer: HTMLElement | null = null;

    // !e.isComposing for IME support (Chinese, Japanese, Korean, etc.)
    let saving = false;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void saveSnippet();
      } else if (e.key === 'Escape' && !e.isComposing) {
        e.preventDefault();
        if (saving) e.stopPropagation();
        else this.close();
      }
    };

    const saveSnippet = async () => {
      if (saving) return;
      const name = nameEl.value.trim();
      if (!name) {
        new Notice(t('settings.envSnippets.nameRequired'));
        return;
      }

      const contextLimits: Record<string, number> = {};
      for (const [modelId, input] of contextLimitInputs) {
        const value = input.value.trim();
        if (value) {
          const parsed = parseContextLimit(value);
          if (parsed === null) {
            new Notice(t('settings.customContextLimits.invalid'));
            return;
          }
          defineOwnEntry(contextLimits, modelId, parsed);
        }
      }

      const modelAliases: Record<string, string> = {};
      for (const [modelId, input] of modelAliasInputs) {
        const value = input.value.trim();
        if (value) {
          defineOwnEntry(modelAliases, modelId, value);
        }
      }

      const snippet: EnvSnippet = {
        id: this.snippet?.id || `snippet-${Date.now()}`,
        name,
        description: descEl.value.trim(),
        envVars: envVarsEl.value,
        scope: resolveEnvironmentSnippetScope(
          envVarsEl.value,
          this.snippet?.scope ?? this.snippetScope,
        ),
        contextLimits: Object.keys(contextLimits).length > 0 ? contextLimits : undefined,
        modelAliases: modelAliasInputs.size > 0 ? modelAliases : undefined,
      };

      saving = true;
      const controls = contentEl.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLButtonElement>('input, textarea, button');
      for (const control of controls) control.disabled = true;
      try {
        await this.onSave(snippet);
        this.close();
      } catch (error) {
        const committed = error !== null && typeof error === 'object'
          && 'committed' in error && error.committed === true;
        new Notice(committed ? t('settings.envSnippets.savedRefreshFailed')
          : t(this.snippet ? 'settings.envSnippets.updateFailed' : 'settings.envSnippets.saveFailed'));
        if (committed) this.close();
      } finally {
        saving = false;
        for (const control of controls) control.disabled = false;
      }
    };

    const renderContextLimitFields = () => {
      if (!contextLimitsContainer) return;
      contextLimitsContainer.empty();
      contextLimitInputs.clear();
      modelAliasInputs.clear();

      const envVars = parseEnvironmentVariables(envVarsEl.value);
      const uniqueModelIds = ProviderRegistry.getCustomModelIds(envVars);

      if (uniqueModelIds.size === 0) {
        contextLimitsContainer.addClass('claudian-hidden');
        return;
      }

      contextLimitsContainer.removeClass('claudian-hidden');

      const existingLimits = this.snippet?.contextLimits ?? this.plugin.settings.customContextLimits ?? {};
      const existingAliases = this.snippet?.modelAliases ?? this.plugin.settings.customModelAliases ?? {};

      contextLimitsContainer.createDiv({
        text: t('settings.customModelOverrides.name'),
        cls: 'setting-item-name',
      });
      contextLimitsContainer.createDiv({
        text: t('settings.customModelOverrides.desc'),
        cls: 'setting-item-description',
      });

      for (const modelId of uniqueModelIds) {
        const row = contextLimitsContainer.createDiv({ cls: 'claudian-snippet-limit-row' });
        row.createSpan({ text: modelId, cls: 'claudian-snippet-limit-model' });
        row.createSpan({ cls: 'claudian-snippet-limit-spacer' });

        const aliasInput = row.createEl('input', {
          type: 'text',
          placeholder: t('settings.customModelAliases.placeholder'),
          cls: 'claudian-snippet-alias-input',
        });
        aliasInput.value = Object.hasOwn(existingAliases, modelId) ? existingAliases[modelId] : '';
        aliasInput.setAttribute('aria-label', t('settings.customModelAliases.ariaLabel', { model: modelId }));
        aliasInput.setAttribute('aria-description', t('settings.customModelAliases.ariaDescription'));
        modelAliasInputs.set(modelId, aliasInput);

        const input = row.createEl('input', {
          type: 'text',
          placeholder: '200k',
          cls: 'claudian-snippet-limit-input',
        });
        const existingLimit = Object.hasOwn(existingLimits, modelId) ? existingLimits[modelId] : undefined;
        input.value = existingLimit ? formatContextLimit(existingLimit) : '';
        input.setAttribute('aria-label', t('settings.envSnippets.contextWindow', { model: modelId }));
        contextLimitInputs.set(modelId, input);
      }
    };

    new Setting(contentEl)
      .setName(t('settings.envSnippets.modal.name'))
      .setDesc(t('settings.envSnippets.modal.namePlaceholder'))
      .addText((text) => {
        nameEl = text.inputEl;
        nameEl.setAttribute('aria-label', t('settings.envSnippets.modal.name'));
        text.setValue(this.snippet?.name || '');
                text.inputEl.addEventListener('keydown', handleKeyDown);
      });

    new Setting(contentEl)
      .setName(t('settings.envSnippets.modal.description'))
      .setDesc(t('settings.envSnippets.modal.descPlaceholder'))
      .addText((text) => {
        descEl = text.inputEl;
        descEl.setAttribute('aria-label', t('settings.envSnippets.modal.description'));
        text.setValue(this.snippet?.description || '');
                text.inputEl.addEventListener('keydown', handleKeyDown);
      });

    const envVarsSetting = new Setting(contentEl)
      .setName(t('settings.envSnippets.modal.envVars'))
      .setDesc(t('settings.envSnippets.modal.envVarsPlaceholder'))
      .addTextArea((text) => {
        envVarsEl = text.inputEl;
        envVarsEl.setAttribute('aria-label', t('settings.envSnippets.modal.envVars'));
        const envVarsToShow = this.snippet?.envVars ?? this.initialEnvironment
          ?? this.plugin.getEnvironmentVariablesForScope(this.snippetScope);
        text.setValue(envVarsToShow);
        text.inputEl.rows = 8;
        text.inputEl.addEventListener('blur', () => renderContextLimitFields());
      });
    envVarsSetting.settingEl.addClass('claudian-env-snippet-setting');
    envVarsSetting.controlEl.addClass('claudian-env-snippet-control');

    contextLimitsContainer = contentEl.createDiv({ cls: 'claudian-snippet-context-limits' });
    renderContextLimitFields();

    const buttonContainer = contentEl.createDiv({ cls: 'claudian-snippet-buttons' });

    const cancelBtn = buttonContainer.createEl('button', {
      text: t('settings.envSnippets.modal.cancel'),
      cls: 'claudian-cancel-btn',
      attr: { type: 'button' },
    });
    cancelBtn.addEventListener('click', () => this.close());

    const saveBtn = buttonContainer.createEl('button', {
      text: this.snippet ? t('settings.envSnippets.modal.update') : t('settings.envSnippets.modal.save'),
      cls: 'claudian-save-btn',
      attr: { type: 'button' },
    });
    saveBtn.addEventListener('click', () => { void saveSnippet(); });

    // Focus name input after modal is rendered (timeout for Windows compatibility)
    window.setTimeout(() => nameEl?.focus(), 50);
  }

  onClose() {
    const { contentEl } = this;
    contentEl.empty();
  }
}

export class EnvSnippetManager {
  private containerEl: HTMLElement;
  private plugin: ProviderHost;
  private scope: EnvironmentScope;
  private onContextLimitsChange?: () => void;
  private snippetListRoot: PreactRoot | null = null;

  constructor(
    containerEl: HTMLElement,
    plugin: ProviderHost,
    scope: EnvironmentScope,
    onContextLimitsChange?: () => void,
    private readonly getField?: () => HTMLTextAreaElement | null,
  ) {
    this.containerEl = containerEl;
    this.plugin = plugin;
    this.scope = scope;
    this.onContextLimitsChange = onContextLimitsChange;
    this.render();
  }

  private render() {
    this.snippetListRoot?.unmount();
    this.snippetListRoot = null;
    this.containerEl.empty();

    const snippets = this.plugin.settings.envSnippets.filter((snippet) => this.shouldDisplaySnippet(snippet));

    this.snippetListRoot = createPreactRoot(this.containerEl);
    this.snippetListRoot.render(h(EnvSnippetListView, {
      items: snippets,
      labels: {
        name: t('settings.envSnippets.name'),
        add: t('settings.envSnippets.addBtn'),
        empty: t('settings.envSnippets.noSnippets'),
        insert: t('settings.envSnippets.insertBtn'),
        edit: t('settings.envSnippets.editBtn'),
        delete: t('settings.envSnippets.deleteBtn'),
      },
      onAdd: () => {
        void this.saveCurrentEnv();
      },
      onInsert: (id) => {
        const snippet = snippets.find(candidate => candidate.id === id);
        if (snippet) {
          void this.insertSnippetWithNotice(snippet);
        }
      },
      onEdit: (id) => {
        const snippet = snippets.find(candidate => candidate.id === id);
        if (snippet) {
          this.editSnippet(snippet);
        }
      },
      onDelete: (id) => {
        const snippet = snippets.find(candidate => candidate.id === id);
        if (snippet) {
          void this.deleteSnippetWithNotice(snippet);
        }
      },
    }));
  }

  public destroy(): void {
    this.snippetListRoot?.unmount();
    this.snippetListRoot = null;
  }

  private async insertSnippetWithNotice(snippet: EnvSnippet): Promise<void> {
    try {
      await this.insertSnippet(snippet);
    } catch {
      new Notice(t('settings.envSnippets.insertFailed'));
    }
  }

  private async deleteSnippetWithNotice(snippet: EnvSnippet): Promise<void> {
    try {
      if (await confirmDelete(this.plugin.app, t('settings.envSnippets.deleteConfirm', { name: snippet.name }))) {
        await this.deleteSnippet(snippet);
      }
    } catch {
      new Notice(t('settings.envSnippets.deleteFailed'));
    }
  }

  private async saveCurrentEnv() {
    const modal = new EnvSnippetModal(
      this.plugin.app,
      this.plugin,
      null,
      this.scope,
      async (snippet) => {
        await this.commitSnippet((settings) => { settings.envSnippets.push(snippet); });
        new Notice(t('settings.envSnippets.savedNotice', { name: snippet.name }));
      },
      this.getField?.()?.value,
    );
    modal.open();
  }

  private async insertSnippet(snippet: EnvSnippet) {
    const snippetContent = snippet.envVars.trim();
    const updates = getEnvironmentScopeUpdates(
      snippetContent,
      snippet.scope ?? this.scope,
    );

    // Keep drafts visible until persistence succeeds. An intervening edit owns the field.
    const fields = updates.map(({ scope, envText }) => {
      const field = this.getTextarea(scope);
      const previous = field && this.plugin.getEnvironmentVariablesForScope(scope);
      let edited = false;
      const onInput = (event: Event) => {
        if (!snippetInputs.has(event)) edited = true;
      };
      field?.addEventListener('input', onInput);
      return (applied: boolean) => {
        field?.removeEventListener('input', onInput);
        if (!field || edited || !field.isConnected) return;
        // Publication can fail after the environment was already committed.
        if (!applied && (previous === envText || this.plugin.getEnvironmentVariablesForScope(scope) !== envText)) return;
        field.value = envText;
        const event = new Event('input', { bubbles: true });
        snippetInputs.add(event);
        field.dispatchEvent(event);
      };
    });
    let applied = false;
    try {
      if (updates.length === 1) {
        await this.plugin.applyEnvironmentVariables(updates[0].scope, updates[0].envText);
      } else if (updates.length > 1) {
        await this.plugin.applyEnvironmentVariablesBatch(updates);
      }
      applied = true;
    } finally {
      for (const finish of fields) finish(applied);
    }

    // Legacy snippets without contextLimits don't modify limits
    await this.plugin.mutateSettings((settings) => {
      if (snippet.contextLimits) {
        const nextLimits = copyOwnEntries(settings.customContextLimits);
        for (const [modelId, value] of Object.entries(snippet.contextLimits)) {
          defineOwnEntry(nextLimits, modelId, value);
        }
        settings.customContextLimits = nextLimits;
      }

      // Legacy snippets without modelAliases don't modify aliases. Snippets saved
      // with alias fields clear aliases for their own model IDs when left empty.
      if (snippet.modelAliases) {
        const modelIds = ProviderRegistry.getCustomModelIds(parseEnvironmentVariables(snippet.envVars));
        const nextAliases = copyOwnEntries(settings.customModelAliases);
        for (const modelId of modelIds) {
          const alias = Object.hasOwn(snippet.modelAliases, modelId)
            ? snippet.modelAliases[modelId]?.trim()
            : undefined;
          if (alias) {
            defineOwnEntry(nextAliases, modelId, alias);
          } else {
            delete nextAliases[modelId];
          }
        }
        settings.customModelAliases = nextAliases;
      }
    });

    this.onContextLimitsChange?.();
    if (snippet.modelAliases) this.plugin.notifyProviderChatOptionsChanged('claude');
  }

  private editSnippet(snippet: EnvSnippet) {
    const modal = new EnvSnippetModal(
      this.plugin.app,
      this.plugin,
      snippet,
      this.scope,
      async (updatedSnippet) => {
        await this.commitSnippet((settings) => {
          const index = settings.envSnippets.findIndex(s => s.id === snippet.id);
          if (index === -1) throw new Error('Environment snippet no longer exists');
          settings.envSnippets[index] = updatedSnippet;
        });
        new Notice(t('settings.envSnippets.updatedNotice', { name: updatedSnippet.name }));
      }
    );
    modal.open();
  }

  private async commitSnippet(mutation: Parameters<ProviderHost['mutateSettings']>[0]): Promise<void> {
    try {
      await this.plugin.mutateSettings(mutation);
    } catch (error) {
      const committed = error !== null && typeof error === 'object'
        && 'committed' in error && error.committed === true;
      if (committed) {
        try { this.render(); } catch { /* Preserve the committed error. */ }
      }
      throw error;
    }
    try {
      this.render();
    } catch (cause) {
      throw Object.assign(new Error('Settings saved but refresh failed', { cause }), { committed: true });
    }
  }

  private async deleteSnippet(snippet: EnvSnippet) {
    await this.plugin.mutateSettings((settings) => {
      settings.envSnippets = settings.envSnippets.filter(s => s.id !== snippet.id);
    });
    this.render();
    new Notice(t('settings.envSnippets.deletedNotice', { name: snippet.name }));
  }

  public refresh() {
    this.render();
  }

  private shouldDisplaySnippet(snippet: EnvSnippet): boolean {
    if (this.scope === 'shared') {
      return !snippet.scope || snippet.scope === 'shared';
    }

    return snippet.scope === this.scope;
  }

  private getTextarea(scope: EnvironmentScope): HTMLTextAreaElement | null {
    if (scope === this.scope && this.getField) return this.getField();
    const selector = `.claudian-settings-env-textarea[data-env-scope="${scope}"]`;
    return this.containerEl.ownerDocument.querySelector<HTMLTextAreaElement>(selector);
  }
}
