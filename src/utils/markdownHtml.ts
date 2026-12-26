import { escapeHtml } from './html';
import { findTableLineBreaks, transformMarkdownSegments } from './markdownSegments';

/**
 * Escapes message-authored raw HTML before Obsidian's MarkdownRenderer sees it.
 *
 * This runs *before* trusted HTML injection points such as image embeds, so
 * user text like `<meta-name>` renders as plain text while intentional plugin
 * markup can still be inserted afterward.
 */
export function escapeRawHtmlTags(markdown: string): string {
  if (!markdown.includes('<')) {
    return markdown;
  }

  const breaks = findTableLineBreaks(markdown);
  if (!breaks.size) return transformMarkdownSegments(markdown, { rawHtml: escapeHtml });

  return transformMarkdownSegments(markdown, {
    rawHtml: (text, start) => {
      // Adjacent tags can share a segment. Only preserve parser-confirmed breaks.
      let cursor = 0;
      let result = '';
      for (const match of text.matchAll(/<br[ \t]*\/?>/gi)) {
        if (!breaks.has(start + match.index)) continue;
        result += escapeHtml(text.slice(cursor, match.index)) + match[0];
        cursor = match.index + match[0].length;
      }
      return result + escapeHtml(text.slice(cursor));
    },
  });
}
