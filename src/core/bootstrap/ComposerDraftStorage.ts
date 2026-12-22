import type { VaultFileAdapter } from '../storage/VaultFileAdapter';
import {
  type ComposerDraft,
  type ComposerDraftContext,
  type ComposerDraftQuote,
  isComposerDraftQuote,
  isPickedComposerSkill,
  type PickedComposerSkill,
} from './ComposerDraft';
import { assertValidSessionMetadataId, isValidSessionMetadataId } from './SessionStorage';
import { CLAUDIAN_STORAGE_PATH } from './storagePaths';

const folder = `${CLAUDIAN_STORAGE_PATH}/drafts`;

export type ComposerDraftScope = 'conversation' | 'tab';

/** Stores unsent text independently of conversation metadata and tab layout. */
export class ComposerDraftStorage {
  private readonly writes = new Map<string, Promise<unknown>>();
  private readonly unread = new Set<string>();

  constructor(private readonly adapter: Pick<VaultFileAdapter, 'verifyManagedPath' | 'readManagedFile' | 'ensureManagedFolder' | 'writeManagedFile' | 'removeManagedFile' | 'listManagedFolder'>) {}

  async listTabDrafts(): Promise<string[]> {
    if (!await this.adapter.verifyManagedPath(folder, { expectedType: 'folder', allowMissing: true })) return [];
    const { files } = await this.adapter.listManagedFolder(folder);
    const ids = new Set<string>();
    for (const file of files) {
      if (!file.startsWith(folder + '/')) continue;
      const match = /^(?:recovery-[1-9]\d*-)?tab-(.+)\.json$/.exec(file.slice(folder.length + 1));
      if (match && isValidSessionMetadataId(match[1])) ids.add(match[1]);
    }
    return [...ids];
  }

  async read(scope: ComposerDraftScope, id: string): Promise<string> {
    return (await this.readDraft(scope, id)).text;
  }

  async readDraft(scope: ComposerDraftScope, id: string): Promise<ComposerDraft> {
    const path = this.path(scope, id);
    return this.serialize(path, async () => {
      try {
        const copies = await this.copies(path);
        const draft = await this.readFile(copies.at(-1) ?? path);
        this.unread.delete(path);
        return draft;
      } catch (error) {
        this.unread.add(path);
        throw error;
      }
    });
  }

  private async readFile(path: string): Promise<ComposerDraft> {
    if (!await this.adapter.verifyManagedPath(path, { expectedType: 'file', allowMissing: true })) return { text: '', pickedSkills: [] };
    const value: unknown = JSON.parse(await this.adapter.readManagedFile(path));
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1
      || !('text' in value) || typeof value.text !== 'string') {
      throw new Error('Invalid composer draft');
    }
    const { text } = value;
    const pickedSkills = 'pickedSkills' in value && Array.isArray(value.pickedSkills)
      ? value.pickedSkills.filter((skill: unknown): skill is PickedComposerSkill => isPickedComposerSkill(skill, text))
      : [];
    const quotedMessages = 'quotedMessages' in value && Array.isArray(value.quotedMessages)
      ? value.quotedMessages.filter((quote: unknown): quote is ComposerDraftQuote => isComposerDraftQuote(quote))
      : [];
    const attachedFiles = 'attachedFiles' in value && Array.isArray(value.attachedFiles)
      ? value.attachedFiles.filter((file: unknown): file is string => typeof file === 'string' && file.trim().length > 0)
      : [];
    return {
      text,
      pickedSkills,
      ...(quotedMessages.length ? { quotedMessages } : {}),
      ...(attachedFiles.length ? { attachedFiles } : {}),
    };
  }

  async write(
    scope: ComposerDraftScope, id: string, text: string,
    pickedSkills: readonly PickedComposerSkill[] = [],
    reason: 'edit' | 'move' = 'edit',
    context?: ComposerDraftContext,
  ): Promise<void> {
    const path = this.path(scope, id);
    const quotedMessages = context?.quotedMessages?.filter(isComposerDraftQuote) ?? [];
    const attachedFiles = context?.attachedFiles?.filter((file): file is string => typeof file === 'string' && file.trim().length > 0) ?? [];
    const isEmpty = text === '' && quotedMessages.length === 0 && attachedFiles.length === 0;
    const content = isEmpty ? null : JSON.stringify({
      version: 1,
      text,
      ...(pickedSkills.length ? { pickedSkills } : {}),
      ...(quotedMessages.length ? { quotedMessages } : {}),
      ...(attachedFiles.length ? { attachedFiles } : {}),
    });
    await this.serialize(path, async () => {
      const copies = await this.copies(path);
      const latest = copies.at(-1) ?? path;
      if (content === null) {
        if (reason === 'move') {
          if (!this.unread.has(path)) await this.adapter.removeManagedFile(latest);
        } else {
          // Remove the original first so it cannot reappear after clearing a sent draft.
          for (const file of [path, ...copies.reverse()]) await this.adapter.removeManagedFile(file);
        }
      } else {
        // Never overwrite a version whose contents we could not read, including a previous recovery.
        const target = this.unread.has(path) ? this.recoveryPath(path, copies.length + 1) : latest;
        await this.saveFile(target, content);
      }
      this.unread.delete(path);
    });
  }

  private recoveryPath(path: string, generation: number): string {
    return `${folder}/recovery-${generation}-${path.slice(folder.length + 1)}`;
  }

  private async copies(path: string): Promise<string[]> {
    if (!await this.adapter.verifyManagedPath(this.recoveryPath(path, 1), { expectedType: 'file', allowMissing: true })) return [];
    const files = new Set((await this.adapter.listManagedFolder(folder)).files);
    const copies: string[] = [];
    for (let n = 1; files.has(this.recoveryPath(path, n)); n++) copies.push(this.recoveryPath(path, n));
    return copies;
  }

  async readFollowUps(conversationId: string): Promise<unknown[]> {
    const path = this.followUpPath(conversationId);
    await this.writes.get(path);
    if (!await this.adapter.verifyManagedPath(path, { expectedType: 'file', allowMissing: true })) return [];
    const value: unknown = JSON.parse(await this.adapter.readManagedFile(path));
    if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1
      || !('items' in value) || !Array.isArray(value.items)) throw new Error('Invalid follow-up queue');
    return value.items as unknown[];
  }

  async writeFollowUps(conversationId: string, items: readonly unknown[]): Promise<void> {
    const path = this.followUpPath(conversationId);
    const content = items.length ? JSON.stringify({ version: 1, items }) : null;
    await this.serialize(path, () => this.saveFile(path, content));
  }

  private async saveFile(path: string, content: string | null): Promise<void> {
    if (content === null) return this.adapter.removeManagedFile(path);
    await this.adapter.ensureManagedFolder(folder);
    await this.adapter.writeManagedFile(path, content);
  }

  private async serialize<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(path) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    this.writes.set(path, next);
    try { return await next; } finally { if (this.writes.get(path) === next) this.writes.delete(path); }
  }

  private followUpPath(id: string): string {
    assertValidSessionMetadataId(id);
    return `${CLAUDIAN_STORAGE_PATH}/drafts/follow-ups-${id}.json`;
  }

  private path(scope: ComposerDraftScope, id: string): string {
    assertValidSessionMetadataId(id);
    return `${CLAUDIAN_STORAGE_PATH}/drafts/${scope}-${id}.json`;
  }
}
