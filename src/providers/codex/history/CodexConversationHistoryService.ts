import { access } from 'node:fs/promises';
import * as fs from 'node:fs/promises';

import type {
  ProviderConversationHistoryService,
  ProviderHistoryPathContext,
} from '../../../core/providers/types';
import type { ChatMessage, Conversation } from '../../../core/types';
import { encodeCodexModelSelectionId } from '../modelSelection';
import type { CodexHistorySource, CodexProviderState } from '../types';
import { getCodexState } from '../types';
import {
  CODEX_HISTORY_LOOKUP_TIMEOUT_MS,
  getCodexArchivedTranscriptRoots,
  resolveCodexSessionFileHint,
  resolveCodexTranscriptRootHint,
} from './CodexHistoryPathResolver';
import {
  type CodexParsedTurn,
  codexRewindGeneration,
  deriveCodexSessionsRootFromSessionPath,
  findCodexSessionFileAsync,
  parseCodexSessionFileAsync,
  parseCodexSessionTurns,
  readCodexSessionModel,
  readCodexSessionRecords,
} from './CodexHistoryStore';
import { hydrateCodexSubagentHistory } from './CodexSubagentHistory';

/** Parsed transcript turns; a missing file has none, and other read failures reject. */
async function readSessionTurns(sessionFilePath: string, throughTurnId?: string): Promise<CodexParsedTurn[]> {
  return parseCodexSessionTurns(await readCodexSessionRecords(sessionFilePath) ?? [], throughTurnId);
}

async function readSessionModel(
  sessionFilePath: string | null,
  resumeAtTurnId?: string,
): Promise<string | null> {
  if (!sessionFilePath) return null;
  try {
    return await readCodexSessionModel(sessionFilePath, resumeAtTurnId);
  } catch {
    return null;
  }
}

export class CodexConversationHistoryService implements ProviderConversationHistoryService {
  private hydratedConversationPaths = new Map<string, string>();

  async readNativeHistoryRevision(
    conversation: Conversation,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    if (!pathContext || this.isPendingForkConversation(conversation)) return null;
    const state = getCodexState(conversation.providerState);
    const threadId = state.threadId ?? conversation.sessionId;
    if (!threadId && !state.sessionFilePath) return null;
    const deadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    const file = await resolveCodexSessionFileHint(state.sessionFilePath, threadId, pathContext, deadline);
    const fingerprint = async (candidate: string | null): Promise<string | null> => {
      if (!candidate) return null;
      try {
        const stats = await fs.stat(candidate);
        return stats.isFile() ? JSON.stringify([candidate, stats.size, stats.mtimeMs, stats.ctimeMs, stats.ino]) : null;
      } catch { return null; }
    };
    const current = await fingerprint(file);
    if (current) return current;
    const rolloutId = codexRewindGeneration(state.sessionFilePath) ?? threadId;
    if (!rolloutId) return null;
    const root = resolveCodexTranscriptRootHint(state.transcriptRootPath, pathContext);
    const roots = [...(root ? [root] : []), ...getCodexArchivedTranscriptRoots(pathContext, root ? [root] : [])];
    for (const candidateRoot of roots) {
      const remaining = Math.max(0, deadline - Date.now());
      if (!remaining) break;
      const found = await findCodexSessionFileAsync(rolloutId, candidateRoot, remaining);
      const revision = await fingerprint(found);
      if (revision) return revision;
    }
    return null;
  }

  hasConversationModelRecoverySource(conversation: Conversation): boolean {
    const state = getCodexState(conversation.providerState);
    return !!(
      state.threadId
      || conversation.sessionId
      || state.sessionFilePath
      || state.forkSource?.sessionId
      || state.forkSourceSessionFilePath
      || state.historySources?.length
    );
  }

  async recoverConversationModelSelection(
    conversation: Conversation,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    const state = getCodexState(conversation.providerState);
    if (!state.threadId && !conversation.sessionId && !state.sessionFilePath && !state.forkSource) {
      for (const source of [...(state.historySources ?? [])].reverse()) {
        const model = await this.recoverConversationModelSelection(
          this.projectHistorySource(conversation, source), _vaultPath, pathContext,
        );
        if (model) return model;
      }
      return null;
    }
    const isPendingFork = this.isPendingForkConversation(conversation);
    const threadId = isPendingFork
      ? state.forkSource!.sessionId
      : (state.threadId ?? conversation.sessionId);
    const persistedPath = isPendingFork
      ? state.forkSourceSessionFilePath
      : state.sessionFilePath;
    const transcriptRootPath = resolveCodexTranscriptRootHint(
      isPendingFork
        ? state.forkSourceTranscriptRootPath
          ?? deriveCodexSessionsRootFromSessionPath(persistedPath)
        : state.transcriptRootPath
          ?? deriveCodexSessionsRootFromSessionPath(persistedPath),
      pathContext,
    );
    const deadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    if (!isPendingFork && state.forkSource && state.threadId) {
      const sourceSessionFile = await this.resolveSourceSessionFile(
        state,
        pathContext,
        deadline,
      );
      if (
        !sourceSessionFile
        || !await readSessionModel(sourceSessionFile, state.forkSource.resumeAt)
      ) {
        return null;
      }
    }
    const resolvedPath = await resolveCodexSessionFileHint(
      persistedPath,
      threadId,
      pathContext,
      deadline,
    );
    const resumeAt = isPendingFork
      ? state.forkSource!.resumeAt
      : conversation.resumeAtMessageId;
    let model = await readSessionModel(resolvedPath, resumeAt);
    const rolloutId = codexRewindGeneration(persistedPath) ?? threadId;

    if (!model && rolloutId && transcriptRootPath) {
      const activePath = await findCodexSessionFileAsync(
        rolloutId, transcriptRootPath, Math.max(0, deadline - Date.now()),
      );
      if (activePath && activePath !== resolvedPath) model = await readSessionModel(activePath, resumeAt);
    }
    if (!model && rolloutId) {
      const archivedRoots = getCodexArchivedTranscriptRoots(
        pathContext,
        transcriptRootPath ? [transcriptRootPath] : [],
      );
      for (const archivedRoot of archivedRoots) {
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs === 0) break;
        const historicalPath = await findCodexSessionFileAsync(
          rolloutId,
          archivedRoot,
          remainingMs,
        );
        if (historicalPath && historicalPath !== resolvedPath) {
          model = await readSessionModel(historicalPath, resumeAt);
        }
        if (model) break;
      }
    }

    return model ? encodeCodexModelSelectionId(model) : null;
  }

  async hydrateConversationHistory(
    conversation: Conversation,
    _vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void> {
    const state = getCodexState(conversation.providerState);
    if (!state.historySources?.length) {
      return this.hydrateNativeHistory(conversation, pathContext);
    }

    const messages: ChatMessage[] = [];
    for (const [index, source] of state.historySources.entries()) {
      const historical = this.projectHistorySource(conversation, source);
      await this.hydrateNativeHistory(historical, pathContext);
      // Native replay IDs are file-local counters, so independent sessions
      // need separate namespaces when joined into one conversation.
      const namespace = source.sessionId ?? source.providerState.threadId ?? `history-${index}`;
      messages.push(...historical.messages.map(message => ({
        ...message, id: `${namespace}:${message.id}`,
      })));
    }
    const { historySources: _historySources, ...nativeState } = state;
    const current = { ...conversation, providerState: nativeState, messages: [] };
    await this.hydrateNativeHistory(current, pathContext);
    messages.push(...current.messages);
    if (messages.length > 0) {
      conversation.messages = messages;
    }
    conversation.providerState = { ...current.providerState, historySources: state.historySources };
  }

  private projectHistorySource(conversation: Conversation, source: CodexHistorySource): Conversation {
    return {
      ...conversation,
      sessionId: source.sessionId,
      providerState: { ...source.providerState },
      resumeAtMessageId: source.resumeAtMessageId,
      messages: [],
    };
  }

  private async hydrateNativeHistory(
    conversation: Conversation,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void> {
    const lookupDeadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    const state = getCodexState(conversation.providerState);
    const transcriptRootPath = resolveCodexTranscriptRootHint(
      state.transcriptRootPath ?? deriveCodexSessionsRootFromSessionPath(state.sessionFilePath),
      pathContext,
    );

    // Pending fork with existing in-memory messages: keep them as-is
    if (this.isPendingForkConversation(conversation) && conversation.messages.length > 0) {
      return;
    }

    // Pending fork without messages: hydrate from source transcript truncated at resumeAt
    if (this.isPendingForkConversation(conversation)) {
      const sourceSessionFile = await this.resolveSourceSessionFile(
        state,
        pathContext,
        lookupDeadline,
      );
      if (!sourceSessionFile) return;

      const resumeAt = state.forkSource!.resumeAt;
      const turns = await readSessionTurns(sourceSessionFile, resumeAt);
      const truncated = this.truncateTurnsAtCheckpoint(turns, resumeAt);
      if (!truncated) {
        this.hydratedConversationPaths.delete(conversation.id);
        return;
      }
      conversation.messages = truncated.flatMap(t => t.messages);
      await this.hydrateSubagents(conversation.messages, sourceSessionFile, state.forkSourceTranscriptRootPath, pathContext);
      return;
    }

    // Established fork: source prefix + fork-only turns
    if (state.forkSource && state.threadId && !codexRewindGeneration(state.sessionFilePath)) {
      const sourceSessionFile = await this.resolveSourceSessionFile(
        state,
        pathContext,
        lookupDeadline,
      );
      let forkSessionFile = await resolveCodexSessionFileHint(
        state.sessionFilePath,
        state.threadId,
        pathContext,
        lookupDeadline,
      ) ?? (state.threadId && transcriptRootPath
        ? await findCodexSessionFileAsync(
            state.threadId,
            transcriptRootPath,
            Math.max(0, lookupDeadline - Date.now()),
          )
        : null);

      if (forkSessionFile) {
        try {
          await fs.access(forkSessionFile);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          forkSessionFile = null;
        }
      }
      if (!forkSessionFile) {
        const roots = [
          ...(transcriptRootPath ? [transcriptRootPath] : []),
          ...getCodexArchivedTranscriptRoots(pathContext, transcriptRootPath ? [transcriptRootPath] : []),
        ];
        for (const root of roots) {
          forkSessionFile = await findCodexSessionFileAsync(
            state.threadId, root, Math.max(0, lookupDeadline - Date.now()),
          );
          if (forkSessionFile) break;
        }
      }

      if (sourceSessionFile && forkSessionFile) {
        const sourceRecords = await readCodexSessionRecords(sourceSessionFile) ?? [];
        const sourceTurns = parseCodexSessionTurns(sourceRecords);
        const forkTurns = await readSessionTurns(forkSessionFile);
        const resumeAt = state.forkSource.resumeAt;
        const sourcePrefix = this.truncateTurnsAtCheckpoint(parseCodexSessionTurns(sourceRecords, resumeAt), resumeAt);
        if (!sourcePrefix) {
          this.hydratedConversationPaths.delete(conversation.id);
          return;
        }
        const sourceTurnIds = new Set(sourceTurns.map(t => t.turnId).filter(Boolean));
        const forkOnlyTurns = forkTurns.filter(t => !t.turnId || !sourceTurnIds.has(t.turnId));

        const sourceMessages = sourcePrefix.flatMap(t => t.messages);
        const forkMessages = forkOnlyTurns.flatMap(t => t.messages);
        const messages = [...sourceMessages, ...forkMessages];

        if (messages.length === 0) {
          this.hydratedConversationPaths.delete(conversation.id);
          return;
        }

        await this.hydrateSubagents(sourceMessages, sourceSessionFile, state.forkSourceTranscriptRootPath, pathContext);
        await this.hydrateSubagents(forkMessages, forkSessionFile, transcriptRootPath, pathContext);
        conversation.messages = messages;
        this.hydratedConversationPaths.set(conversation.id, `fork::${state.threadId}`);
        this.markNativeConversationContextEstablished(conversation);
        return;
      }
    }

    // Normal hydration
    const threadId = state.threadId ?? conversation.sessionId ?? null;
    const generation = codexRewindGeneration(state.sessionFilePath);
    const rolloutId = generation ?? threadId;
    let sessionFilePath = await resolveCodexSessionFileHint(
      state.sessionFilePath,
      threadId,
      pathContext,
      lookupDeadline,
    ) ?? (rolloutId && transcriptRootPath
      ? await findCodexSessionFileAsync(
          rolloutId,
          transcriptRootPath,
          Math.max(0, lookupDeadline - Date.now()),
        )
      : null);
    if (sessionFilePath) {
      try {
        await fs.access(sessionFilePath);
      } catch {
        sessionFilePath = null;
      }
    }
    if (!sessionFilePath && rolloutId) {
      const roots = [
        ...(transcriptRootPath ? [transcriptRootPath] : []),
        ...getCodexArchivedTranscriptRoots(pathContext, transcriptRootPath ? [transcriptRootPath] : []),
      ];
      for (const root of roots) {
        sessionFilePath = await findCodexSessionFileAsync(
          rolloutId, root, Math.max(0, lookupDeadline - Date.now()),
        );
        if (sessionFilePath) break;
      }
    }
    const resolvedTranscriptRootPath = transcriptRootPath
      ?? deriveCodexSessionsRootFromSessionPath(sessionFilePath);

    if (!sessionFilePath) {
      this.hydratedConversationPaths.delete(conversation.id);
      return;
    }

    const hydrationKey = `${threadId ?? ''}::${sessionFilePath}`;
    if (
      conversation.messages.length > 0
      && this.hydratedConversationPaths.get(conversation.id) === hydrationKey
    ) {
      this.markNativeConversationContextEstablished(conversation);
      return;
    }

    if (sessionFilePath !== state.sessionFilePath) {
      conversation.providerState = {
        ...(conversation.providerState ?? {}),
        ...(threadId ? { threadId } : {}),
        sessionFilePath,
        ...(resolvedTranscriptRootPath ? { transcriptRootPath: resolvedTranscriptRootPath } : {}),
      };
    } else if (resolvedTranscriptRootPath && resolvedTranscriptRootPath !== state.transcriptRootPath) {
      conversation.providerState = {
        ...(conversation.providerState ?? {}),
        ...(threadId ? { threadId } : {}),
        transcriptRootPath: resolvedTranscriptRootPath,
      };
    }

    const sdkMessages = conversation.resumeAtMessageId
      ? (this.truncateTurnsAtCheckpoint(
          await readSessionTurns(sessionFilePath), conversation.resumeAtMessageId,
        ) ?? []).flatMap(turn => turn.messages)
      : await parseCodexSessionFileAsync(sessionFilePath);
    if (sdkMessages.length === 0 && !generation) {
      this.hydratedConversationPaths.delete(conversation.id);
      return;
    }

    await this.hydrateSubagents(sdkMessages, sessionFilePath, resolvedTranscriptRootPath, pathContext);
    conversation.messages = sdkMessages;
    this.hydratedConversationPaths.set(conversation.id, hydrationKey);
    if (sdkMessages.length > 0) this.markNativeConversationContextEstablished(conversation);
  }

  private async hydrateSubagents(
    messages: ChatMessage[],
    sessionFilePath: string,
    rootHint: string | null | undefined,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void> {
    const root = resolveCodexTranscriptRootHint(
      rootHint ?? deriveCodexSessionsRootFromSessionPath(sessionFilePath),
      pathContext,
    );
    await hydrateCodexSubagentHistory(messages, [
      ...(root ? [root] : []),
      ...getCodexArchivedTranscriptRoots(pathContext, root ? [root] : []),
    ], Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS);
  }

  resolveSessionIdForConversation(conversation: Conversation | null): string | null {
    if (!conversation) return null;
    const state = getCodexState(conversation.providerState);
    return state.threadId ?? conversation.sessionId ?? state.forkSource?.sessionId ?? null;
  }

  async resolveMissingConversationSession(
    conversation: Conversation,
    _vaultPath: string | null,
    missingProviderSessionId?: string,
  ): Promise<'delete' | 'reset' | 'preserve'> {
    const state = getCodexState(conversation.providerState);
    const currentSessionId = state.pendingForkTarget?.threadId
      ?? state.threadId
      ?? conversation.sessionId
      ?? null;
    const liveSessionIds = [
      state.pendingForkTarget?.threadId,
      state.threadId,
      conversation.sessionId,
    ]
      .filter((value): value is string => Boolean(value));
    if (
      !missingProviderSessionId
      || !currentSessionId
      || missingProviderSessionId !== currentSessionId
      || liveSessionIds.some(sessionId => sessionId !== currentSessionId)
    ) {
      return 'preserve';
    }

    const providerState = { ...(conversation.providerState ?? {}) };
    delete providerState.threadId;
    delete providerState.nativeConversationContextEstablished;
    delete providerState.pendingForkTarget;
    conversation.sessionId = null;
    conversation.providerState = Object.keys(providerState).length > 0
      ? providerState
      : undefined;
    this.hydratedConversationPaths.delete(conversation.id);
    return 'reset';
  }

  isPendingForkConversation(conversation: Conversation): boolean {
    const state = getCodexState(conversation.providerState);
    return !!state.forkSource && !state.threadId && !conversation.sessionId;
  }

  private markNativeConversationContextEstablished(
    conversation: Conversation,
  ): void {
    const state = getCodexState(conversation.providerState);
    if (state.nativeConversationContextEstablished !== false) return;
    conversation.providerState = {
      ...conversation.providerState,
      nativeConversationContextEstablished: true,
    };
  }

  async buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
    _vaultPath?: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<Record<string, unknown>> {
    const sourceState = getCodexState(sourceProviderState);
    const sourceTranscriptRootPath = sourceState.transcriptRootPath
      ?? deriveCodexSessionsRootFromSessionPath(sourceState.sessionFilePath);
    const providerState: CodexProviderState = {
      ...(sourceState.historySources ? { historySources: sourceState.historySources } : {}),
      forkSource: { sessionId: sourceSessionId, resumeAt },
      ...(
        sourceState.workspaceDependencyToolVersion !== undefined
          ? { workspaceDependencyToolVersion: sourceState.workspaceDependencyToolVersion }
          : {}
      ),
      ...(sourceState.sessionFilePath ? { forkSourceSessionFilePath: sourceState.sessionFilePath } : {}),
      ...(
        sourceTranscriptRootPath
          ? { forkSourceTranscriptRootPath: sourceTranscriptRootPath }
          : {}
      ),
    };
    const deadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS;
    let sourcePath = await this.resolveSourceSessionFile(providerState, pathContext, deadline);
    let turns = sourcePath ? await readSessionTurns(sourcePath) : [];
    if (turns.length === 0 && !codexRewindGeneration(sourceState.sessionFilePath)) {
      const trustedRoot = resolveCodexTranscriptRootHint(sourceTranscriptRootPath, pathContext);
      const roots = [
        ...(trustedRoot ? [trustedRoot] : []),
        ...getCodexArchivedTranscriptRoots(pathContext, trustedRoot ? [trustedRoot] : []),
      ];
      for (const root of roots) {
        const candidate = await findCodexSessionFileAsync(
          sourceSessionId,
          root,
          Math.max(0, deadline - Date.now()),
        );
        if (!candidate || candidate === sourcePath) continue;
        sourcePath = candidate;
        turns = await readSessionTurns(candidate);
        if (turns.length > 0) break;
      }
    }
    if (!sourcePath || !turns.some(turn => turn.turnId === resumeAt)) {
      throw new Error(
        `Fork checkpoint not found: ${resumeAt}. Reload the source conversation and choose an available checkpoint.`,
      );
    }
    providerState.forkSourceSessionFilePath = sourcePath;
    return providerState as Record<string, unknown>;
  }

  buildPersistedProviderState(
    conversation: Conversation,
  ): Record<string, unknown> | undefined {
    const entries = Object.entries(getCodexState(conversation.providerState))
      .filter(([, value]) => value !== undefined);
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  private async resolveSourceSessionFile(
    state: CodexProviderState,
    pathContext?: ProviderHistoryPathContext,
    lookupDeadline = Date.now() + CODEX_HISTORY_LOOKUP_TIMEOUT_MS,
  ): Promise<string | null> {
    if (!state.forkSource) return null;
    const sourceTranscriptRootPath = resolveCodexTranscriptRootHint(
      state.forkSourceTranscriptRootPath
        ?? deriveCodexSessionsRootFromSessionPath(state.forkSourceSessionFilePath),
      pathContext,
    );
    const resolved = await resolveCodexSessionFileHint(
      state.forkSourceSessionFilePath, state.forkSource.sessionId, pathContext, lookupDeadline,
    );
    if (resolved) {
      try {
        await access(resolved);
        return resolved;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return resolved;
      }
      const active = await resolveCodexSessionFileHint(
        undefined, codexRewindGeneration(state.forkSourceSessionFilePath) ?? state.forkSource.sessionId, pathContext, lookupDeadline,
      );
      if (active) return active;
    }
    const roots = [
      ...(sourceTranscriptRootPath ? [sourceTranscriptRootPath] : []),
      ...getCodexArchivedTranscriptRoots(pathContext, sourceTranscriptRootPath ? [sourceTranscriptRootPath] : []),
    ];
    for (const root of roots) {
      const remainingMs = Math.max(0, lookupDeadline - Date.now());
      if (remainingMs === 0) break;
      const candidate = await findCodexSessionFileAsync(codexRewindGeneration(state.forkSourceSessionFilePath) ?? state.forkSource.sessionId, root, remainingMs);
      if (candidate) return candidate;
    }
    return resolved;
  }

  private truncateTurnsAtCheckpoint(
    turns: CodexParsedTurn[],
    resumeAt: string,
  ): CodexParsedTurn[] | null {
    const checkpointIndex = turns.findIndex(turn => turn.turnId === resumeAt);
    if (checkpointIndex < 0) {
      return null;
    }

    return turns.slice(0, checkpointIndex + 1);
  }
}
