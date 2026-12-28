import type { ComposerDraft, ComposerDraftQuote } from '@/core/bootstrap/ComposerDraft';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

/** Owns the unsent text and draft context independently of an optional composer input. */
export class RuntimeComposer {
  private draft: ComposerDraft = { text: '', pickedSkills: [] };
  private initialized = false;
  private readonly listeners = new Set<(value: string) => void>();
  private binding: { input: ComposerInputElement; onInput: () => void } | null = null;

  private originalDraft?: ComposerDraft;

  get persistentSnapshot(): ComposerDraft {
    return this.originalDraft ?? this.snapshot;
  }

  beginPromptEdit(text: string): () => void {
    if (this.originalDraft) throw new Error('A prompt edit is already active');
    const original = this.snapshot;
    this.originalDraft = original;
    this.snapshot = { text, pickedSkills: [] };
    return () => {
      if (this.originalDraft !== original) return;
      this.originalDraft = undefined;
      this.snapshot = original;
    };
  }

  get value(): string { return this.snapshot.text; }
  set value(text: string) {
    this.snapshot = {
      text,
      pickedSkills: [],
      ...(this.draft.quotedMessages?.length ? { quotedMessages: this.draft.quotedMessages } : {}),
      ...(this.draft.attachedFiles?.length ? { attachedFiles: this.draft.attachedFiles } : {}),
    };
  }

  get snapshot(): ComposerDraft {
    if (this.binding) this.capture(this.binding.input);
    return this.draft;
  }

  set snapshot(draft: ComposerDraft) {
    this.draft = draft;
    this.initialized = true;
    if (this.binding) this.restore(this.binding.input);
    this.notify();
  }

  setQuotedMessages(quotes: readonly ComposerDraftQuote[]): void {
    const next = quotes.map(quote => ({ ...quote, ...(quote.source ? { source: { ...quote.source } } : {}) }));
    const current = this.snapshot;
    this.draft = {
      text: current.text,
      pickedSkills: current.pickedSkills,
      ...(next.length ? { quotedMessages: next } : {}),
      ...(current.attachedFiles?.length ? { attachedFiles: current.attachedFiles } : {}),
    };
    this.initialized = true;
    this.notify();
  }

  setAttachedFiles(paths: readonly string[]): void {
    const next = Array.from(new Set(paths.filter(path => path.trim().length > 0)));
    const current = this.snapshot;
    this.draft = {
      text: current.text,
      pickedSkills: current.pickedSkills,
      ...(current.quotedMessages?.length ? { quotedMessages: current.quotedMessages } : {}),
      ...(next.length ? { attachedFiles: next } : {}),
    };
    this.initialized = true;
    this.notify();
  }

  private capture(input: ComposerInputElement): void {
    this.draft = {
      text: input.value,
      pickedSkills: input.getPickedSkills?.() ?? [],
      ...(this.draft.quotedMessages?.length ? { quotedMessages: this.draft.quotedMessages } : {}),
      ...(this.draft.attachedFiles?.length ? { attachedFiles: this.draft.attachedFiles } : {}),
    };
  }

  private restore(input: ComposerInputElement): void {
    input.value = this.draft.text;
    input.setPickedSkills?.(this.draft.pickedSkills);
  }

  subscribe(listener: (value: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) listener(this.draft.text);
  }

  get ownerDocument(): Document | undefined { return this.binding?.input.ownerDocument; }

  dispatchEvent(event: Event): boolean { return this.binding?.input.dispatchEvent(event) ?? true; }

  focus(): void { this.binding?.input.focus(); }

  attach(input: ComposerInputElement): () => void {
    if (this.binding) this.detach(this.binding);
    if (!this.initialized) this.capture(input);
    this.initialized = true;
    this.restore(input);
    const binding = { input, onInput: () => { this.capture(input); this.notify(); } };
    this.binding = binding;
    input.addEventListener('input', binding.onInput);
    return () => this.detach(binding);
  }

  private detach(binding: { input: ComposerInputElement; onInput: () => void }): void {
    if (this.binding !== binding) return;
    this.capture(binding.input);
    binding.input.removeEventListener('input', binding.onInput);
    this.binding = null;
  }
}
