import {
  getAvailableLocales,
  getLocale,
  getLocaleDisplayName,
  resolveLocale,
  setLocale,
  t,
} from '@/i18n/i18n';
import type { Locale, TranslationKey } from '@/i18n/types';

describe('i18n', () => {
  // Reset locale to default before each test
  beforeEach(() => {
    setLocale('en');
  });

  describe('t (translate)', () => {
    it('returns translated string for valid key', () => {
      const result = t('common.save' as TranslationKey);
      expect(result).toBe('Save');
    });

    it('returns string with parameter interpolation', () => {
      // Use a key that has placeholders
      const result = t('chat.rewind.notice' as TranslationKey, { count: 2 });
      expect(result).toBe('Rewound: 2 file(s) reverted');
    });

    it('returns key for missing translation in English', () => {
      const result = t('nonexistent.key.here' as TranslationKey);

      expect(result).toBe('nonexistent.key.here');
    });

    it('loads and interpolates the English fallback for a missing key in another locale', () => {
      jest.isolateModules(() => {
        jest.doMock('@/i18n/locales/de.json', () => ({ common: { save: 'Speichern' } }));
        try {
          const i18n = jest.requireActual<{ setLocale: typeof setLocale; t: typeof t }>('@/i18n/i18n');
          expect(i18n.setLocale('de')).toBe(true);
          expect(i18n.t('common.save')).toBe('Speichern');
          expect(i18n.t('chat.rewind.notice', { count: 2 })).toBe('Rewound: 2 file(s) reverted');
        } finally {
          jest.dontMock('@/i18n/locales/de.json');
        }
      });
    });

    it('handles nested keys correctly', () => {
      const result = t('settings.userName.name' as TranslationKey);
      expect(result).toBe('What should Oh My Claudian call you?');
    });

    it('handles deeply nested keys', () => {
      const result = t('settings.userName.desc' as TranslationKey);
      expect(result).toBe('Your name for personalized greetings (leave empty for generic greetings)');
    });

    it('keeps shared skill management help concise', () => {
      expect(t('settings.agentSkills.sharedExpectation' as TranslationKey))
        .toBe(
          'Manage shared skills in .agents/skills/ for compatible providers.',
        );
    });

    it('returns key when value is not a string', () => {
      // Try to access a non-leaf key (object instead of string)
      const result = t('settings' as TranslationKey);

      expect(result).toBe('settings');
    });

    it('replaces placeholders with params', () => {
      // Use a key with {param} placeholders
      const result = t('chat.fork.failed' as TranslationKey, { error: 'Network timeout' });
      expect(result).toBe('Fork failed: Network timeout');
    });

    it('keeps placeholder if param not provided', () => {
      // Use a key with placeholders but don't provide the param
      const result = t('chat.rewind.notice' as TranslationKey, {});
      expect(result).toBe('Rewound: {count} file(s) reverted');
    });
  });

  describe('setLocale', () => {
    it('sets valid locale and returns true', () => {
      const result = setLocale('ja');

      expect(result).toBe(true);
      expect(getLocale()).toBe('ja');
    });

    it('sets Chinese Simplified locale', () => {
      const result = setLocale('zh-CN');

      expect(result).toBe(true);
      expect(getLocale()).toBe('zh-CN');
    });

    it('sets Chinese Traditional locale', () => {
      const result = setLocale('zh-TW');

      expect(result).toBe(true);
      expect(getLocale()).toBe('zh-TW');
    });

    it('returns false for invalid locale and keeps current', () => {
      setLocale('de');

      const result = setLocale('invalid' as Locale);

      expect(result).toBe(false);
      expect(getLocale()).toBe('de'); // Should remain unchanged
    });
  });

  describe('resolveLocale', () => {
    it('follows Obsidian when no plugin override is stored', () => {
      expect(resolveLocale('', 'zh-CN')).toBe('zh-CN');
    });

    it('normalizes a supported Obsidian language variant', () => {
      expect(resolveLocale('', 'pt-BR')).toBe('pt');
    });

    it('falls back to English for an unsupported Obsidian language', () => {
      expect(resolveLocale('', 'it')).toBe('en');
    });

    it('uses the plugin language override instead of Obsidian', () => {
      expect(resolveLocale('ja', 'zh-CN')).toBe('ja');
    });
  });

  describe('getLocale', () => {
    it('returns default locale initially', () => {
      expect(getLocale()).toBe('en');
    });

    it('returns current locale after change', () => {
      setLocale('fr');
      expect(getLocale()).toBe('fr');
    });
  });

  describe('getAvailableLocales', () => {
    it('returns all supported locales', () => {
      const locales = getAvailableLocales();

      expect(locales).toContain('en');
      expect(locales).toContain('zh-CN');
      expect(locales).toContain('zh-TW');
      expect(locales).toContain('ja');
      expect(locales).toContain('ko');
      expect(locales).toContain('de');
      expect(locales).toContain('fr');
      expect(locales).toContain('es');
      expect(locales).toContain('ru');
      expect(locales).toContain('pt');
    });

    it('returns exactly 10 locales', () => {
      const locales = getAvailableLocales();
      expect(locales).toHaveLength(10);
    });
  });

  describe('getLocaleDisplayName', () => {
    it('returns English for en', () => {
      expect(getLocaleDisplayName('en')).toBe('English');
    });

    it('returns Simplified Chinese name for zh-CN', () => {
      expect(getLocaleDisplayName('zh-CN')).toBe('简体中文');
    });

    it('returns Traditional Chinese name for zh-TW', () => {
      expect(getLocaleDisplayName('zh-TW')).toBe('繁體中文');
    });

    it('returns Japanese name for ja', () => {
      expect(getLocaleDisplayName('ja')).toBe('日本語');
    });

    it('returns Korean name for ko', () => {
      expect(getLocaleDisplayName('ko')).toBe('한국어');
    });

    it('returns German name for de', () => {
      expect(getLocaleDisplayName('de')).toBe('Deutsch');
    });

    it('returns French name for fr', () => {
      expect(getLocaleDisplayName('fr')).toBe('Français');
    });

    it('returns Spanish name for es', () => {
      expect(getLocaleDisplayName('es')).toBe('Español');
    });

    it('returns Russian name for ru', () => {
      expect(getLocaleDisplayName('ru')).toBe('Русский');
    });

    it('returns Portuguese name for pt', () => {
      expect(getLocaleDisplayName('pt')).toBe('Português');
    });

    it('returns locale code for unknown locale', () => {
      expect(getLocaleDisplayName('xx' as Locale)).toBe('xx');
    });
  });

  describe('translation in different locales', () => {
    it('translates correctly in German', () => {
      setLocale('de');
      const result = t('common.save' as TranslationKey);
      // German should have a translation or fall back to English
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in Japanese', () => {
      setLocale('ja');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in Korean', () => {
      setLocale('ko');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in Simplified Chinese', () => {
      setLocale('zh-CN');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in French', () => {
      setLocale('fr');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in Spanish', () => {
      setLocale('es');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in Russian', () => {
      setLocale('ru');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });

    it('translates correctly in Portuguese', () => {
      setLocale('pt');
      const result = t('common.save' as TranslationKey);
      expect(typeof result).toBe('string');
      expect(result.length).toBeGreaterThan(0);
    });
  });
});

describe('untrusted locale values', () => {
  afterEach(() => { setLocale('en'); });

  it.each(['constructor', '__proto__', 'toString', 'valueOf', 'invalid'])(
    'rejects %s without changing the current locale', (value) => {
      setLocale('de');
      expect(setLocale(value as Locale)).toBe(false);
      expect(getLocale()).toBe('de');
      expect(getLocaleDisplayName(value as Locale)).toBe(value);
      expect(typeof t('common.save')).toBe('string');
    },
  );

  it('falls back past inherited Obsidian language aliases', () => {
    expect(resolveLocale('constructor', 'zh-Hant')).toBe('zh-TW');
    expect(resolveLocale('', 'constructor')).toBe('en');
    expect(resolveLocale('constructor', 'constructor')).toBe('en');
  });

  it.each([
    ['zh', 'zh-CN'], ['ZH_hans', 'zh-CN'], ['zh-Hant', 'zh-TW'], ['pt-BR', 'pt'],
  ])('preserves supported Obsidian aliases and variants (%s)', (input, expected) => {
    expect(resolveLocale('', input)).toBe(expected);
  });

  it.each(getAvailableLocales())('still loads every supported locale (%s)', (locale) => {
    expect(setLocale(locale)).toBe(true);
    expect(getLocale()).toBe(locale);
    expect(typeof getLocaleDisplayName(locale)).toBe('string');
    expect(typeof t('common.save')).toBe('string');
  });
});
