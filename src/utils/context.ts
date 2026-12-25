/**
 * Oh My Claudian - Context Utilities
 *
 * Note and context file formatting for prompts.
 */

import type * as Markdown from '@lezer/markdown';

import type { ExecutionInputContextSnapshot } from '@/core/types';

import {
  decodePromptXmlAttribute,
  decodePromptXmlCdata,
  escapePromptXmlAttribute,
  formatPromptXmlCdata,
} from './promptXml';

const LINKED_NOTE_TAG = 'linked_note';
const NOTE_CONTEXT_TAG_PATTERN = '(linked_note|current_note)';
const SELF_CLOSING_NOTE_CONTEXT_PATTERN = '<(?:linked_note|current_note)(?:\\s[^>]*)?\\s*/>';
const PAIRED_NOTE_CONTEXT_PATTERN = `<${NOTE_CONTEXT_TAG_PATTERN}(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`;
const NOTE_CONTEXT_BLOCK_PATTERN = `(?:${SELF_CLOSING_NOTE_CONTEXT_PATTERN}|${PAIRED_NOTE_CONTEXT_PATTERN})`;

// Matches note context at the START of prompt (legacy placement)
const NOTE_CONTEXT_PREFIX_REGEX = new RegExp(`^${NOTE_CONTEXT_BLOCK_PATTERN}\\n\\n`);
// Matches note context at the END of prompt (current placement)
const NOTE_CONTEXT_SUFFIX_REGEX = new RegExp(`\\n\\n${NOTE_CONTEXT_BLOCK_PATTERN}$`);

/**
 * Pattern to match XML context tags appended to prompts.
 * These tags are always preceded by \n\n separator.
 * Matches: linked_note/current_note, editor_selection (with attributes), editor_cursor (with attributes),
 * context_files, canvas_selection, browser_selection
 */
export const XML_CONTEXT_PATTERN = /\n\n<(?:linked_note|current_note|editor_selection|editor_cursor|context_files|canvas_selection|browser_selection)[\s>]/;
const BRACKET_CONTEXT_PATTERN = /\n\[(?:Current note|Editor selection from|Browser selection from|Canvas selection from)\b/;

/** Indented code and closed Markdown literals protect examples; unclosed fences stay unchanged. */
function getCodeLiteralRanges(text: string): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  // Most prompts have no XML boundaries. Only load the parser for a candidate match.
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- Lazily load the parser only when an XML boundary candidate exists.
  const { parser } = require('@lezer/markdown') as typeof Markdown;
  parser.parse(text).iterate({
    enter(node) {
      if (node.name !== 'InlineCode' && node.name !== 'FencedCode' && node.name !== 'CodeBlock') return;
      if (node.name === 'CodeBlock' || node.node.getChildren('CodeMark').length === 2) {
        ranges.push({ from: node.from, to: node.to });
      }
      return false;
    },
  });
  return ranges;
}

function findContextBoundary(text: string, pattern: RegExp): number {
  let ranges: ReturnType<typeof getCodeLiteralRanges> | undefined;
  for (const match of text.matchAll(new RegExp(pattern.source, 'g'))) {
    ranges ??= getCodeLiteralRanges(text);
    if (!ranges.some(range => match.index < range.to && match.index + match[0].length > range.from)) {
      return match.index;
    }
  }
  return -1;
}

/** Keep literal openers searchable without hiding a later real context match. */
function stripContextOutsideCode(text: string, pattern: RegExp): string {
  let match = pattern.exec(text);
  if (!match) return text;
  const ranges = getCodeLiteralRanges(text);
  let result = '';
  let cursor = 0;
  while (match) {
    const index = match.index;
    if (ranges.some(range => index >= range.from && index < range.to)) {
      // A literal opener's match may include a real outside closer; retry from the next character.
      pattern.lastIndex = match.index + 1;
    } else {
      result += text.slice(cursor, match.index);
      cursor = pattern.lastIndex;
    }
    match = pattern.exec(text);
  }
  return result + text.slice(cursor);
}

export function formatCurrentNote(notePath: string): string {
  return `<${LINKED_NOTE_TAG} path="${escapePromptXmlAttribute(notePath)}" />`;
}

export function appendCurrentNote(prompt: string, notePath: string): string {
  return `${prompt}\n\n${formatCurrentNote(notePath)}`;
}

export function formatCurrentNoteContent(notePath: string, content: string): string {
  return `<current_note path="${escapePromptXmlAttribute(notePath)}">\n${formatPromptXmlCdata(
    content,
  )}\n</current_note>`;
}

export function appendCurrentNoteContent(
  prompt: string,
  notePath: string,
  content: string,
): string {
  return `${prompt}\n\n${formatCurrentNoteContent(notePath, content)}`;
}

/**
 * Strips note context from a prompt.
 * Handles legacy <current_note> tags and canonical <linked_note> tags.
 */
export function stripCurrentNoteContext(prompt: string): string {
  const strippedPrefix = prompt.replace(NOTE_CONTEXT_PREFIX_REGEX, '');
  if (strippedPrefix !== prompt) {
    return strippedPrefix;
  }
  return prompt.replace(NOTE_CONTEXT_SUFFIX_REGEX, '');
}

/**
 * Extracts user content that appears before XML context tags.
 * Handles two formats:
 * 1. Legacy: content inside <query> tags
 * 2. Current: user content first, context XML appended after
 */
export function extractContentBeforeXmlContext(text: string): string | undefined {
  if (!text) return undefined;

  // Legacy format: content inside <query> tags
  const queryMatch = text.match(/<query>\n?([\s\S]*?)\n?<\/query>/);
  if (queryMatch) {
    return queryMatch[1].trim();
  }

  // Current format: user content before any XML context tags
  // Context tags are always appended with \n\n separator
  const boundary = findContextBoundary(text, XML_CONTEXT_PATTERN);
  if (boundary >= 0) return text.substring(0, boundary).trim();

  return undefined;
}

export function extractUserDisplayContent(text: string): string | undefined {
  if (!text) return undefined;

  const xmlDisplayContent = extractContentBeforeXmlContext(text);
  if (xmlDisplayContent !== undefined) {
    return xmlDisplayContent;
  }

  const boundary = findContextBoundary(text, BRACKET_CONTEXT_PATTERN);
  if (boundary >= 0) return text.substring(0, boundary).trim();

  return undefined;
}

/**
 * Extracts the actual user query from an XML-wrapped prompt.
 * Used for comparing prompts during history deduplication.
 *
 * Always returns a string - falls back to stripping all XML tags if no
 * structured context is found.
 */
export function extractUserQuery(prompt: string): string {
  if (!prompt) return '';

  // Try to extract content before XML context
  const extracted = extractContentBeforeXmlContext(prompt);
  if (extracted !== undefined) {
    return extracted;
  }

  // No XML context - return the whole prompt stripped of any remaining tags
  let query = prompt;
  for (const pattern of [
    /<(?:linked_note|current_note)(?:\s[^>]*)?\s*\/>\s*/g,
    /<(linked_note|current_note)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/g,
    /<editor_selection[\s\S]*?<\/editor_selection>\s*/g,
    /<editor_cursor[\s\S]*?<\/editor_cursor>\s*/g,
    /<context_files>[\s\S]*?<\/context_files>\s*/g,
    /<canvas_selection[\s\S]*?<\/canvas_selection>\s*/g,
    /<browser_selection[\s\S]*?<\/browser_selection>\s*/g,
  ]) query = stripContextOutsideCode(query, pattern);
  return query.trim();
}

function formatContextFilesLine(files: string[]): string {
  const entries = files
    .map(file => `<context_file path="${escapePromptXmlAttribute(file)}" />`)
    .join('\n');
  return `<context_files>\n${entries}\n</context_files>`;
}

export function appendContextFiles(prompt: string, files: string[]): string {
  return `${prompt}\n\n${formatContextFilesLine([...new Set(files)])}`;
}

const ABSOLUTE_EXTERNAL_PATH_PATTERN = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/;

function parseXmlAttributes(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const match of rawAttrs.matchAll(/(\w+)="([^"]*)"/g)) {
    attrs[match[1]] = decodePromptXmlAttribute(match[2]);
  }
  return attrs;
}

/**
 * Reconstructs structured input context chips/quotes from trailing prompt XML
 * when a reloaded native transcript has no correlated input-ledger record.
 */
export function parseExecutionInputContextFromPrompt(
  prompt: string,
): ExecutionInputContextSnapshot | undefined {
  if (!prompt) return undefined;
  const boundary = findContextBoundary(prompt, XML_CONTEXT_PATTERN);
  if (boundary < 0) return undefined;
  const suffix = prompt.slice(boundary);

  let currentNote: { path: string } | undefined;
  let editorSelection: ExecutionInputContextSnapshot['editorSelection'];
  let browserSelection: ExecutionInputContextSnapshot['browserSelection'];
  const contextFiles: string[] = [];
  const externalContextPaths: string[] = [];

  const noteMatch = /<(?:linked_note|current_note)\s+([^>]*?)\/?>/.exec(suffix);
  if (noteMatch) {
    const attrs = parseXmlAttributes(noteMatch[1]);
    if (attrs.path) currentNote = { path: attrs.path };
  }

  const editorMatch = /<editor_selection\s+([^>]*)>([\s\S]*?)<\/editor_selection>/.exec(suffix);
  if (editorMatch) {
    const attrs = parseXmlAttributes(editorMatch[1]);
    const selectedText = decodePromptXmlCdata(editorMatch[2]);
    if (attrs.path && selectedText) {
      let startLine: number | undefined;
      let lineCount = selectedText.split('\n').length;
      if (attrs.lines) {
        const rangeMatch = /^(\d+)(?:-(\d+))?$/.exec(attrs.lines.trim());
        if (rangeMatch) {
          startLine = Number(rangeMatch[1]);
          if (rangeMatch[2]) {
            lineCount = Math.max(1, Number(rangeMatch[2]) - startLine + 1);
          }
        }
      }
      editorSelection = {
        mode: 'selection',
        notePath: attrs.path,
        selectedText,
        startLine,
        lineCount,
      };
    }
  }

  const browserMatch = /<browser_selection\s+([^>]*)>([\s\S]*?)<\/browser_selection>/.exec(suffix);
  if (browserMatch) {
    const attrs = parseXmlAttributes(browserMatch[1]);
    const selectedText = decodePromptXmlCdata(browserMatch[2]);
    if (selectedText && (attrs.source || attrs.url || attrs.title)) {
      browserSelection = {
        source: attrs.source || attrs.url || attrs.title,
        selectedText,
        ...(attrs.title ? { title: attrs.title } : {}),
        ...(attrs.url ? { url: attrs.url } : {}),
      };
    }
  }

  for (const filesBlock of suffix.matchAll(/<context_files>([\s\S]*?)<\/context_files>/g)) {
    for (const fileTag of filesBlock[1].matchAll(/<context_file\s+([^>]*?)\/?>/g)) {
      const attrs = parseXmlAttributes(fileTag[1]);
      if (!attrs.path) continue;
      if (ABSOLUTE_EXTERNAL_PATH_PATTERN.test(attrs.path)) {
        externalContextPaths.push(attrs.path);
      } else {
        contextFiles.push(attrs.path);
      }
    }
  }

  if (
    !currentNote
    && !editorSelection
    && !browserSelection
    && contextFiles.length === 0
    && externalContextPaths.length === 0
  ) {
    return undefined;
  }

  return {
    ...(currentNote ? { currentNote } : {}),
    ...(editorSelection ? { editorSelection } : {}),
    ...(browserSelection ? { browserSelection } : {}),
    ...(contextFiles.length > 0 ? { contextFiles } : {}),
    ...(externalContextPaths.length > 0 ? { externalContextPaths } : {}),
  };
}
