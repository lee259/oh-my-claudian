/**
 * Oh My Claudian - File Link Utilities
 *
 * Detects Obsidian wikilinks [[path/to/file]] in rendered content and makes
 * them clickable to open the file in Obsidian.
 */

import { realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import type { App, Component, PaneType, TFile } from 'obsidian';
import { Keymap } from 'obsidian';

import { parseFileReference } from './FileReference';
import { getVaultFileByPath, isExternalTextFilePath, openVaultFile } from './obsidianCompat';
import { getVaultPath, normalizePathForVault } from './path';
import { openIndexedVaultFile, openVaultLink, revealVaultItem } from './vaultNavigation';
export { stripFileLineRange } from './FileReference';

/**
 * Regex pattern to match Obsidian wikilinks in text content.
 *
 * Matches:
 * - Standard wikilinks: [[note]] or [[folder/note]]
 * - Wikilinks with display text: [[note|display text]]
 * - Wikilinks with headings: [[note#heading]]
 * - Wikilinks with block references: [[note^block]]
 *
 * Does NOT match image embeds ![[image.png]] (those are handled separately).
 */
const WIKILINK_PATTERN_SOURCE = '(?<!!)\\[\\[([^\\]|#^]*)(?:#[^\\]|]+)?(?:\\^[^\\]|]+)?(?:\\|[^\\]]+)?\\]\\]';
const AT_MENTION_PATTERN_SOURCE = '@([^\\s@]+(?:\\.[^\\s@]+|/))';

/** Creates a fresh regex instance to avoid global state issues */
function createWikilinkPattern(): RegExp {
  return new RegExp(WIKILINK_PATTERN_SOURCE, 'g');
}

function createAtMentionPattern(): RegExp {
  return new RegExp(AT_MENTION_PATTERN_SOURCE, 'g');
}

const CODEX_FILE_CITATION_PATTERN = /:codex-file-citation(?:\[[^\]]*\])?\{((?:[^{}"']|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*)\}/gu;
const CODEX_FILE_CITATION_ATTRIBUTE_PATTERN = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^\s]+))/gu;

interface CodexFileCitation {
  fullMatch: string;
  index: number;
  path: string;
  pageNumber?: number;
}

function decodeCitationAttribute(value: string): string {
  return value.replace(/\\([\\"'])/g, '$1');
}

function parseCodexFileCitation(
  fullMatch: string,
  attributesText: string,
  index: number,
): CodexFileCitation | null {
  const attributes = new Map<string, string>();
  CODEX_FILE_CITATION_ATTRIBUTE_PATTERN.lastIndex = 0;
  let attributeMatch: RegExpExecArray | null;
  while ((attributeMatch = CODEX_FILE_CITATION_ATTRIBUTE_PATTERN.exec(attributesText)) !== null) {
    const key = attributeMatch[1];
    const rawValue = attributeMatch[2] ?? attributeMatch[3] ?? attributeMatch[4];
    if (key && rawValue !== undefined) {
      attributes.set(key, decodeCitationAttribute(rawValue));
    }
  }

  const path = attributes.get('path')?.trim();
  if (!path) return null;

  const rawPageNumber = attributes.get('page_number');
  const pageNumber = rawPageNumber && /^[1-9][0-9]*$/u.test(rawPageNumber)
    ? Number(rawPageNumber)
    : undefined;

  return {
    fullMatch,
    index,
    path,
    ...(pageNumber !== undefined && Number.isSafeInteger(pageNumber) ? { pageNumber } : {}),
  };
}

function findCodexFileCitations(text: string): CodexFileCitation[] {
  const matches: CodexFileCitation[] = [];
  CODEX_FILE_CITATION_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODEX_FILE_CITATION_PATTERN.exec(text)) !== null) {
    const citation = parseCodexFileCitation(match[0], match[1] ?? '', match.index);
    matches.push(citation ?? {
      fullMatch: match[0],
      index: match.index,
      path: '',
    });
  }
  return matches;
}

function isVaultRelativePath(value: string): boolean {
  return value !== '..'
    && !value.startsWith('../')
    && !value.startsWith('/')
    && !/^[A-Za-z]:\//u.test(value);
}

function resolveCodexFileCitation(app: App, citation: CodexFileCitation): {
  linkTarget: string;
  displayText: string;
} | null {
  if (!citation.path) return null;

  const normalizedPath = normalizePathForVault(citation.path, getVaultPath(app));
  if (!normalizedPath || !isVaultRelativePath(normalizedPath)) return null;
  if (!fileExistsInVault(app, normalizedPath)) return null;

  const linkTarget = normalizedPath.toLowerCase().endsWith('.pdf') && citation.pageNumber !== undefined
    ? `${normalizedPath}#page=${citation.pageNumber}`
    : normalizedPath;
  return { linkTarget, displayText: normalizedPath };
}

function processCodexCitationTextNode(app: App, node: Text): boolean {
  const text = node.textContent;
  if (!text || !text.includes(':codex-file-citation')) return false;

  const matches = findCodexFileCitations(text);
  if (matches.length === 0) return false;

  const parent = node.parentElement;
  if (!parent) return false;

  const fragment = parent.ownerDocument.defaultView?.createFragment() ?? createFragment();
  let currentIndex = 0;
  for (const citation of matches) {
    if (citation.index > currentIndex) {
      fragment.appendChild(parent.ownerDocument.createTextNode(text.slice(currentIndex, citation.index)));
    }

    const resolved = resolveCodexFileCitation(app, citation);
    if (resolved) {
      fragment.appendChild(createWikilink(parent, resolved.linkTarget, resolved.displayText));
    }
    currentIndex = citation.index + citation.fullMatch.length;
  }

  if (currentIndex < text.length) {
    fragment.appendChild(parent.ownerDocument.createTextNode(text.slice(currentIndex)));
  }
  node.parentNode?.replaceChild(fragment, node);
  return true;
}

interface WikilinkMatch {
  index: number;
  fullMatch: string;
  linkPath: string;
  linkTarget: string;
  displayText: string;
}

function buildWikilinkMatch(
  fullMatch: string,
  linkPath: string,
  index: number
): WikilinkMatch {
  const pipeIndex = fullMatch.indexOf('|');
  const displayText = pipeIndex > 0 ? fullMatch.slice(pipeIndex + 1, -2) : linkPath || extractLinkTarget(fullMatch);

  return {
    index,
    fullMatch,
    linkPath,
    linkTarget: extractLinkTarget(fullMatch),
    displayText,
  };
}

export function extractLinkTarget(fullMatch: string): string {
  const inner = fullMatch.slice(2, -2);
  const pipeIndex = inner.indexOf('|');
  return pipeIndex >= 0 ? inner.slice(0, pipeIndex) : inner;
}

/**
 * Finds all wikilinks in text that exist in the vault.
 * Sorted by index descending for end-to-start processing.
 */
function findWikilinks(app: App, text: string, sourcePath = ''): WikilinkMatch[] {
  const pattern = createWikilinkPattern();
  const matches: WikilinkMatch[] = [];

  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const fullMatch = match[0];
    const linkPath = match[1];

    // A same-note target is meaningful only for a consumer with an explicit source.
    if (!linkPath && (!sourcePath || !extractLinkTarget(fullMatch).startsWith('#'))) continue;
    if (!fileExistsInVault(app, linkPath, sourcePath)) continue;

    matches.push(buildWikilinkMatch(fullMatch, linkPath, match.index));
  }

  return matches.sort((a, b) => b.index - a.index);
}

function fileExistsInVault(app: App, linkPath: string, sourcePath = ''): boolean {
  if (!linkPath) return !!sourcePath && !!getVaultFileByPath(app, sourcePath);
  const file = app.metadataCache.getFirstLinkpathDest(linkPath, sourcePath);
  if (file) {
    return true;
  }

  const directFile = app.vault.getAbstractFileByPath(linkPath.replace(/\/$/, ''));
  if (directFile) {
    return true;
  }

  if (!linkPath.endsWith('.md')) {
    const withExt = getVaultFileByPath(app, linkPath + '.md');
    if (withExt) {
      return true;
    }
  }

  return false;
}

function extractLinkPathFromTarget(linkTarget: string): string {
  const subpathIndex = linkTarget.search(/[#^]/);
  return subpathIndex >= 0 ? linkTarget.slice(0, subpathIndex) : linkTarget;
}

/**
 * Creates a link element for a wikilink.
 * Click handling is done via event delegation in registerFileLinkHandler.
 */
function createWikilink(
  parent: HTMLElement,
  linkTarget: string,
  displayText: string,
  isFolder = false,
): HTMLElement {
  return parent.createEl('a', {
    cls: 'claudian-file-link internal-link',
    text: displayText,
    attr: {
      'data-href': linkTarget,
      href: linkTarget,
      ...(isFolder ? { 'data-claudian-folder-link': 'true' } : {}),
    },
  });
}

function repairEmptyInternalLink(app: App, link: HTMLAnchorElement, sourcePath = ''): void {
  if ((link.textContent || '').trim()) return;

  const linkTarget = link.dataset.href || link.getAttribute('data-href') || link.getAttribute('href');
  if (!linkTarget) return;

  const linkPath = extractLinkPathFromTarget(linkTarget);
  if (!linkPath || !fileExistsInVault(app, linkPath, sourcePath)) return;

  link.classList.add('claudian-file-link');
  if (!link.dataset.href) {
    link.setAttribute('data-href', linkTarget);
  }
  link.textContent = linkTarget;
}

function linkPaneIntent(event: MouseEvent): PaneType | boolean {
  return Keymap.isModEvent(event) || (event.button === 1 ? 'tab' : false);
}

/**
 * Registers a delegated click handler for file links on a container.
 * Should be called once on the messages container.
 * Handles both our custom .claudian-file-link and Obsidian's .internal-link.
 */
export function registerFileLinkHandler(
  app: App,
  container: HTMLElement,
  component: Component,
  sourcePath = ''
): void {
  if (container.dataset?.claudianFileLinksBound === 'true') return;
  if (container.dataset) container.dataset.claudianFileLinksBound = 'true';
  const handleClick = (event: MouseEvent): void => {
    if (event.type === 'auxclick' && event.button !== 1) return;
    const node = event.target as Element | null;
    const target = typeof node?.closest === 'function' ? node : node?.parentElement;
    const anchor = target?.closest('a[href]');
    const href = anchor?.getAttribute?.('href');
    if (href && /^file:/iu.test(href)) {
      const resolved = resolveVaultFileUrl(app, href);
      if (resolved) {
        event.preventDefault();
        void openIndexedVaultFile(app, resolved.file, linkPaneIntent(event), resolved.line);
      }
      return;
    }
    // Handle both our links and Obsidian's internal links
    const link = target?.closest<HTMLAnchorElement>('.claudian-file-link, .internal-link');

    if (link) {
      event.preventDefault();
      const linkTarget = link.dataset.href || link.getAttribute('href');
      if (linkTarget) {
        if (link.dataset.claudianFolderLink === 'true') void revealVaultItem(app, app.vault.getAbstractFileByPath(linkTarget));
        else if (shouldOpenThroughFileCompatibility(linkTarget)) void openVaultFile(app, linkTarget);
        else void openVaultLink(app, linkTarget, linkPaneIntent(event), sourcePath);
      }
    }
  };
  component.registerDomEvent(container, 'click', handleClick);
  component.registerDomEvent(container, 'auxclick', handleClick);
}

function resolveVaultFileUrl(app: App, href: string): { file: TFile; line?: number } | null {
  const vaultPath = getVaultPath(app);
  if (!vaultPath || !/^file:\/\//iu.test(href) || href.includes('\\')) return null;
  try {
    const url = new URL(href);
    if (url.hostname || url.search || url.pathname.endsWith('/')) return null;
    const filePath = fileURLToPath(url);
    if (filePath.startsWith('\\\\') || (sep === '/' && filePath.includes('\\'))) return null;
    const vaultRoot = realpathSync.native(vaultPath);
    const realPath = realpathSync.native(filePath);
    const canonicalRelative = relative(vaultRoot, realPath);
    if (!isNonRootRelativePath(canonicalRelative)) return null;

    // Prefer the indexed spelling of an in-vault link, including a symlink alias.
    const suppliedRelative = relative(vaultPath, filePath);
    const vaultRelative = isNonRootRelativePath(suppliedRelative) ? suppliedRelative : canonicalRelative;
    const indexedPath = vaultRelative.split(sep).join('/');
    const normalizedPath = indexedPath.normalize('NFC');
    const file = getVaultFileByPath(app, indexedPath)
      ?? (normalizedPath === indexedPath ? null : getVaultFileByPath(app, normalizedPath));
    if (!file) return null;
    if (file.path !== indexedPath && realpathSync.native(join(vaultRoot, file.path)) !== realPath) return null;

    const start = Number(url.hash.match(/^#L([1-9][0-9]*)(?:-L?[1-9][0-9]*)?$/iu)?.[1]);
    return { file, line: Number.isSafeInteger(start) ? start - 1 : undefined };
  } catch {
    return null;
  }
}

function isNonRootRelativePath(value: string): boolean {
  return !!value && value !== '..' && !value.startsWith(`..${sep}`) && !isAbsolute(value);
}

function shouldOpenThroughFileCompatibility(linkTarget: string): boolean {
  const pathWithoutHeading = linkTarget.split('#', 1)[0] ?? linkTarget;
  const filePath = parseFileReference(pathWithoutHeading).path;
  return isExternalTextFilePath(filePath)
    || /^\/?\.agents\/skills\/[a-z0-9]+(?:-[a-z0-9]+)*\/SKILL\.md$/iu.test(filePath);
}

function buildFragmentWithLinks(parent: HTMLElement, text: string, matches: WikilinkMatch[]): DocumentFragment {
  const ownerDocument = parent.ownerDocument;
  const fragment = ownerDocument.defaultView?.createFragment() ?? createFragment();
  let currentIndex = text.length;

  for (const { index, fullMatch, linkTarget, displayText } of matches) {
    const endIndex = index + fullMatch.length;

    if (endIndex < currentIndex) {
      fragment.insertBefore(
        ownerDocument.createTextNode(text.slice(endIndex, currentIndex)),
        fragment.firstChild
      );
    }

    fragment.insertBefore(
      createWikilink(parent, linkTarget, displayText, fullMatch.startsWith('@') && fullMatch.endsWith('/')),
      fragment.firstChild,
    );
    currentIndex = index;
  }

  if (currentIndex > 0) {
    fragment.insertBefore(
      ownerDocument.createTextNode(text.slice(0, currentIndex)),
      fragment.firstChild
    );
  }

  return fragment;
}

function processTextNode(app: App, node: Text, sourcePath = ''): boolean {
  const text = node.textContent;
  if (!text || (!text.includes('[[') && !text.includes('@'))) return false;

  const matches = findWikilinks(app, text, sourcePath);
  const atMentionPattern = createAtMentionPattern();
  let atMention: RegExpExecArray | null;
  while ((atMention = atMentionPattern.exec(text)) !== null) {
    const linkPath = atMention[1];
    if (!fileExistsInVault(app, linkPath, sourcePath)) continue;
    matches.push({
      index: atMention.index,
      fullMatch: atMention[0],
      linkPath,
      linkTarget: linkPath.replace(/\/$/, ''),
      displayText: atMention[0],
    });
  }
  if (matches.length === 0) return false;

  const parent = node.parentElement;
  if (!parent) return false;

  node.parentNode?.replaceChild(
    buildFragmentWithLinks(parent, text, matches.sort((a, b) => b.index - a.index)),
    node,
  );
  return true;
}

/**
 * Call after MarkdownRenderer.renderMarkdown().
 * Catches wikilinks that remain as raw text after rendering, especially inline code spans.
 */
export function processFileLinks(app: App, container: HTMLElement, sourcePath = ''): void {
  if (!app || !container) return;

  const citationWalker = container.ownerDocument.createTreeWalker(
    container,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tagName = parent.tagName.toUpperCase();
        if (tagName === 'PRE' || tagName === 'CODE' || tagName === 'A') {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('pre, code, a, .claudian-file-link, .internal-link')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );
  const citationTextNodes: Text[] = [];
  let citationNode: Node | null;
  while ((citationNode = citationWalker.nextNode())) {
    citationTextNodes.push(citationNode as Text);
  }
  for (const textNode of citationTextNodes) {
    processCodexCitationTextNode(app, textNode);
  }

  // Repair resolved internal links that rendered as empty anchors.
  container.querySelectorAll('a.internal-link').forEach((linkEl) => {
    repairEmptyInternalLink(app, linkEl as HTMLAnchorElement, sourcePath);
  });

  // Wikilinks in inline code aren't rendered by Obsidian's MarkdownRenderer
  container.querySelectorAll('code').forEach((codeEl) => {
    if (codeEl.closest('pre, a, .claudian-file-link, .internal-link')) return;

    const text = codeEl.textContent;
    if (!text || !text.includes('[[')) return;

    const matches = findWikilinks(app, text, sourcePath);
    if (matches.length === 0) return;

    codeEl.textContent = '';
    codeEl.appendChild(buildFragmentWithLinks(codeEl, text, matches));
  });

  const walker = container.ownerDocument.createTreeWalker(
    container,
    NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;

        const tagName = parent.tagName.toUpperCase();
        if (tagName === 'PRE' || tagName === 'CODE' || tagName === 'A') {
          return NodeFilter.FILTER_REJECT;
        }

        if (parent.closest('pre, code, a, .claudian-file-link, .internal-link')) {
          return NodeFilter.FILTER_REJECT;
        }

        return NodeFilter.FILTER_ACCEPT;
      },
    }
  );

  // Modifying DOM while walking causes issues, so collect first
  const textNodes: Text[] = [];
  let node: Node | null;
  while ((node = walker.nextNode())) {
    textNodes.push(node as Text);
  }

  for (const textNode of textNodes) {
    processTextNode(app, textNode, sourcePath);
  }
}
