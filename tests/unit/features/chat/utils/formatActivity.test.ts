import { formatActivity } from '@/features/chat/utils/formatActivity';
import { getLocale, setLocale } from '@/i18n/i18n';

describe('formatActivity', () => {
  const now = Date.UTC(2026, 8, 20, 12, 0, 0);

  afterEach(() => {
    setLocale('en');
  });

  it.each([
    [2, '2 分'],
    [20, '20 分'],
    [60, '1 小时'],
    [4 * 60, '4 小时'],
    [2 * 24 * 60, '2 天'],
  ])('formats %s minutes as a compact Chinese label', (minutes, expected) => {
    expect(formatActivity(now - minutes * 60_000, now, 'zh-CN')).toBe(expected);
  });

  it('does not turn a recent message into zero days', () => {
    expect(formatActivity(now - 20_000, now, 'zh-CN')).toBe('刚刚');
  });

  it('follows the active plugin locale when no explicit locale is passed', () => {
    const previousLocale = getLocale();
    try {
      setLocale('zh-CN');
      expect(formatActivity(now - 2 * 60 * 60_000, now)).toBe('2 小时');

      setLocale('en');
      expect(formatActivity(now - 2 * 60 * 60_000, now)).toBe('2h');
    } finally {
      setLocale(previousLocale);
    }
  });
});
