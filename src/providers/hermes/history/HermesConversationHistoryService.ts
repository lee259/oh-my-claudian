import { createHash } from 'node:crypto';
import * as path from 'node:path';

import type { ConversationInputRecord } from '@/core/bootstrap/ConversationInputLedgerStorage';
import type { ProviderExecutionContext } from '@/core/execution/ProviderExecutionRequest';
import { getProviderAdditionalArguments } from '@/core/providers/ProviderAdditionalArguments';
import type { ProviderConversationHistoryService, ProviderHistoryPathContext } from '@/core/providers/types';
import type { ChatMessage, Conversation } from '@/core/types';

import { isSupportedHermesCommand } from '../commands/HermesNativeCommands';
import { parseHermesSkillTokens } from '../commands/HermesSkillTokens';
import { buildHermesPrompt } from '../prompt/HermesPrompt';
import { HermesCliResolver } from '../runtime/HermesCliResolver';
import { projectHermesCliInputs } from '../settings';
import { hermesDatabaseSignature, isHermesCompactionSummary, loadHermesSessionMessages, resolveHermesHome } from './HermesHistoryStore';
import { loadHermesSessionModels } from './HermesNativeSessionCatalog';
import { forkHermesSession } from './HermesSessionFork';
import { HERMES_WRITE_DIFF_HISTORY_KEY, readHermesWriteDiffEntries, restoreHermesWriteDiffs } from './HermesWriteDiffHistory';

export class HermesConversationHistoryService implements ProviderConversationHistoryService {
  private readonly revisions = new Map<string, { signature: string; revision: string }>();
  constructor(private readonly forkSession: typeof forkHermesSession = forkHermesSession) {}
  hasConversationModelRecoverySource(conversation: Conversation): boolean {
    return this.resolveSessionIdForConversation(conversation) !== null;
  }
  async recoverConversationModelSelection(conversation: Conversation, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<string | null> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (!sessionId || !context) return null;
    try { return (await loadHermesSessionModels([sessionId], context)).get(sessionId) ?? null; }
    catch { return null; }
  }
  async readNativeHistoryRevision(conversation: Conversation, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<string | null> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (!sessionId || !context) return null;
    try {
      const database = path.join(resolveHermesHome(context), 'state.db');
      const before = await hermesDatabaseSignature(database);
      if (!before[0]) return null;
      const key = JSON.stringify([database, sessionId]);
      const signature = JSON.stringify(before);
      const cached = this.revisions.get(key);
      if (cached?.signature === signature) return cached.revision;
      const messages = await loadHermesSessionMessages(sessionId, context);
      if (JSON.stringify(await hermesDatabaseSignature(database)) !== signature) return null;
      const revision = createHash('sha256').update(JSON.stringify([sessionId, messages])).digest('hex');
      if (this.revisions.size >= 256 && !this.revisions.has(key)) this.revisions.delete(this.revisions.keys().next().value!);
      this.revisions.set(key, { signature, revision });
      return revision;
    } catch { return null; }
  }
  matchesLossyUserInput(message: ChatMessage, record: ConversationInputRecord): boolean {
    if (message.role !== 'user' || record.state !== 'accepted' || (message.images?.length ?? 0) !== 0) return false;
    const skills = parseHermesSkillTokens(record.canonicalText);
    if (record.images.length === 0 && !skills.native.length && !skills.workspace.length) return false;
    const normalize = (value: string) => value.replace(/\r\n?/g, '\n').normalize('NFC');
    const rawFiles: unknown = record.context ? Reflect.get(record.context, 'contextFiles') : undefined;
    if (rawFiles !== undefined && !Array.isArray(rawFiles)) return false;
    const contextFiles = Array.isArray(rawFiles) ? rawFiles.filter((file: unknown): file is string => typeof file === 'string') : undefined;
    if (Array.isArray(rawFiles) && contextFiles?.length !== rawFiles.length) return false;
    const context: ProviderExecutionContext | undefined = record.context
      ? { ...record.context, ...(contextFiles ? { contextFiles } : {}) } : undefined;
    const legacyContext = context ? { ...context, browserSelection: null, canvasSelection: null,
      currentNote: context.currentNote ? { path: context.currentNote.path } : undefined } : undefined;
    return [context, legacyContext].some(candidate => {
      const prompt = buildHermesPrompt({ input: [{ type: 'text', text: record.canonicalText }], context: candidate });
      const text = normalize(prompt[0]?.type === 'text' ? prompt[0].text : '');
      const expected = [text, ...record.images.map(() => '[screenshot]')].join('\n');
      const actual = normalize(message.content);
      if (actual === expected) return true;
      const screenshots = record.images.map(() => '\n[screenshot]').join('');
      if (!actual.startsWith(text) || (screenshots && !actual.endsWith(screenshots))) return false;
      const extra = actual.slice(text.length, screenshots ? -screenshots.length : undefined);
      return /^(?:\n\n<context_files>\n(?:<context_file path="(?:[^"&<>\r\n]|&(?:amp|quot|lt|gt|apos);)+" \/>\n)+<\/context_files>)+$/u.test(extra);
    });
  }

  async hydrateConversationHistory(conversation: Conversation, _vaultPath: string | null, context?: ProviderHistoryPathContext): Promise<void> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (!sessionId || conversation.messages.length > 0) return;
    conversation.messages = await loadHermesSessionMessages(sessionId, context);
    restoreHermesWriteDiffs(conversation.messages, readHermesWriteDiffEntries(conversation.providerState, sessionId));
    const stored = conversation.providerState?.hermesCommandHistory;
    if (stored && typeof stored === 'object' && 'sessionId' in stored && stored.sessionId === sessionId
      && 'messages' in stored && Array.isArray(stored.messages)) {
      const ids = new Set(conversation.messages.map(message => message.id));
      const extra = stored.messages.filter((message: unknown): message is ChatMessage => {
        if (!message || typeof message !== 'object') return false;
        const value = message as Partial<ChatMessage>;
        return typeof value.id === 'string' && !ids.has(value.id) && (value.role === 'user' || value.role === 'assistant')
          && typeof value.content === 'string' && !isHermesCompactionSummary(value.content)
          && typeof value.timestamp === 'number' && Number.isFinite(value.timestamp);
      });
      extra.sort((a, b) => a.timestamp - b.timestamp);
      const merged: ChatMessage[] = [];
      let index = 0;
      for (const message of conversation.messages) {
        while (index < extra.length && extra[index].timestamp < message.timestamp) merged.push(extra[index++]);
        merged.push(message);
      }
      merged.push(...extra.slice(index));
      conversation.messages = merged;
    }
  }
  resolveSessionIdForConversation(conversation: Conversation | null): string | null {
    const stored = conversation?.providerState?.sessionId;
    return conversation?.sessionId ?? (typeof stored === 'string' && stored.trim() ? stored : null);
  }
  isPendingForkConversation(): boolean { return false; }
  async buildForkProviderState(sourceSessionId: string, _resumeAt: string, sourceState?: Record<string, unknown>,
    vaultPath?: string | null, context?: ProviderHistoryPathContext): Promise<Record<string, unknown>> {
    const cwd = vaultPath ?? context?.vaultPath;
    if (!cwd) throw new Error('Hermes fork requires a workspace directory.');
    const settings = context?.settings ?? {};
    const cliPath = new HermesCliResolver().resolveFromInputs(projectHermesCliInputs(settings)) ?? 'hermes';
    const sessionId = await this.forkSession({ cliPath, cwd, environment: context?.environment ?? process.env,
      additionalArguments: getProviderAdditionalArguments(settings, 'hermes'), sourceSessionId });
    const state: Record<string, unknown> = { ...sourceState, sessionId };
    const history = sourceState?.hermesCommandHistory;
    if (history && typeof history === 'object' && 'sessionId' in history && history.sessionId === sourceSessionId) {
      state.hermesCommandHistory = { ...history, sessionId };
    } else delete state.hermesCommandHistory;
    // Hermes forks reinsert native messages with new database row identities.
    delete state[HERMES_WRITE_DIFF_HISTORY_KEY];
    return state;
  }
  buildPersistedProviderState(conversation: Conversation, options?: { preserveProviderState?: boolean }): Record<string, unknown> | undefined {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (options?.preserveProviderState || !sessionId || !conversation.messages.length) return conversation.providerState;
    const messages: ChatMessage[] = [];
    let command = false;
    for (const message of conversation.messages) {
      if (message.role === 'user') command = !(message.images?.length) && isSupportedHermesCommand(message.content);
      if (command && !isHermesCompactionSummary(message.content)) messages.push(message);
    }
    const state = { ...conversation.providerState };
    if (messages.length) state.hermesCommandHistory = { sessionId, messages };
    else delete state.hermesCommandHistory;
    return Object.keys(state).length ? state : undefined;
  }
}
