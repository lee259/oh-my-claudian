import type { App , Component} from 'obsidian';
import { MarkdownRenderer, setIcon } from 'obsidian';

import { renderWithMathSource } from '@/features/chat/rendering/renderedMath';

import { t } from '../../../i18n/i18n';
import { processFileLinks } from '../../../utils/fileLink';
import { replaceImageEmbedsWithHtml } from '../../../utils/imageEmbed';
import { escapeRawHtmlTags } from '../../../utils/markdownHtml';
import {
  escapeMathDelimitersForStreaming,
  normalizeLatexMathDelimiters,
} from '../../../utils/markdownMath';
import { escapeTableWikilinkPipes } from '../../../utils/markdownSegments';
import { bindImagePreview, tryOpenNativeMarkdownImage } from '../ui/ImagePreviewModal';
import {
  DIAGRAM_FENCE_LANGUAGES,
  DIAGRAM_SOURCE_CLASS,
  prepareDisplayOnlyCodeFences,
  restoreDisplayOnlyCodeFences,
} from './DisplayOnlyCodeFences';
import { MarkdownRenderScope } from './MarkdownRenderScope';
import { renderMermaidDiagram } from './MermaidRenderer';
import { runRendererAction } from './runRendererAction';

export interface RenderContentOptions {
  deferMath?: boolean;
  /** Keeps diagram fences inert while content is still streaming in. */
  deferDiagrams?: boolean;
  /** Boundary after the independently renderable prose at the start of a live reply. */
  settledParagraphEnd?: number;
}

interface StreamingMarkdown {
  settledSource: string;
  tail: HTMLElement;
}

export type RenderContentFn = (
  el: HTMLElement,
  markdown: string,
  options?: RenderContentOptions
) => Promise<void>;

export class MessageMarkdownRenderer {
  private readonly streamingMarkdown = new WeakMap<HTMLElement, StreamingMarkdown>();
  private readonly contentRenders = new Map<HTMLElement, MarkdownRenderScope>();

  constructor(
    private readonly app: App,
    private readonly component: Component,
    private readonly mediaFolder: () => string,
    private readonly isDisposed: () => boolean,
    private readonly showRenderedImage: (image: HTMLImageElement) => void,
    private readonly restoreMarkdownViewports: (el: HTMLElement) => void,
  ) {}

  scopeFor(el: HTMLElement): MarkdownRenderScope | undefined {
    return this.contentRenders.get(el);
  }

  releaseRemoved(el: HTMLElement): void {
    this.streamingMarkdown.delete(el);
    this.releaseContentRender(el);
  }

  private resolveDiagramFenceLanguages(options?: RenderContentOptions): readonly string[] {
    return options?.deferDiagrams ? [] : DIAGRAM_FENCE_LANGUAGES;
  }

  /**
   * Renders markdown content with code block enhancements.
   */
  async renderContent(
    el: HTMLElement,
    markdown: string,
    options?: RenderContentOptions
  ): Promise<void> {
    if (this.isDisposed()) return;
    if (options?.settledParagraphEnd) {
      await this.renderStreamingMarkdown(el, markdown, options.settledParagraphEnd, options);
      return;
    }
    if (this.streamingMarkdown.delete(el)) this.releaseContentRenders(el);
    await this.renderWholeMarkdown(el, markdown, options);
  }

  private async renderStreamingMarkdown(
    el: HTMLElement,
    markdown: string,
    settledEnd: number,
    options: RenderContentOptions,
  ): Promise<void> {
    const previous = this.streamingMarkdown.get(el);
    const settledSource = markdown.slice(0, settledEnd);
    const reuse = previous?.tail.parentElement === el
      && settledSource.startsWith(previous.settledSource);
    if (!reuse) {
      if (previous) this.releaseContentRenders(el);
      else this.releaseContentRender(el);
    }
    const tail = reuse ? previous.tail : createDiv({ cls: 'claudian-streaming-markdown-part' });
    const state = { settledSource: reuse ? previous.settledSource : '', tail };
    this.streamingMarkdown.set(el, state);

    const newlySettled = settledSource.slice(state.settledSource.length);
    if (newlySettled.trim()) {
      const settled = el.createDiv({ attr: { hidden: '' } });
      await this.renderWholeMarkdown(settled, newlySettled, undefined, false);
      if (this.isDisposed() || this.streamingMarkdown.get(el) !== state || settled.parentElement !== el) {
        this.releaseContentRender(settled);
        settled.remove();
        return;
      }
      if (!this.contentRenders.has(settled)) {
        const failed = settled.querySelector('.claudian-render-error');
        settled.remove();
        if (failed) {
          const { deferMath, deferDiagrams } = options;
          await this.renderContent(el, markdown, { deferMath, deferDiagrams });
        }
        return;
      }

      settled.addClass('claudian-streaming-markdown-part');
      settled.hidden = false;
      if (reuse) el.insertBefore(settled, tail);
      else el.replaceChildren(settled, tail);
    }

    state.settledSource = settledSource;
    const remaining = markdown.slice(settledEnd);
    if (remaining.trim()) {
      await this.renderWholeMarkdown(tail, remaining, options);
    } else {
      this.releaseContentRender(tail);
      tail.empty();
      this.restoreMarkdownViewports(el);
    }
  }

  private async renderWholeMarkdown(
    el: HTMLElement,
    markdown: string,
    options?: RenderContentOptions,
    restoreLayout = true,
  ): Promise<void> {
    this.releaseContentRender(el);
    const scope = new MarkdownRenderScope();
    this.contentRenders.set(el, scope);
    scope.register(() => {
      if (this.contentRenders.get(el) === scope) this.contentRenders.delete(el);
    });
    this.component.addChild(scope);
    scope.load();
    const isCurrent = () => !this.isDisposed()
      && !scope.isReleased
      && this.contentRenders.get(el) === scope;
    // Obsidian can still write to its target after this render's scope is released.
    const rendered = el.createDiv();
    rendered.remove();

    try {
      const normalizedMarkdown = normalizeLatexMathDelimiters(markdown);
      const renderMarkdown = options?.deferMath
        ? escapeMathDelimitersForStreaming(normalizedMarkdown)
        : normalizedMarkdown;
      // Escape user-authored HTML first so placeholders like <meta-name> render
      // as plain text. Trusted plugin markup (image embeds) is injected only
      // after this step, otherwise it would be escaped too.
      const safeMarkdown = escapeRawHtmlTags(renderMarkdown);
      // Escaped tag attributes become visible text after the first math pass.
      const visibleMarkdown = options?.deferMath && safeMarkdown !== renderMarkdown
        ? escapeMathDelimitersForStreaming(safeMarkdown) : safeMarkdown;
      const displayOnlyCodeFences = prepareDisplayOnlyCodeFences(visibleMarkdown, {
        diagramLanguages: this.resolveDiagramFenceLanguages(options),
      });
      const markdownWithImages = replaceImageEmbedsWithHtml(
        displayOnlyCodeFences.markdown,
        this.app,
        { mediaFolder: this.mediaFolder() }
      );
      const processedMarkdown = escapeTableWikilinkPipes(markdownWithImages);
      const render = () => MarkdownRenderer.render(this.app, processedMarkdown, rendered, '', scope);
      await (processedMarkdown.includes('$') ? renderWithMathSource(render) : render());
      if (!isCurrent()) return;
      el.replaceChildren(...Array.from(rendered.childNodes));
      await restoreDisplayOnlyCodeFences(el, displayOnlyCodeFences.fences);
      if (!isCurrent()) return;

      const diagramBlocks: Array<{ code: HTMLElement; host: HTMLElement; pre: HTMLElement; header: HTMLElement }> = [];
      // Wrap pre elements and move buttons outside scroll area
      el.querySelectorAll('pre').forEach((pre) => {
        // Skip if already wrapped
        if (pre.parentElement?.classList.contains('claudian-code-wrapper')) return;

        // Create wrapper
        const wrapper = createDiv({ cls: 'claudian-code-wrapper' });
        pre.parentElement?.insertBefore(wrapper, pre);
        wrapper.appendChild(pre);

        const header = wrapper.createDiv({ cls: 'claudian-code-header' });
        wrapper.insertBefore(header, pre);
        const code = pre.querySelector('code');
        const language = Array.from(code?.classList ?? [])
          .find(token => token.startsWith('language-') && token.length > 'language-'.length)
          ?.slice('language-'.length);
        if (language) {
          wrapper.classList.add('has-language');
          header.createSpan({ cls: 'claudian-code-language', text: language });
        }
        const copyLabel = code?.classList.contains(DIAGRAM_SOURCE_CLASS)
          ? t('chat.rendering.copyDiagramSource')
          : language ? `Copy ${language} code` : 'Copy code';
        const copyButton = header.createEl('button', {
          cls: 'claudian-code-copy-btn',
          attr: { type: 'button', 'aria-label': copyLabel },
        });
        setIcon(copyButton, 'copy');
        let feedbackTimeout: { owner: Window; id: number } | null = null;
        copyButton.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopPropagation();
          runRendererAction(async () => {
            try {
              const owner = copyButton.ownerDocument.defaultView ?? window;
              await owner.navigator.clipboard.writeText(code?.textContent ?? pre.textContent ?? '');
              if (feedbackTimeout) feedbackTimeout.owner.clearTimeout(feedbackTimeout.id);
              setIcon(copyButton, 'check');
              copyButton.setAttribute('aria-label', t('chat.rendering.copied'));
              feedbackTimeout = { owner, id: owner.setTimeout(() => {
                setIcon(copyButton, 'copy');
                copyButton.setAttribute('aria-label', copyLabel);
                feedbackTimeout = null;
              }, 1500) };
            } catch {
              // Clipboard API may fail in non-secure contexts.
            }
          });
        });
        pre.querySelector('.copy-code-button')?.remove();

        const diagramCode = Array.from(pre.querySelectorAll<HTMLElement>('code'))
          .find((candidate) => candidate.classList.contains(DIAGRAM_SOURCE_CLASS));
        if (diagramCode && pre.parentElement) {
          const host = pre.parentElement.createDiv({ cls: 'claudian-diagram-block' });
          diagramBlocks.push({ code: diagramCode, host, pre, header });
        }
      });

      for (const block of diagramBlocks) {
        if (!isCurrent()) return;
        try {
          await renderMermaidDiagram(block.code.textContent ?? '', block.host);
          if (!isCurrent()) return;
          block.host.parentElement?.classList.add('claudian-diagram-wrapper');
          const toggle = block.header.createEl('button', {
            cls: 'claudian-diagram-toggle',
            attr: { type: 'button', 'data-tooltip-position': 'top' },
          });
          const showSource = (visible: boolean) => {
            block.pre.hidden = !visible;
            block.host.hidden = visible;
            toggle.setAttribute('aria-label', visible ? t('chat.rendering.showDiagram') : t('chat.rendering.showDiagramSource'));
            setIcon(toggle, visible ? 'chart-no-axes-combined' : 'code-xml');
          };
          showSource(false);
          toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            showSource(block.pre.hidden === true);
          });
        } catch {
          block.host.remove();
        }
      }

      el.querySelectorAll('table').forEach((table) => {
        if (table.closest('.claudian-table-wrapper, .internal-embed, [class*="block-language-"]')) return;
        const wrapper = createDiv({ cls: 'claudian-table-wrapper' });
        wrapper.setAttribute('tabindex', '0');
        table.parentElement?.insertBefore(wrapper, table);
        wrapper.appendChild(table);
      });

      // Process vault links only when the source can contain file references.
      if (
        isCurrent()
        && (
          processedMarkdown.includes('[[')
          || processedMarkdown.includes('@')
          || processedMarkdown.includes(':codex-file-citation')
        )
      ) {
        processFileLinks(this.app, el);
      }

      if (processedMarkdown.includes('`') && el.closest?.('.claudian-subagent-transcript-messages .claudian-message-assistant')) {
        for (const code of el.querySelectorAll('p > code:last-child')) {
          const path = code.textContent ?? '';
          if (path.length > 40 && /^(?:\/|[A-Za-z]:[\\/])/.test(path) && !code.nextSibling?.textContent?.trim()) {
            code.addClass('claudian-subagent-path');
          }
        }
      }

      if (!isCurrent()) return;
      el.querySelectorAll<HTMLImageElement>('img').forEach((imageEl) => {
        bindImagePreview(imageEl, (image, event) => {
          if (isCurrent() && !tryOpenNativeMarkdownImage(el, image, event)) {
            this.showRenderedImage(image);
          }
        });
      });
    } catch {
      if (!isCurrent()) return;
      this.releaseContentRender(el);
      el.empty();
      el.createDiv({
        cls: 'claudian-render-error',
        text: t('chat.rendering.renderFailed'),
      });
    } finally {
      if (restoreLayout && isCurrent()) this.restoreMarkdownViewports(el);
    }
  }

  private releaseContentRender(el: HTMLElement): void {
    const scope = this.contentRenders.get(el);
    if (!scope) return;
    this.contentRenders.delete(el);
    this.component.removeChild(scope);
  }

  releaseContentRenders(container?: HTMLElement): void {
    if (container) this.streamingMarkdown.delete(container);
    for (const el of this.contentRenders.keys()) {
      if (!container || container === el || container.contains(el)) {
        this.releaseContentRender(el);
      }
    }
  }

  releaseContentRendersOutside(container: HTMLElement): void {
    for (const el of this.contentRenders.keys()) {
      if (!container.contains(el)) this.releaseContentRender(el);
    }
  }
}
