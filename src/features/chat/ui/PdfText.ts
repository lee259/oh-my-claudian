export const PDF_TEXT_LIMIT = 24_000;

export interface PdfTextSource {
  getPage(number: number): Promise<{
    getTextContent(): Promise<{ items: Array<{ str?: string; hasEOL?: boolean }> }>;
    cleanup(): void;
  }>;
}

export function isPdfFile(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
}

export function parsePdfPages(input: string, total: number): number[] | null {
  const match = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(input.trim());
  if (!match) return null;
  const first = Number(match[1]);
  const last = Number(match[2] ?? first);
  if (first < 1 || last < first || last > total || last - first >= 10) return null;
  return Array.from({ length: last - first + 1 }, (_, index) => first + index);
}

export class PdfExcerptTooLong extends Error {}

export async function extractPdfText(
  pdf: PdfTextSource,
  pages: readonly number[],
  current: () => boolean,
): Promise<string | null> {
  const excerpts: string[] = [];
  let length = 0;
  for (const number of pages) {
    if (!current()) return null;
    const page = await pdf.getPage(number);
    try {
      if (!current()) return null;
      const { items } = await page.getTextContent();
      const lines: string[] = [];
      for (const item of items) {
        if (typeof item.str !== 'string') continue;
        const part = item.str + (item.hasEOL ? '\n' : '');
        length += part.length;
        if (length > PDF_TEXT_LIMIT) throw new PdfExcerptTooLong();
        lines.push(part);
      }
      const text = lines.join('').trim();
      if (text) excerpts.push(text);
    } finally {
      page.cleanup();
    }
  }
  const text = excerpts.join('\n\n');
  if (text.length > PDF_TEXT_LIMIT) throw new PdfExcerptTooLong();
  return current() ? text : null;
}
