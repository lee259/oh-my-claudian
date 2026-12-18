export interface FileEditSnapshot {
  readonly text: string;
  readonly version: string;
}

/** Only supplied for a live edit with a provider-confirmed full pre-image. */
export interface FileEditEvidence {
  readonly path: string;
  readonly original: string;
}

export interface FileEditVault {
  resolve(raw: string): string | null;
  read(path: string): Promise<FileEditSnapshot>;
  restore(path: string, expected: FileEditSnapshot, original: string, valid: () => boolean): Promise<void>;
}

export const MAX_EDIT_BYTES = 256 * 1024;
