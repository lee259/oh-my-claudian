import { type App, Notice } from 'obsidian';
import * as path from 'path';

import { t } from '@/i18n/i18n';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';
import { normalizeImageMediaType } from '@/utils/imageAttachment';

import type { ImageAttachment, ImageMediaType } from '../../../core/types';
import { type ComposerContextItem, ComposerContextTray } from './ComposerContextTray';
import { markImageDrop } from './ComposerDrop';
import { ImagePreviewModal, tryOpenNativeMarkdownImage } from './ImagePreviewModal';

const MAX_IMAGE_SIZE = 5 * 1024 * 1024;
const UNSUPPORTED_PROVIDER_NOTICE = 'Image attachments are not supported by this provider.';

const IMAGE_EXTENSIONS: Record<string, ImageMediaType> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export interface ImageContextCallbacks {
  onImagesChanged?: () => void;
  onUserImagesChanged?: () => void;
}

export class ImageContextManager {
  private callbacks: ImageContextCallbacks;
  private containerEl: HTMLElement;
  private contextTray: ComposerContextTray;
  private ownedContextTray: ComposerContextTray | null = null;
  private inputEl: ComposerInputElement;
  private dropOverlay: HTMLElement | null = null;
  private attachedImages: Map<string, ImageAttachment> = new Map();
  private readonly imagePreviewModal: ImagePreviewModal;
  private destroyed = false;
  private enabled = true;
  private attachmentGeneration = 0;

  constructor(
    containerEl: HTMLElement,
    inputEl: ComposerInputElement,
    callbacks: ImageContextCallbacks,
    previewContainerEl?: HTMLElement,
    contextTray?: ComposerContextTray,
    app?: Pick<App, 'keymap' | 'scope'>,
  ) {
    this.imagePreviewModal = new ImagePreviewModal(app);
    this.containerEl = containerEl;
    this.inputEl = inputEl;
    this.callbacks = callbacks;
    const ownedTrayContainer = contextTray
      ? null
      : (previewContainerEl ?? containerEl).createDiv({ cls: 'claudian-context-row' });
    this.contextTray = contextTray ?? new ComposerContextTray(ownedTrayContainer!);
    if (!contextTray) {
      this.ownedContextTray = this.contextTray;
    }

    this.setupDragAndDrop();
    this.setupPasteHandler();
  }

  setEnabled(enabled: boolean): void {
    if (this.enabled !== enabled) this.attachmentGeneration += 1;
    this.enabled = enabled;
    if (!enabled && this.attachedImages.size > 0) {
      this.clearImages();
    }
  }

  getAttachedImages(): ImageAttachment[] {
    return Array.from(this.attachedImages.values());
  }

  hasImages(): boolean {
    return this.attachedImages.size > 0;
  }

  clearImages() {
    this.attachmentGeneration += 1;
    this.attachedImages.clear();
    this.updateImagePreview();
    this.callbacks.onImagesChanged?.();
  }

  /** Sets images directly (used for queued messages). */
  setImages(images: ImageAttachment[]) {
    this.attachmentGeneration += 1;
    this.attachedImages.clear();
    for (const image of images) {
      this.attachedImages.set(image.id, image);
    }
    this.updateImagePreview();
    this.callbacks.onImagesChanged?.();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.imagePreviewModal.close();
    this.contextTray.clearItems('images');
    this.ownedContextTray?.destroy();
    this.ownedContextTray = null;
  }

  private setupDragAndDrop() {
    const inputWrapper = this.containerEl.querySelector('.claudian-input-wrapper') as HTMLElement;
    if (!inputWrapper) return;

    this.dropOverlay = inputWrapper.createDiv({ cls: 'claudian-drop-overlay' });
    const dropContent = this.dropOverlay.createDiv({ cls: 'claudian-drop-content' });
    const svg = dropContent.createSvg('svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '32');
    svg.setAttribute('height', '32');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    const pathEl = svg.createSvg('path');
    pathEl.setAttribute('d', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4');
    const polyline = svg.createSvg('polyline');
    polyline.setAttribute('points', '17 8 12 3 7 8');
    const line = svg.createSvg('line');
    line.setAttribute('x1', '12');
    line.setAttribute('y1', '3');
    line.setAttribute('x2', '12');
    line.setAttribute('y2', '15');
    dropContent.createSpan({ text: t('chat.composer.dropImage') });

    const dropZone = inputWrapper;

    dropZone.addEventListener('dragenter', (e) => this.handleDragEnter(e));
    dropZone.addEventListener('dragover', (e) => this.handleDragOver(e));
    dropZone.addEventListener('dragleave', (e) => this.handleDragLeave(e));
    dropZone.addEventListener('drop', (e) => {
      void this.handleDrop(e);
    }, { capture: true });
  }

  private handleDragEnter(e: DragEvent) {
    if (this.destroyed) return;
    e.preventDefault();
    e.stopPropagation();

    if (e.dataTransfer?.types.includes('Files')) {
      this.dropOverlay?.addClass('visible');
    }
  }

  private handleDragOver(e: DragEvent) {
    if (this.destroyed) return;
    e.preventDefault();
    e.stopPropagation();
  }

  private handleDragLeave(e: DragEvent) {
    if (this.destroyed) return;
    e.preventDefault();
    e.stopPropagation();

    const inputWrapper = this.containerEl.querySelector('.claudian-input-wrapper');
    if (!inputWrapper) {
      this.dropOverlay?.removeClass('visible');
      return;
    }

    const rect = inputWrapper.getBoundingClientRect();
    if (
      e.clientX <= rect.left ||
      e.clientX >= rect.right ||
      e.clientY <= rect.top ||
      e.clientY >= rect.bottom
    ) {
      this.dropOverlay?.removeClass('visible');
    }
  }

  private async handleDrop(e: DragEvent) {
    if (this.destroyed) return;
    e.preventDefault();
    this.dropOverlay?.removeClass('visible');

    const files = e.dataTransfer?.files;
    if (!files) return;
    const batch = Array.from(files);
    if (batch.some(file => this.isImageFile(file))) markImageDrop(e);
    if (!this.enabled && batch.some(file => this.isImageFile(file))) {
      new Notice(UNSUPPORTED_PROVIDER_NOTICE);
      return;
    }

    const generation = this.attachmentGeneration;
    for (const file of batch) {
      if (this.destroyed || generation !== this.attachmentGeneration) return;
      if (this.isImageFile(file)) {
        await this.addImageFromFile(file, 'drop');
      }
    }
  }

  private setupPasteHandler() {
    // Attachments must consume clipboard images before the editor inserts text.
    this.inputEl.addEventListener('paste', (e) => {
      void this.handlePaste(e);
    }, { capture: true });
  }

  private async handlePaste(e: ClipboardEvent): Promise<void> {
    if (this.destroyed) return;
    const items = e.clipboardData?.items;
    if (!items) return;

    // Clipboard items are only readable during dispatch, before the first await.
    const files: File[] = [];
    let hasImage = false;
    for (const item of Array.from(items)) {
      if (!item.type.startsWith('image/')) continue;
      hasImage = true;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (!hasImage) return;
    e.preventDefault();
    if (!this.enabled && files.length > 0) {
      new Notice(UNSUPPORTED_PROVIDER_NOTICE);
      return;
    }

    const generation = this.attachmentGeneration;
    for (const file of files) {
      if (this.destroyed || generation !== this.attachmentGeneration) return;
      await this.addImageFromFile(file, 'paste');
    }
  }

  private isImageFile(file: File): boolean {
    return (!file.type || file.type.startsWith('image/')) && this.getMediaType(file.name) !== null;
  }

  private getMediaType(filename: string): ImageMediaType | null {
    const ext = path.extname(filename).toLowerCase();
    return IMAGE_EXTENSIONS[ext] || null;
  }

  private async addImageFromFile(file: File, source: 'paste' | 'drop'): Promise<boolean> {
    if (this.destroyed) return false;
    if (!this.enabled) {
      new Notice(UNSUPPORTED_PROVIDER_NOTICE);
      return false;
    }

    if (file.size > MAX_IMAGE_SIZE) {
      this.notifyImageError(`Image exceeds ${this.formatSize(MAX_IMAGE_SIZE)} limit.`);
      return false;
    }

    const mediaType = this.getMediaType(file.name) ?? normalizeImageMediaType(file.type);
    if (!mediaType) {
      this.notifyImageError('Unsupported image type.');
      return false;
    }

    const generation = this.attachmentGeneration;
    try {
      const base64 = await this.fileToBase64(file);
      if (this.destroyed || !this.enabled || generation !== this.attachmentGeneration) return false;

      const attachment: ImageAttachment = {
        id: this.generateId(),
        name: file.name || `image-${Date.now()}.${mediaType.split('/')[1]}`,
        mediaType,
        data: base64,
        size: file.size,
        source,
      };

      this.attachedImages.set(attachment.id, attachment);
      this.updateImagePreview();
      this.callbacks.onImagesChanged?.();
      this.callbacks.onUserImagesChanged?.();
      return true;
    } catch (error) {
      if (this.destroyed || !this.enabled || generation !== this.attachmentGeneration) return false;
      this.notifyImageError('Failed to attach image.', error);
      return false;
    }
  }

  private async fileToBase64(file: File): Promise<string> {
    const arrayBuffer = await file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    return buffer.toString('base64');
  }

  // ============================================
  // Private: Image Preview
  // ============================================

  private updateImagePreview() {
    if (this.attachedImages.size === 0) {
      this.contextTray.clearItems('images');
      return;
    }

    const images = Array.from(this.attachedImages);
    this.contextTray.setItems('images', images.map(([id, image], index): ComposerContextItem => {
      const remove = () => {
        if (!this.attachedImages.delete(id)) return;
        this.updateImagePreview();
        this.callbacks.onImagesChanged?.();
        this.callbacks.onUserImagesChanged?.();
      };
      return {
        id,
        kind: 'image',
        label: images.length === 1 ? t('chat.images.image') : t('chat.images.numbered', { count: index + 1 }),
        ariaLabel: t('chat.images.attachment', { name: image.name }),
        preview: {
          heading: `${image.name} · ${this.formatSize(image.size)}`,
          imageSrc: `data:${image.mediaType};base64,${image.data}`,
          content: image.name,
          deleteLabel: t('common.remove'),
          onDelete: remove,
        },
        onActivate: event => this.showFullImage(id, event),
        onRemove: remove,
      };
    }));
  }

  private showFullImage(id: string, event: MouseEvent) {
    const image = this.attachedImages.get(id);
    if (this.destroyed || !image) return;
    const ownerDocument = this.containerEl.ownerDocument ?? window.document;
    // Keep the native gallery separate from thumbnails and hover previews.
    const gallery = ownerDocument.defaultView?.createDiv?.();
    if (gallery) {
      let selected: HTMLImageElement | undefined;
      for (const attachment of this.attachedImages.values()) {
        const item = gallery.createEl('img', {
          attr: { alt: attachment.name, src: `data:${attachment.mediaType};base64,${attachment.data}` },
        });
        if (attachment === image) selected = item;
      }
      if (selected && tryOpenNativeMarkdownImage(gallery, selected, event)) return;
    }
    this.imagePreviewModal.open(ownerDocument, image);
  }

  private generateId(): string {
    return `img-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  private formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  private notifyImageError(message: string, error?: unknown) {
    let userMessage = message;
    if (error instanceof Error) {
      if (error.message.includes('ENOENT') || error.message.includes('no such file')) {
        userMessage = `${message} (File not found)`;
      } else if (error.message.includes('EACCES') || error.message.includes('permission denied')) {
        userMessage = `${message} (Permission denied)`;
      }
    }
    new Notice(userMessage);
  }
}
