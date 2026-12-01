import type { ComposerDraft } from '@/core/bootstrap/ComposerDraft';
import type { ComposerInputElement } from '@/shared/components/ComposerInput';

/** Owns the unsent text independently of an optional composer input. */
export class RuntimeComposer {
  private draft: ComposerDraft = { text: '', pickedSkills: [] };
  private initialized = false;
  private readonly listeners = new Set<(value: string) => void>();
  private binding: { input: ComposerInputElement; onInput: () => void } | null = null;

  get value(): string { return this.snapshot.text; }
  set value(text: string) { this.snapshot = { text, pickedSkills: [] }; }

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

  private capture(input: ComposerInputElement): void {
    this.draft = { text: input.value, pickedSkills: input.getPickedSkills?.() ?? [] };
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
