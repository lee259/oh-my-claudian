/**
 * Oh My Claudian - Image Embed Utilities
 *
 * Replaces Obsidian image embeds ![[image.png]] with HTML <img> tags
 * before MarkdownRenderer processes the content.
 *
 * Note: This is display-only - the agent still receives the wikilink text.
 */

import type { App, TFile } from 'obsidian';
import * as path from 'path';

import { escapeHtml } from './html';
import { transformMarkdownSegments } from './markdownSegments';
import { getVaultFileByPath } from './obsidianCompat';

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'ico',
]);

const IMAGE_EMBED_PATTERN = /!\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;

interface ReplaceImageEmbedsOptions {
  mediaFolder?: string;
  sourcePath?: string;
}

function isImagePath(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase();
  return ext ? IMAGE_EXTENSIONS.has(ext) : false;
}

function resolveImageFile(
  app: App,
  imagePath: string,
  options: Required<ReplaceImageEmbedsOptions>
): TFile | null {
  // Resolve links in the note's context before applying the configured media-folder fallback.
  if (options.sourcePath) {
    const resolved = app.metadataCache.getFirstLinkpathDest(imagePath, options.sourcePath);
    if (resolved) return resolved;
  }

  let file = getVaultFileByPath(app, imagePath);
  if (file) return file;

  if (options.mediaFolder) {
    const { mediaFolder } = options;
    const isVaultRelative = !path.posix.isAbsolute(mediaFolder) && !path.win32.isAbsolute(mediaFolder)
      && !mediaFolder.split('/').includes('..');
    const folder = isVaultRelative ? path.posix.normalize(mediaFolder).replace(/\/$/, '') : mediaFolder;
    const withFolder = `${folder}/${imagePath}`;
    file = getVaultFileByPath(app, withFolder);
    if (file) return file;
  }

  if (!options.sourcePath) {
    const resolved = app.metadataCache.getFirstLinkpathDest(imagePath, options.sourcePath);
    if (resolved) return resolved;
  }

  return null;
}


/** Supports formats: "100" (width only) or "100x200" (width x height) */
function buildStyleAttribute(altText: string | undefined): string {
  if (!altText) return '';

  const dimMatch = altText.match(/^(\d+)(?:x(\d+))?$/);
  if (!dimMatch) return '';

  const width = dimMatch[1];
  const height = dimMatch[2];

  if (height) {
    return ` style="width: ${width}px; height: ${height}px;"`;
  }
  return ` style="width: ${width}px;"`;
}

function createImageHtml(
  app: App,
  file: TFile,
  altText: string | undefined
): string {
  const src = app.vault.getResourcePath(file);
  const alt = escapeHtml(altText || file.basename);
  const style = buildStyleAttribute(altText);

  // Obsidian waits for image load or error before resolving Markdown rendering.
  // A lazy image can wait for its detached render container to be mounted.
  return `<span class="claudian-embedded-image"><img src="${escapeHtml(src)}" alt="${alt}"${style}></span>`;
}

function createFallbackHtml(wikilink: string): string {
  return `<span class="claudian-embedded-image-fallback">${escapeHtml(wikilink)}</span>`;
}

function normalizeOptions(options?: string | ReplaceImageEmbedsOptions): Required<ReplaceImageEmbedsOptions> {
  if (typeof options === 'string') {
    return { mediaFolder: options, sourcePath: '' };
  }

  return {
    mediaFolder: options?.mediaFolder ?? '',
    sourcePath: options?.sourcePath ?? '',
  };
}

/**
 * Call before MarkdownRenderer.render().
 * Non-image embeds (e.g., ![[note.md]]) pass through unchanged.
 */
export function replaceImageEmbedsWithHtml(
  markdown: string,
  app: App,
  options?: string | ReplaceImageEmbedsOptions
): string {
  if (!markdown.includes('![[')) {
    return markdown;
  }

  if (!app?.vault || !app?.metadataCache) {
    return markdown;
  }

  const normalizedOptions = normalizeOptions(options);

  // Reset lastIndex to avoid issues with global regex
  IMAGE_EMBED_PATTERN.lastIndex = 0;

  return transformMarkdownSegments(markdown, {
    wikilink: (wikilink, { embedded }) => {
      if (!embedded) {
        return wikilink;
      }

      return wikilink.replace(
        IMAGE_EMBED_PATTERN,
        (match, imagePath: string, altText: string | undefined) => {
          try {
            if (!isImagePath(imagePath)) {
              return match;
            }

            const file = resolveImageFile(app, imagePath, normalizedOptions);
            if (!file) {
              return createFallbackHtml(match);
            }

            return createImageHtml(app, file, altText);
          } catch {
            return createFallbackHtml(match);
          }
        }
      );
    },
  });
}
