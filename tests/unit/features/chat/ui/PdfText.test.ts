import { extractPdfText, isPdfFile, parsePdfPages } from '@/features/chat/ui/PdfText';

describe('PDF excerpts', () => {
  it('accepts PDF files independently of image capabilities', () => {
    expect(isPdfFile({ name: 'Project.PDF', type: '' })).toBe(true);
    expect(isPdfFile({ name: 'Document', type: 'application/pdf' })).toBe(true);
    expect(isPdfFile({ name: 'Image.png', type: 'image/png' })).toBe(false);
  });

  it('validates the whole range instead of silently truncating input', () => {
    expect(parsePdfPages('2-4', 4)).toEqual([2, 3, 4]);
    expect(parsePdfPages('3', 3)).toEqual([3]);
    for (const value of ['0', '4', '1-4', '3-2', '1.5', 'all', '']) expect(parsePdfPages(value, 3)).toBeNull();
    expect(parsePdfPages('1-11', 11)).toBeNull();
  });

  it('reads only requested pages, preserves lines and releases page resources', async () => {
    const cleanup = jest.fn();
    const getPage = jest.fn(async (page: number) => ({
      getTextContent: async () => ({ items: [
        { str: '标题', hasEOL: true }, { str: 'Page ' }, { str: String(page) },
      ] }),
      cleanup,
    }));
    const result = await extractPdfText({ getPage }, [2, 3], () => true);
    expect(result).toEqual('标题\nPage 2\n\n标题\nPage 3');
    expect(getPage.mock.calls).toEqual([[2], [3]]);
    expect(cleanup).toHaveBeenCalledTimes(2);
  });

  it('stops stale page work and rejects oversize excerpts', async () => {
    const cleanup = jest.fn();
    const getPage = jest.fn(async () => ({
      getTextContent: async () => ({ items: [{ str: 'x'.repeat(25000) }] }), cleanup,
    }));
    expect(await extractPdfText({ getPage }, [1], () => false)).toBeNull();
    expect(getPage).not.toHaveBeenCalled();
    await expect(extractPdfText({ getPage }, [1], () => true)).rejects.toThrow();
    expect(cleanup).toHaveBeenCalled();
  });
});
