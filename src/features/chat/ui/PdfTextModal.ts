import { type App, loadPdfJs, Modal, Notice } from 'obsidian';

import { t } from '@/i18n/i18n';

import { extractPdfText, parsePdfPages, PDF_TEXT_LIMIT, PdfExcerptTooLong, type PdfTextSource } from './PdfText';

interface PdfTask {
  promise: Promise<PdfTextSource & { numPages: number }>;
  onPassword?: () => void;
  destroy(): Promise<void>;
}

export class PdfTextModal extends Modal {
  private task?: PdfTask;
  private closed = false;
  private version = 0;
  private timer?: number;

  constructor(app: App, private file: File, private insert: (text: string) => boolean) {
    super(app);
  }

  onOpen(): void {
    const root = this.contentEl.createDiv({ cls: 'claudian-pdf-input' });
    this.setTitle(t('chat.composer.pdfInput'));
    root.createEl('strong', { text: this.file.name });
    const label = root.createEl('label');
    const pageLabel = label.createSpan({ text: t('chat.composer.pdfPages', { count: '…' }) });
    const range = label.createEl('input', { attr: { type: 'text', placeholder: '1-3' } });
    range.disabled = true;
    const preview = root.createEl('textarea', {
      attr: { 'aria-label': t('common.preview'), spellcheck: 'false', maxlength: String(PDF_TEXT_LIMIT) },
    });
    const status = root.createDiv({ attr: { role: 'status' }, text: t('common.loading') });
    const actions = root.createDiv();
    const cancel = actions.createEl('button', { text: t('common.cancel'), attr: { type: 'button' } });
    const confirm = actions.createEl('button', { text: t('chat.composer.pdfInsert'), cls: 'mod-cta', attr: { type: 'button' } });
    preview.disabled = confirm.disabled = true;
    cancel.addEventListener('click', () => this.close());
    const updateCount = () => {
      const count = t('chat.composer.pdfCharacters', { count: Array.from(preview.value).length });
      status.setText(`${count} · ${t('chat.composer.pdfHint')}`);
      confirm.disabled = !preview.value.trim();
    };
    preview.addEventListener('input', updateCount);
    confirm.addEventListener('click', () => {
      if (confirm.disabled || preview.disabled || this.closed) return;
      const header = `${this.file.name.replace(/[\r\n]/g, ' ')} · PDF · ${range.value.trim()}`;
      if (!this.insert(`${header}\n${preview.value}`)) {
        new Notice(t('chat.composer.pdfStale'));
        return;
      }
      this.close();
    });
    const win = root.ownerDocument.defaultView!;
    const fail = () => { if (!this.closed) status.setText(t('chat.composer.pdfError')); };
    const load = async () => {
      if (this.file.size > 25 * 1024 * 1024) {
        status.setText(t('chat.composer.pdfLimit'));
        return;
      }
      const lib = await loadPdfJs() as { getDocument(options: { data: Uint8Array; isEvalSupported: false }): PdfTask };
      if (this.closed) return;
      const data = new Uint8Array(await this.file.arrayBuffer());
      if (this.closed) return;
      const task: PdfTask = lib.getDocument({ data, isEvalSupported: false });
      this.task = task;
      task.onPassword = () => {
        fail();
        void task.destroy().catch(() => undefined);
        this.task = undefined;
      };
      const pdf = await task.promise;
      if (this.closed) return;
      pageLabel.setText(t('chat.composer.pdfPages', { count: pdf.numPages }));
      range.disabled = false;
      range.value = '1';
      const refresh = () => {
        win.clearTimeout(this.timer);
        const version = ++this.version;
        const current = () => !this.closed && version === this.version;
        preview.disabled = confirm.disabled = true;
        preview.value = '';
        const trimmed = range.value.trim();
        if (!trimmed) {
          status.setText('');
          return;
        }
        const pages = parsePdfPages(trimmed, pdf.numPages);
        if (!pages) {
          status.setText(t('chat.composer.pdfLimit'));
          return;
        }
        this.timer = win.setTimeout(() => {
          if (!current()) return;
          status.setText(t('common.loading'));
          void extractPdfText(pdf, pages, current).then(text => {
            if (!current() || text === null) return;
            preview.value = text;
            if (text) updateCount();
            else status.setText(t('chat.composer.pdfEmpty'));
            preview.disabled = confirm.disabled = !text;
          }).catch(error => {
            if (current()) status.setText(t(error instanceof PdfExcerptTooLong ? 'chat.composer.pdfLimit' : 'chat.composer.pdfError'));
          });
        }, 180);
      };
      range.addEventListener('input', refresh);
      range.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' && !event.isComposing && !confirm.disabled) {
          event.preventDefault();
          confirm.click();
        }
      });
      refresh();
      range.focus();
      range.select();
    };
    void load().catch(fail);
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.ownerDocument.defaultView?.clearTimeout(this.timer);
    void this.task?.destroy().catch(() => undefined);
    this.contentEl.empty();
  }
}
