import * as de from '@/i18n/locales/de.json';
import * as en from '@/i18n/locales/en.json';
import * as es from '@/i18n/locales/es.json';
import * as fr from '@/i18n/locales/fr.json';
import * as ja from '@/i18n/locales/ja.json';
import * as ko from '@/i18n/locales/ko.json';
import * as pt from '@/i18n/locales/pt.json';
import * as ru from '@/i18n/locales/ru.json';
import * as zhCN from '@/i18n/locales/zh-CN.json';
import * as zhTW from '@/i18n/locales/zh-TW.json';

interface TranslationTree {
  [key: string]: string | TranslationTree;
}

const locales = {
  de,
  es,
  fr,
  ja,
  ko,
  pt,
  ru,
  'zh-CN': zhCN,
  'zh-TW': zhTW,
} as const;

const localizedKeys = [
  'chat.composer.placeholder',
  'chat.activity.explored',
  'chat.activity.ranMany',
  'chat.modelPicker.search',
  'chat.modelPicker.noMatches',
  'chat.questions.custom',
  'chat.planApproval.feedbackPlaceholder',
  'chat.instructions.placeholder',
  'chat.approval.title',
  'chat.approval.allow',
  'inlineEdit.insert',
  'settings.mcp.name',
  'settings.slashCommands.promptTemplate',
  'settings.opencodeAgents.descriptionDesc',
  'settings.environmentUpdateFailed',
  'chat.errors.piModelUnavailable',
  'settings.pi.modelsDesc',
  'chat.rewind.confirmMessageConversationOnly',
  'chat.rewind.confirmMessageConflicts',
  'chat.rewind.inProgress',
  'chat.rewind.menuConversationOnly',
  'chat.rewind.menuCodeAndConversation',
  'chat.rewind.noticeConversationOnly',
  'chat.rewind.noticeConversationOnlySaveFailed',
  'chat.fork.errorMessageNotFound',
  'chat.fork.errorNoSession',
  'chat.fork.errorNoActiveTab',
  'chat.bangBash.placeholder',
  'chat.bangBash.commandPanel',
  'chat.bangBash.copyAriaLabel',
  'chat.bangBash.clearAriaLabel',
  'chat.bangBash.statusLabel',
  'chat.bangBash.collapseOutput',
  'chat.bangBash.expandOutput',
  'chat.bangBash.running',
  'chat.bangBash.copyFailed',
  'chat.composer.addContext',
  'chat.composer.externalFilesAndFolders',
  'chat.composer.externalContextManagerTitle',
  'chat.composer.externalContextManagerDescription',
  'chat.composer.externalContextAcrossSessions',
  'chat.composer.externalContextThisConversation',
  'chat.composer.externalContextNoFolders',
  'chat.composer.manageExternalFolders',
  'chat.composer.persistExternalFolder',
  'chat.composer.makeExternalFolderSessionOnly',
  'chat.composer.removeExternalFolder',
  'chat.composer.externalContextPickerTitle',
  'chat.composer.externalContextInvalidPathsRemoved',
  'chat.composer.externalContextCannotPersist',
  'chat.composer.externalContextNoPath',
  'chat.composer.externalContextPathMustBeAbsolute',
  'chat.composer.externalContextPathNotDirectory',
  'chat.composer.externalContextPathNotFile',
  'chat.composer.externalContextPathNotFound',
  'chat.composer.externalContextPermissionDenied',
  'chat.composer.externalContextCannotAccessPath',
  'chat.composer.externalContextSelectedPathNotFileOrFolder',
  'chat.composer.externalContextCannotAccessSelectedPath',
  'chat.composer.externalContextOpenPickerFailed',
  'chat.composer.externalContextAlreadyAdded',
  'chat.composer.externalContextNestedPath',
  'chat.composer.externalContextContainsExistingPath',
  'chat.composer.externalContextAdded',
  'chat.composer.contextPathNotInVault',
  'settings.subagents.name',
  'settings.subagents.desc',
  'settings.subagents.noAgents',
  'settings.subagents.deleteConfirm',
  'settings.subagents.saveFailed',
  'settings.subagents.deleteFailed',
  'settings.subagents.renameCleanupFailed',
  'settings.subagents.created',
  'settings.subagents.updated',
  'settings.subagents.deleted',
  'settings.subagents.duplicateName',
  'settings.subagents.descriptionRequired',
  'settings.subagents.promptRequired',
  'settings.subagents.modal.titleEdit',
  'settings.subagents.modal.titleAdd',
  'settings.subagents.modal.nameDesc',
  'settings.subagents.modal.descriptionDesc',
  'settings.subagents.modal.descriptionPlaceholder',
  'settings.subagents.modal.advancedOptions',
  'settings.subagents.modal.modelDesc',
  'settings.subagents.modal.toolsDesc',
  'settings.subagents.modal.disallowedTools',
  'settings.subagents.modal.disallowedToolsDesc',
  'settings.subagents.modal.skills',
  'settings.subagents.modal.skillsDesc',
  'settings.subagents.modal.prompt',
  'settings.subagents.modal.promptDesc',
  'settings.subagents.modal.promptPlaceholder',
  'settings.enableBangBash.name',
  'settings.enableBangBash.desc',
  'settings.enableBangBash.validation.noNode',
  'settings.requireCommandOrControlEnterToSend.name',
  'settings.requireCommandOrControlEnterToSend.descByDefault',
  'settings.requireCommandOrControlEnterToSend.descWhenRequired',
  'settings.claudeSafeMode.name',
  'settings.claudeSafeMode.desc',
  'settings.codexSafeMode.name',
  'settings.codexSafeMode.desc',
  'settings.customModels.name',
  'settings.customModels.desc',
  'settings.providerEnablement.name',
  'settings.providerEnablement.desc',
  'settings.codex.customModels.name',
  'settings.codex.customModels.desc',
  'settings.codex.reasoningSummary.name',
  'settings.codex.skills.name',
  'settings.codex.subagents.name',
  'settings.agentSkills.sharedExpectation',
  'settings.agentSkills.noSkills',
  'settings.agentSkills.skillBadge',
  'settings.agentSkills.diagnosticsTitle',
  'settings.agentSkills.loadFailed',
  'settings.codex.environment.name',
  'settings.codexSkills.noSkills',
  'settings.codexSubagents.noAgents',
] as const;

const staleBangBashDesc =
  'Type ! on empty input to enter bash mode. Runs commands directly via Node.js child_process.';

function flattenTranslations(
  translations: TranslationTree,
  prefix = '',
  out: Record<string, string> = {}
): Record<string, string> {
  for (const [key, value] of Object.entries(translations)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object') {
      flattenTranslations(value as TranslationTree, nextKey, out);
      continue;
    }

    out[nextKey] = String(value);
  }

  return out;
}

describe('locale files', () => {
  const english = flattenTranslations(en as unknown as TranslationTree);

  it('keeps every locale structurally aligned with English', () => {
    const englishKeys = Object.keys(english).sort();

    for (const [locale, translations] of Object.entries(locales)) {
      const localeKeys = Object.keys(flattenTranslations(translations as unknown as TranslationTree)).sort();
      expect(localeKeys).toEqual(englishKeys);
      expect(locale).toBeTruthy();
    }
  });

  it('preserves interpolation parameters in every translation', () => {
    const parameters = (text: string) => [...text.matchAll(/\{(\w+)\}/g)]
      .map(match => match[1]).sort();
    for (const [name, translations] of Object.entries(locales)) {
      for (const [key, value] of Object.entries(flattenTranslations(translations as unknown as TranslationTree))) {
        expect({ locale: name, key, parameters: parameters(value) })
          .toEqual({ locale: name, key, parameters: parameters(english[key]) });
      }
    }
  });

  it('localizes the recent bang bash and subagent additions', () => {
    for (const translations of Object.values(locales)) {
      const locale = flattenTranslations(translations as unknown as TranslationTree);

      for (const key of localizedKeys) {
        expect(locale[key]).toBeDefined();
        expect(locale[key]).not.toBe(english[key]);
      }

      expect(locale['settings.enableBangBash.desc']).not.toBe(staleBangBashDesc);
    }
  });

  it('uses commands-and-skills copy for hidden Claude entries', () => {
    expect(english['settings.hiddenSlashCommands.name']).toBe('Hidden Commands and Skills');
    expect(english['settings.hiddenSlashCommands.desc']).toBe(
      'Hide specific commands and skills from the dropdown. Useful for hiding Claude Code entries that are not relevant to Oh My Claudian. Enter names without the leading slash, one per line.',
    );
  });

  it('states that Claude safety controls do not provide filesystem isolation', () => {
    const simplifiedChinese = flattenTranslations(zhCN as unknown as TranslationTree);

    expect(english['settings.claudeSafeMode.desc']).toContain('not a filesystem sandbox');
    expect(english['settings.enableBangBash.desc']).toContain('current OS user');
    expect(simplifiedChinese['settings.claudeSafeMode.desc']).toContain('不是文件系统沙箱');
    expect(simplifiedChinese['settings.enableBangBash.desc']).toContain('当前系统用户');
  });
});
