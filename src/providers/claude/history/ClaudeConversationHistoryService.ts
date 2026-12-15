import { encodeProviderModelSelectionId } from '../../../core/providers/modelSelection';
import type {
  ProviderConversationHistoryService,
  ProviderConversationSessionAvailability,
  ProviderHistoryPathContext,
} from '../../../core/providers/types';
import { TOOL_SUBAGENT } from '../../../core/tools/toolNames';
import type {
  AsyncSubagentStatus,
  ChatMessage,
  Conversation,
  ForkSource,
  ImageAttachment,
  SubagentInfo,
  ToolCallInfo,
} from '../../../core/types';
import { mapWithConcurrency } from '../../../utils/concurrency';
import { extractHandbackResult } from '../normalization/claudeSubagentResult';
import { omitToolResultImageData } from '../sdk/toolResultContent';
import { isClaudeSubagentToolName } from '../subagentToolNames';
import {
  type ClaudeProviderState,
  type ClaudeSubagentOverlay,
  getClaudeConversationSessionIds,
  getClaudeState,
  isFullClaudeSubagent,
} from '../types/providerState';
import {
  encodeVaultPathForSDK,
  getSDKProjectsPath,
  getSDKSessionPath,
  getSDKSessionSignature,
  hasSubagentSidecar,
  loadSDKSessionMessages,
  loadSDKSessionModel,
  loadSubagentFinalResult,
  loadSubagentToolCalls,
  locateSDKSession,
  locateSDKSessions,
  readLegacyConversationSessionId,
  readSubagentToolUseIndex,
  recoverSDKSessionIdByTime,
} from './ClaudeHistoryStore';
import type { SDKSessionLocation } from './sdkSessionPaths';

function chooseRicherResult(sdkResult?: string, cachedResult?: string): string | undefined {
  const sdkText = typeof sdkResult === 'string' ? sdkResult.trim() : '';
  const cachedText = typeof cachedResult === 'string' ? cachedResult.trim() : '';

  if (sdkText.length === 0 && cachedText.length === 0) return undefined;
  if (sdkText.length === 0) return cachedResult;
  if (cachedText.length === 0) return sdkResult;

  return sdkText.length >= cachedText.length ? sdkResult : cachedResult;
}

function chooseRicherToolCalls(
  sdkToolCalls: ToolCallInfo[] = [],
  cachedToolCalls: ToolCallInfo[] = [],
): ToolCallInfo[] {
  if (sdkToolCalls.length >= cachedToolCalls.length) {
    return sdkToolCalls;
  }

  return cachedToolCalls;
}

function normalizeAsyncStatus(
  subagent: SubagentInfo | undefined,
  modeOverride?: SubagentInfo['mode'],
): AsyncSubagentStatus | undefined {
  if (!subagent) return undefined;

  const mode = modeOverride ?? subagent.mode;
  if (mode === 'sync') return undefined;
  if (mode === 'async') return subagent.asyncStatus ?? subagent.status;
  return subagent.asyncStatus;
}

function isTerminalAsyncStatus(status: AsyncSubagentStatus | undefined): boolean {
  return status === 'completed' || status === 'error' || status === 'orphaned';
}

function mergeSubagentInfo(
  taskToolCall: ToolCallInfo,
  cachedSubagent: SubagentInfo,
): SubagentInfo {
  const sdkSubagent = taskToolCall.subagent;
  const cachedAsyncStatus = normalizeAsyncStatus(cachedSubagent);
  if (!sdkSubagent) {
    return {
      ...cachedSubagent,
      description: cachedSubagent.description || (taskToolCall.input.description as string) || '',
      prompt: cachedSubagent.prompt || (taskToolCall.input.prompt as string | undefined),
      asyncStatus: cachedAsyncStatus,
      result: chooseRicherResult(taskToolCall.result, cachedSubagent.result),
    };
  }

  const sdkAsyncStatus = normalizeAsyncStatus(sdkSubagent);
  const sdkIsTerminal = isTerminalAsyncStatus(sdkAsyncStatus);
  const cachedIsTerminal = isTerminalAsyncStatus(cachedAsyncStatus);
  const sdkResult = taskToolCall.result ?? sdkSubagent.result;

  const preferred = (!sdkIsTerminal && cachedIsTerminal) ? cachedSubagent : sdkSubagent;

  const mergedMode = sdkSubagent.mode
    ?? cachedSubagent.mode
    ?? (taskToolCall.input?.run_in_background === true ? 'async' : undefined);
  const fallbackResult = chooseRicherResult(sdkResult, cachedSubagent.result);
  const mergedResult = preferred === cachedSubagent
    ? (cachedSubagent.result ?? fallbackResult)
    : fallbackResult;
  const mergedAsyncStatus = normalizeAsyncStatus(preferred, mergedMode);

  return {
    ...cachedSubagent,
    ...sdkSubagent,
    description: sdkSubagent.description || cachedSubagent.description,
    prompt: sdkSubagent.prompt || cachedSubagent.prompt,
    mode: mergedMode,
    status: preferred.status,
    asyncStatus: mergedAsyncStatus,
    result: mergedResult,
    toolCalls: chooseRicherToolCalls(sdkSubagent.toolCalls, cachedSubagent.toolCalls),
    agentId: sdkSubagent.agentId || cachedSubagent.agentId,
    outputToolId: sdkSubagent.outputToolId || cachedSubagent.outputToolId,
    startedAt: sdkSubagent.startedAt ?? cachedSubagent.startedAt,
    completedAt: sdkSubagent.completedAt ?? cachedSubagent.completedAt,
    isExpanded: sdkSubagent.isExpanded ?? cachedSubagent.isExpanded,
  };
}

function ensureTaskToolCall(
  msg: ChatMessage,
  subagentId: string,
  subagent: SubagentInfo,
): ToolCallInfo {
  msg.toolCalls = msg.toolCalls || [];
  let taskToolCall = msg.toolCalls.find(
    tc => tc.id === subagentId && isClaudeSubagentToolName(tc.name),
  );

  if (!taskToolCall) {
    taskToolCall = {
      id: subagentId,
      name: TOOL_SUBAGENT,
      input: {
        description: subagent.description,
        prompt: subagent.prompt || '',
        ...(subagent.mode === 'async' ? { run_in_background: true } : {}),
      },
      status: subagent.status,
      result: subagent.result,
      isExpanded: false,
      subagent,
    };
    msg.toolCalls.push(taskToolCall);
    return taskToolCall;
  }

  taskToolCall.name = TOOL_SUBAGENT;

  if (!taskToolCall.input.description) {
    taskToolCall.input.description = subagent.description;
  }
  if (!taskToolCall.input.prompt) {
    taskToolCall.input.prompt = subagent.prompt || '';
  }
  if (subagent.mode === 'async') {
    taskToolCall.input.run_in_background = true;
  }
  const mergedSubagent = mergeSubagentInfo(taskToolCall, subagent);
  taskToolCall.status = mergedSubagent.status;
  if (mergedSubagent.mode === 'async') {
    taskToolCall.input.run_in_background = true;
  }
  if (mergedSubagent.result !== undefined) {
    taskToolCall.result = mergedSubagent.result;
  }
  taskToolCall.subagent = mergedSubagent;
  return taskToolCall;
}

function hasImageData(image: ImageAttachment | undefined): boolean {
  return typeof image?.data === 'string' && image.data.length > 0;
}

function mergeImageAttachments(
  current: ImageAttachment[] | undefined,
  incoming: ImageAttachment[] | undefined,
): ImageAttachment[] | undefined {
  if (!incoming?.length) {
    return current;
  }
  if (!current?.length) {
    return incoming;
  }

  const merged = [...current];
  for (const [index, incomingImage] of incoming.entries()) {
    const currentImage = merged[index];
    if (!currentImage) {
      merged.push(incomingImage);
      continue;
    }

    if (!hasImageData(currentImage) && hasImageData(incomingImage)) {
      merged[index] = {
        ...currentImage,
        data: incomingImage.data,
        mediaType: incomingImage.mediaType,
        name: currentImage.name || incomingImage.name,
        size: incomingImage.size,
        source: currentImage.source ?? incomingImage.source,
      };
    }
  }

  return merged;
}

function mergeDuplicateMessage(target: ChatMessage, incoming: ChatMessage): void {
  target.images = mergeImageAttachments(target.images, incoming.images);
  for (const nativeTool of incoming.toolCalls ?? []) {
    if (!isClaudeSubagentToolName(nativeTool.name) || nativeTool.input.run_in_background === true
      || nativeTool.subagent?.mode === 'async' || nativeTool.result === undefined) continue;
    const cachedTool = target.toolCalls?.find(tool => tool.id === nativeTool.id);
    if (!cachedTool || cachedTool.input.run_in_background === true
      || cachedTool.subagent?.mode === 'async' || normalizeAsyncStatus(cachedTool.subagent) !== undefined) continue;
    const result = extractHandbackResult(nativeTool.result) ?? nativeTool.result;
    cachedTool.result = result;
    cachedTool.status = nativeTool.status;
    if (cachedTool.subagent) {
      cachedTool.subagent.result = result;
      cachedTool.subagent.status = nativeTool.status === 'error'
        ? 'error' : nativeTool.status === 'running' ? 'running' : 'completed';
    }
  }
}

function normalizeCachedSyncResults(messages: ChatMessage[]): void {
  for (const message of messages) {
    for (const tool of message.toolCalls ?? []) {
      if (!isClaudeSubagentToolName(tool.name) || tool.input.run_in_background === true
        || tool.subagent?.mode === 'async') continue;
      if (tool.result !== undefined) tool.result = extractHandbackResult(tool.result) ?? tool.result;
      if (tool.subagent?.result !== undefined) {
        tool.subagent.result = extractHandbackResult(tool.subagent.result) ?? tool.subagent.result;
      }
    }
  }
}

function dedupeMessages(messages: ChatMessage[]): ChatMessage[] {
  const byIdentity = new Map<string, ChatMessage>();
  const result: ChatMessage[] = [];

  for (const message of messages) {
    const identities = getMessageIdentities(message);
    const existing = identities
      .map(identity => byIdentity.get(identity))
      .find((candidate): candidate is ChatMessage => candidate !== undefined);
    if (existing) {
      mergeDuplicateMessage(existing, message);
      for (const identity of identities) {
        byIdentity.set(identity, existing);
      }
      continue;
    }

    for (const identity of identities) {
      byIdentity.set(identity, message);
    }
    result.push(message);
  }

  return result;
}

/**
 * Cached messages are the tab's live projection under Claudian-local ids. Complete native history
 * supersedes every cached message it reflects by id or native identity, and every unmatched one
 * before the last reflected message; later messages are the unconfirmed tail. A live task
 * notification that native never consumed keeps its place.
 */
function retainUnconfirmedCachedMessages(cached: ChatMessage[], native: ChatMessage[]): ChatMessage[] {
  const nativeIds = new Set(native.map(message => message.id));
  const byIdentity = new Map(native.flatMap(message => getMessageIdentities(message)
    .map(identity => [identity, message] as const)));
  const reflectedMessage = (message: ChatMessage): ChatMessage | undefined => getMessageIdentities(message)
    .map(identity => byIdentity.get(identity)).find(candidate => candidate !== undefined);
  const nativeNotifications = new Set(native.flatMap(message => (message.contentBlocks ?? [])
    .flatMap(block => block.type === 'task_notification' ? [block.content] : [])));
  const reflectsNative = (message: ChatMessage): boolean => reflectedMessage(message) !== undefined;
  const isUnconsumedNotification = (message: ChatMessage): boolean => !!message.contentBlocks?.length
    && message.contentBlocks.every(block => block.type === 'task_notification' && !nativeNotifications.has(block.content));
  let lastReflected = -1;
  cached.forEach((message, index) => {
    if (reflectsNative(message)) {
      lastReflected = index;
      const reflected = reflectedMessage(message);
      if (reflected) reflected.images = mergeImageAttachments(reflected.images, message.images);
    }
  });
  return cached.filter((message, index) => nativeIds.has(message.id)
    || (!reflectsNative(message) && (index > lastReflected || isUnconsumedNotification(message))));
}

/** Native transcript order wins; cached-only messages retain their surrounding anchors. */
function mergeHistoryMessages(cached: ChatMessage[], native: ChatMessage[]): ChatMessage[] {
  const byId = new Map(dedupeMessages([...cached, ...native]).map(message => [message.id, message]));
  const nativeIds = new Set(native.map(message => message.id));
  const nextAnchors = new Map<string, string>();
  let nextAnchor: string | undefined;
  for (const message of [...cached].reverse()) {
    if (nativeIds.has(message.id)) nextAnchor = message.id;
    else if (nextAnchor) nextAnchors.set(message.id, nextAnchor);
  }

  const emitted = new Set<string>();
  const result: ChatMessage[] = [];
  const append = (message: ChatMessage) => {
    if (emitted.has(message.id)) return;
    emitted.add(message.id);
    const merged = byId.get(message.id);
    if (merged) result.push(merged);
  };

  let cursor = 0;
  for (const message of native) {
    while (cursor < cached.length) {
      const candidate = cached[cursor];
      if (candidate.id === message.id) {
        cursor++;
        break;
      }
      if (emitted.has(candidate.id)) {
        cursor++;
        continue;
      }
      if (nativeIds.has(candidate.id)
        || (nextAnchors.get(candidate.id) !== message.id && candidate.timestamp > message.timestamp)) break;
      append(candidate);
      cursor++;
    }
    append(message);
  }
  for (; cursor < cached.length; cursor++) append(cached[cursor]);
  return result;
}

function getMessageIdentities(message: ChatMessage): string[] {
  return [
    `id:${message.id}`,
    ...(message.userMessageId ? [`user:${message.userMessageId}`] : []),
    ...(message.assistantMessageId ? [`assistant:${message.assistantMessageId}`] : []),
  ];
}

/** Expands persisted subagents; overlays carry only lifecycle state and merge onto native records. */
function expandCachedSubagents(
  subagentData: Record<string, SubagentInfo | ClaudeSubagentOverlay>,
): { subagents: Record<string, SubagentInfo>; overlayIds: Set<string> } {
  const overlayIds = new Set<string>();
  const subagents = Object.fromEntries(Object.entries(subagentData).map(([id, subagent]) => {
    if (isFullClaudeSubagent(subagent)) return [id, subagent];
    overlayIds.add(id);
    return [id, { description: '', isExpanded: false, toolCalls: [], ...subagent }];
  }));
  return { subagents, overlayIds };
}

/** Fills cached async subagents from their sidecars where native history lacks the content. */
async function enrichAsyncSubagents(
  subagentData: Record<string, SubagentInfo>,
  messages: ChatMessage[],
  vaultPath: string,
  sessionIds: string[],
  relocatedSessionPaths: Map<string, string>,
  pathContext?: ProviderHistoryPathContext,
): Promise<void> {
  const uniqueSessionIds = [...new Set(sessionIds)];
  if (uniqueSessionIds.length === 0) return;
  const nativeSubagents = new Map(messages.flatMap(message => message.toolCalls ?? [])
    .flatMap(toolCall => toolCall.subagent ? [[toolCall.id, toolCall.subagent] as const] : []));

  // Segments are searched in order; later segments load only if earlier ones have no sidecar.
  const findInSegments = async <T>(
    load: (sessionId: string) => Promise<T | null>,
  ): Promise<T | null> => {
    for (const sessionId of uniqueSessionIds) {
      const found = await load(sessionId);
      if (found !== null) return found;
    }
    return null;
  };

  await Promise.all(Object.values(subagentData).map(async (subagent) => {
    if (subagent.mode !== 'async' || !subagent.agentId) return;
    const agentId = subagent.agentId;
    const native = nativeSubagents.get(subagent.id);

    if (subagent.toolCalls.length === 0 && !native?.toolCalls.length) {
      const toolCalls = await findInSegments(async sessionId => {
        const loaded = await loadSubagentToolCalls(
          vaultPath, sessionId, agentId, relocatedSessionPaths.get(sessionId), pathContext,
        );
        return loaded.length > 0 ? loaded : null;
      });
      if (toolCalls) subagent.toolCalls = toolCalls.map(toolCall => ({ ...toolCall, input: { ...toolCall.input } }));
    }

    // A completion Claudian observed that never reached the transcript keeps its result in the sidecar.
    const cachedIsTerminal = isTerminalAsyncStatus(normalizeAsyncStatus(subagent));
    const nativeIsTerminal = isTerminalAsyncStatus(normalizeAsyncStatus(native));
    if (subagent.result === undefined && cachedIsTerminal && !nativeIsTerminal) {
      const result = await findInSegments(sessionId => loadSubagentFinalResult(
        vaultPath, sessionId, agentId, relocatedSessionPaths.get(sessionId), pathContext,
      ));
      if (result) subagent.result = result;
    }
  }));
}

function applySubagentData(
  messages: ChatMessage[],
  subagentData: Record<string, SubagentInfo>,
  overlayIds: ReadonlySet<string> = new Set(),
): void {
  const entries = Object.entries(subagentData);
  if (!entries.length) return;
  const indexById = new Map(entries.map(([id], index) => [id, index]));
  const attachedSubagentIds = new Set<string>();
  let anchor: ChatMessage | undefined;

  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    anchor = msg;

    // Either representation can be missing. Apply the union in the original cache order.
    const referencedAgents = new Set<number>();
    const toolIds = new Set<string>();
    for (const tool of msg.toolCalls ?? []) {
      const index = indexById.get(tool.id);
      if (index === undefined) continue;
      toolIds.add(tool.id);
      referencedAgents.add(index);
    }
    for (const block of msg.contentBlocks ?? []) {
      if (block.type !== 'subagent' && block.type !== 'tool_use') continue;
      const index = indexById.get(block.type === 'subagent' ? block.subagentId : block.toolId);
      if (index !== undefined) referencedAgents.add(index);
    }
    for (const index of [...referencedAgents].sort((a, b) => a - b)) {
      const [subagentId, subagent] = entries[index];
      const hasTaskToolCall = toolIds.has(subagentId);
      ensureTaskToolCall(msg, subagentId, subagent);

      if (!msg.contentBlocks) {
        msg.contentBlocks = [];
      }

      let hasNormalizedSubagentBlock = false;
      for (let i = 0; i < msg.contentBlocks.length; i++) {
        const block = msg.contentBlocks[i];
        if (block.type === 'tool_use' && block.toolId === subagentId) {
          msg.contentBlocks[i] = {
            type: 'subagent',
            subagentId,
            mode: subagent.mode,
          };
          hasNormalizedSubagentBlock = true;
        } else if (block.type === 'subagent' && block.subagentId === subagentId && !block.mode) {
          block.mode = subagent.mode;
          hasNormalizedSubagentBlock = true;
        } else if (block.type === 'subagent' && block.subagentId === subagentId) {
          hasNormalizedSubagentBlock = true;
        }
      }

      if (!hasNormalizedSubagentBlock && hasTaskToolCall) {
        msg.contentBlocks.push({
          type: 'subagent',
          subagentId,
          mode: subagent.mode,
        });
      }

      attachedSubagentIds.add(subagentId);
    }
  }

  for (const [subagentId, subagent] of entries) {
    // An overlay without its native tool call belongs to history this replay excludes.
    if (attachedSubagentIds.has(subagentId) || overlayIds.has(subagentId)) continue;

    if (!anchor) {
      anchor = {
        id: `subagent-recovery-${subagentId}`,
        role: 'assistant',
        content: '',
        timestamp: subagent.completedAt ?? subagent.startedAt ?? Date.now(),
        contentBlocks: [],
      };
      messages.push(anchor);
    }

    ensureTaskToolCall(anchor, subagentId, subagent);

    anchor.contentBlocks = anchor.contentBlocks || [];
    const hasSubagentBlock = anchor.contentBlocks.some(
      block => block.type === 'subagent' && block.subagentId === subagentId,
    );
    if (!hasSubagentBlock) {
      anchor.contentBlocks.push({
        type: 'subagent',
        subagentId,
        mode: subagent.mode,
      });
    }
  }
}

function buildPersistedSubagentData(messages: ChatMessage[]): Record<string, SubagentInfo> {
  const result: Record<string, SubagentInfo> = {};

  for (const msg of messages) {
    if (msg.role !== 'assistant' || !msg.toolCalls) continue;

    for (const toolCall of msg.toolCalls) {
      if (!isClaudeSubagentToolName(toolCall.name) || !toolCall.subagent) continue;
      result[toolCall.subagent.id] = toolCall.subagent;
    }
  }

  return result;
}

function stripResultImageData(result: string | undefined): string | undefined {
  if (!result?.includes('"image"')) return result;

  try {
    let changed = false;
    const content: unknown = JSON.parse(result, (key, value: unknown) => {
      const sanitized = omitToolResultImageData(key, value);
      if (sanitized !== value) changed = true;
      return sanitized;
    });
    return changed ? JSON.stringify(content) : result;
  } catch {
    return result;
  }
}

function stripSubagentImageData(subagent: SubagentInfo): SubagentInfo {
  // Metadata written before results omitted image payloads still carries them; repair on save.
  return {
    ...subagent,
    result: stripResultImageData(subagent.result),
    toolCalls: subagent.toolCalls.map(toolCall => ({
      ...toolCall,
      result: stripResultImageData(toolCall.result),
      ...(toolCall.subagent ? { subagent: stripSubagentImageData(toolCall.subagent) } : {}),
    })),
  };
}

/**
 * Persists only what native history cannot rebuild. A subagent whose sidecar exists is rebuilt from
 * its transcript tool call and sidecar on hydration; async runs keep the lifecycle state Claudian
 * observed, because the transcript can lack the completion notice.
 */
function buildPersistedSubagent(
  subagent: SubagentInfo | ClaudeSubagentOverlay,
  findNativeSidecar: (subagent: SubagentInfo) => string | null,
): SubagentInfo | ClaudeSubagentOverlay | null {
  if (!isFullClaudeSubagent(subagent)) return subagent;
  if (subagent.mode === undefined) return stripSubagentImageData(subagent);
  // A sync run without a terminal result has no transcript record to rebuild from.
  const agentId = subagent.mode === 'async' || subagent.status !== 'running' ? findNativeSidecar(subagent) : null;
  if (!agentId) return stripSubagentImageData(subagent);
  if (subagent.mode !== 'async') return null;
  const { id, mode, status, asyncStatus, result } = subagent;
  // A failure explanation arrives only in the completion notice, which the transcript may lack.
  const failed = status === 'error' || asyncStatus === 'error' || asyncStatus === 'orphaned';
  return {
    id, mode, agentId, status,
    ...(asyncStatus ? { asyncStatus } : {}),
    ...(failed && result !== undefined ? { result: stripResultImageData(result) } : {}),
  };
}

function sanitizeProviderState(
  providerState: ClaudeProviderState,
): Record<string, unknown> | undefined {
  const sanitizedEntries = Object.entries(providerState).filter(([, value]) => value !== undefined);
  if (sanitizedEntries.length === 0) {
    return undefined;
  }

  return Object.fromEntries(sanitizedEntries);
}

export class ClaudeConversationHistoryService implements ProviderConversationHistoryService {
  private hydratedConversationIds = new Set<string>();
  private liveSessionSignaturesByConversation = new Map<string, string>();
  private historyCacheKeysByConversation = new Map<string, string>();
  private pendingSessionLocationsByConversation = new Map<
    string,
    Map<string, SDKSessionLocation>
  >();
  private relocatedSessionPathsByConversation = new Map<string, Map<string, string>>();

  private getConversationSessionIds(conversation: Conversation): string[] {
    return getClaudeConversationSessionIds(conversation);
  }

  private synchronizeHistoryCache(
    conversation: Conversation,
    vaultPath: string,
    pathContext?: ProviderHistoryPathContext,
  ): void {
    const state = getClaudeState(conversation.providerState);
    const cacheKey = JSON.stringify([
      getSDKProjectsPath(pathContext),
      encodeVaultPathForSDK(vaultPath),
      this.getConversationSessionIds(conversation),
      conversation.resumeAtMessageId ?? null,
      state.forkSource?.resumeAt ?? null,
    ]);
    const previousKey = this.historyCacheKeysByConversation.get(conversation.id);
    if (previousKey !== undefined && previousKey !== cacheKey) {
      this.hydratedConversationIds.delete(conversation.id);
      this.liveSessionSignaturesByConversation.delete(conversation.id);
      this.pendingSessionLocationsByConversation.delete(conversation.id);
      this.relocatedSessionPathsByConversation.delete(conversation.id);
    }
    this.historyCacheKeysByConversation.set(conversation.id, cacheKey);
  }

  async getConversationSessionAvailability(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<ProviderConversationSessionAvailability> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (!vaultPath) {
      return 'unknown';
    }
    this.synchronizeHistoryCache(conversation, vaultPath, pathContext);
    if (!sessionId) return 'unknown';

    const location = await (pathContext
      ? locateSDKSession(vaultPath, sessionId, pathContext)
      : locateSDKSession(vaultPath, sessionId));
    this.pendingSessionLocationsByConversation.set(
      conversation.id,
      new Map([[sessionId, location]]),
    );
    if (location.availability === 'relocated' && location.sessionPath) {
      const relocatedSessionPaths = new Map(
        this.relocatedSessionPathsByConversation.get(conversation.id) ?? [],
      );
      relocatedSessionPaths.set(sessionId, location.sessionPath);
      this.relocatedSessionPathsByConversation.set(
        conversation.id,
        relocatedSessionPaths,
      );
    } else if (location.availability !== 'unknown') {
      const relocatedSessionPaths = new Map(
        this.relocatedSessionPathsByConversation.get(conversation.id) ?? [],
      );
      relocatedSessionPaths.delete(sessionId);
      if (relocatedSessionPaths.size > 0) {
        this.relocatedSessionPathsByConversation.set(
          conversation.id,
          relocatedSessionPaths,
        );
      } else {
        this.relocatedSessionPathsByConversation.delete(conversation.id);
      }
    }
    return location.availability;
  }

  async prepareRelocatedConversationSession(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<boolean> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (!vaultPath || !sessionId) {
      return false;
    }

    await this.hydrateConversationHistory(conversation, vaultPath, pathContext);
    if (!this.hydratedConversationIds.has(conversation.id)) {
      return false;
    }

    const state = { ...getClaudeState(conversation.providerState) };
    state.previousProviderSessionIds = [
      ...new Set([...(state.previousProviderSessionIds || []), sessionId]),
    ];
    delete state.providerSessionId;

    if (state.forkSource?.sessionId === sessionId) {
      conversation.resumeAtMessageId = state.forkSource.resumeAt;
      delete state.forkSource;
    }

    conversation.sessionId = null;
    conversation.providerState = sanitizeProviderState(state);
    return true;
  }

  async resolveMissingConversationSession(
    conversation: Conversation,
    vaultPath: string | null,
    missingProviderSessionId?: string,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<'delete' | 'reset' | 'preserve'> {
    const currentSessionId = this.resolveSessionIdForConversation(conversation);
    if (
      !vaultPath
      || !currentSessionId
      || (missingProviderSessionId
        && missingProviderSessionId.toLowerCase() !== currentSessionId.toLowerCase())
    ) {
      return 'preserve';
    }

    this.synchronizeHistoryCache(conversation, vaultPath, pathContext);

    const sessionIds = this.getConversationSessionIds(conversation);
    const locations = await (pathContext
      ? locateSDKSessions(vaultPath, sessionIds, pathContext)
      : locateSDKSessions(vaultPath, sessionIds));
    const preservedSessionIds = sessionIds.filter(
      sessionId => locations.get(sessionId)?.availability !== 'missing',
    );
    if (preservedSessionIds.length === 0) {
      this.pendingSessionLocationsByConversation.delete(conversation.id);
      this.relocatedSessionPathsByConversation.delete(conversation.id);
      this.hydratedConversationIds.delete(conversation.id);
      this.liveSessionSignaturesByConversation.delete(conversation.id);
      return 'delete';
    }

    const state = { ...getClaudeState(conversation.providerState) };
    state.previousProviderSessionIds = preservedSessionIds;
    delete state.providerSessionId;
    if (state.forkSource?.sessionId === currentSessionId) {
      conversation.resumeAtMessageId = state.forkSource.resumeAt;
      delete state.forkSource;
    }

    conversation.sessionId = null;
    conversation.providerState = sanitizeProviderState(state);
    this.pendingSessionLocationsByConversation.delete(conversation.id);
    this.hydratedConversationIds.delete(conversation.id);
    this.liveSessionSignaturesByConversation.delete(conversation.id);
    return 'reset';
  }

  isPendingForkConversation(conversation: Conversation): boolean {
    const state = getClaudeState(conversation.providerState);
    return !!state.forkSource
      && !state.providerSessionId
      && !conversation.sessionId;
  }

  resolveSessionIdForConversation(conversation: Conversation | null): string | null {
    if (!conversation) return null;
    const state = getClaudeState(conversation.providerState);
    return state.providerSessionId ?? conversation.sessionId ?? state.forkSource?.sessionId ?? null;
  }

  buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    _sourceProviderState?: Record<string, unknown>,
  ): Record<string, unknown> {
    const state: ClaudeProviderState = {
      forkSource: { sessionId: sourceSessionId, resumeAt } satisfies ForkSource,
    };
    return state as Record<string, unknown>;
  }

  buildPersistedProviderState(
    conversation: Conversation,
    options: {
      preserveProviderState?: boolean;
      getNativeHistory?: () => { vaultPath: string | null; pathContext?: ProviderHistoryPathContext };
    } = {},
  ): Record<string, unknown> | undefined {
    const providerState: ClaudeProviderState = {
      ...getClaudeState(conversation.providerState),
    };

    const subagentData = options.preserveProviderState
      ? providerState.subagentData ?? {}
      : buildPersistedSubagentData(conversation.messages);
    const nativeHistory = Object.keys(subagentData).length > 0 ? options.getNativeHistory?.() : undefined;
    const findNativeSidecar = this.createSidecarLookup(conversation, nativeHistory?.vaultPath, nativeHistory?.pathContext);
    const persistedSubagents = Object.fromEntries(Object.entries(subagentData).flatMap(([id, subagent]) => {
      const persisted = buildPersistedSubagent(subagent, findNativeSidecar);
      return persisted ? [[id, persisted]] : [];
    }));
    if (Object.keys(persistedSubagents).length > 0) {
      providerState.subagentData = persistedSubagents;
    } else {
      delete providerState.subagentData;
    }

    return sanitizeProviderState(providerState);
  }

  /**
   * Resolves the agent id whose native sidecar holds a subagent, searching the segments hydration
   * reads. Records saved before sync subagents kept their agent id resolve through the sidecar
   * index by spawning tool call id.
   */
  private createSidecarLookup(
    conversation: Conversation,
    vaultPath: string | null | undefined,
    pathContext: ProviderHistoryPathContext | undefined,
  ): (subagent: SubagentInfo) => string | null {
    if (!vaultPath) return () => null;
    const sessionIds = [...new Set(getClaudeConversationSessionIds(conversation))];
    let toolUseIndex: Map<string, string> | null = null;
    return (subagent) => {
      if (subagent.agentId) {
        const { agentId } = subagent;
        return sessionIds.some(sessionId => hasSubagentSidecar(vaultPath, sessionId, agentId, pathContext))
          ? agentId : null;
      }
      toolUseIndex ??= new Map(sessionIds.flatMap(sessionId => [
        ...readSubagentToolUseIndex(vaultPath, sessionId, pathContext),
      ]));
      return toolUseIndex.get(subagent.id) ?? null;
    };
  }

  async recoverConversationSessionReference(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<boolean> {
    if (!vaultPath || this.resolveSessionIdForConversation(conversation)) {
      return false;
    }

    const legacySessionId = await readLegacyConversationSessionId(
      vaultPath,
      conversation.id,
    );
    if (legacySessionId) {
      conversation.providerState = sanitizeProviderState({
        ...getClaudeState(conversation.providerState),
        previousProviderSessionIds: [legacySessionId],
      });
      return true;
    }

    const fingerprint = {
      createdAt: conversation.createdAt,
      lastActivityAt: conversation.lastActivityAt,
    };
    const recoveredSessionId = pathContext
      ? await recoverSDKSessionIdByTime(vaultPath, fingerprint, pathContext)
      : await recoverSDKSessionIdByTime(vaultPath, fingerprint);
    if (!recoveredSessionId) return false;

    conversation.sessionId = recoveredSessionId;
    conversation.providerState = sanitizeProviderState({
      ...getClaudeState(conversation.providerState),
      providerSessionId: recoveredSessionId,
    });
    return true;
  }

  async hydrateConversationHistory(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void> {
    if (!vaultPath) {
      return;
    }

    normalizeCachedSyncResults(conversation.messages);

    await this.recoverConversationSessionReference(conversation, vaultPath, pathContext);
    const allSessionIds = this.getConversationSessionIds(conversation);

    this.synchronizeHistoryCache(conversation, vaultPath, pathContext);
    const state = getClaudeState(conversation.providerState);
    const isPendingFork = this.isPendingForkConversation(conversation);

    if (allSessionIds.length === 0) {
      return;
    }

    let liveSessionSignature = await this.getLiveSessionSignature(
      conversation,
      vaultPath,
      isPendingFork,
      pathContext,
    );
    if (this.hydratedConversationIds.has(conversation.id)) {
      const previousSignature = this.liveSessionSignaturesByConversation.get(conversation.id);
      if (
        liveSessionSignature === null
        || previousSignature === undefined
        || liveSessionSignature === previousSignature
      ) {
        return;
      }
      this.hydratedConversationIds.delete(conversation.id);
    }

    const allSdkMessages: ChatMessage[] = [];
    let missingSessionCount = 0;
    let unknownSessionCount = 0;
    let errorCount = 0;
    let successCount = 0;
    let skippedLineCount = 0;
    const relocatedSessionPaths = new Map(
      this.relocatedSessionPathsByConversation.get(conversation.id) ?? [],
    );
    const cachedLocations = new Map(
      this.pendingSessionLocationsByConversation.get(conversation.id) ?? [],
    );
    this.pendingSessionLocationsByConversation.delete(conversation.id);
    const unresolvedSessionIds = allSessionIds.filter(
      id => !relocatedSessionPaths.has(id) && !cachedLocations.has(id),
    );
    const locatedSessions = await (pathContext
      ? locateSDKSessions(vaultPath, unresolvedSessionIds, pathContext)
      : locateSDKSessions(vaultPath, unresolvedSessionIds));
    const resolvedLocations = new Map([...cachedLocations, ...locatedSessions]);
    for (const [sessionId, location] of locatedSessions) {
      if (location.availability === 'relocated' && location.sessionPath) {
        relocatedSessionPaths.set(sessionId, location.sessionPath);
      }
    }
    if (relocatedSessionPaths.size > 0) {
      this.relocatedSessionPathsByConversation.set(conversation.id, relocatedSessionPaths);
    }
    if (liveSessionSignature === null) {
      liveSessionSignature = await this.getLiveSessionSignature(
        conversation,
        vaultPath,
        isPendingFork,
        pathContext,
      );
    }

    const resumableSessionId = isPendingFork
      ? state.forkSource!.sessionId
      : (state.providerSessionId ?? conversation.sessionId);
    const checkpointSessionId = resumableSessionId
      ?? (conversation.resumeAtMessageId ? allSessionIds[allSessionIds.length - 1] : null);

    const loadedSessions = await mapWithConcurrency(allSessionIds, async sessionId => {
      const relocatedSessionPath = relocatedSessionPaths.get(sessionId);
      const location = relocatedSessionPath
        ? { availability: 'relocated' as const, sessionPath: relocatedSessionPath }
        : resolvedLocations.get(sessionId) ?? { availability: 'unknown' as const };
      if (!location.sessionPath) {
        if (location.availability === 'missing') {
          missingSessionCount++;
        } else {
          unknownSessionCount++;
        }
          return null;
      }

      const isCheckpointSession = sessionId === checkpointSessionId;
      const truncateAt = isCheckpointSession
        ? (isPendingFork ? state.forkSource!.resumeAt : conversation.resumeAtMessageId)
        : undefined;
      const sessionPathOverride = relocatedSessionPaths.get(sessionId);
      const result = isPendingFork && isCheckpointSession
        ? await loadSDKSessionMessages(vaultPath, sessionId, truncateAt, sessionPathOverride, pathContext, 'exact')
        : pathContext
        ? await loadSDKSessionMessages(
          vaultPath,
          sessionId,
          truncateAt,
          sessionPathOverride,
          pathContext,
        )
        : sessionPathOverride
          ? await loadSDKSessionMessages(vaultPath, sessionId, truncateAt, sessionPathOverride)
          : await loadSDKSessionMessages(vaultPath, sessionId, truncateAt);

      return result;
    }, 4);
    for (const result of loadedSessions) {
      if (!result) continue;
      if (result.error) {
        errorCount++;
        continue;
      }

      successCount++;
      skippedLineCount += result.skippedLines;
      allSdkMessages.push(...result.messages);
    }

    const allSessionsMissing = missingSessionCount === allSessionIds.length;
    if (successCount === 0 || allSessionsMissing) {
      return;
    }

    const filteredSdkMessages = allSdkMessages.filter(msg => !msg.isRebuiltContext);

    const complete = errorCount === 0 && unknownSessionCount === 0
      && missingSessionCount === 0 && skippedLineCount === 0;
    const cached = complete
      ? retainUnconfirmedCachedMessages(conversation.messages, filteredSdkMessages)
      : conversation.messages;
    const merged = mergeHistoryMessages(cached, filteredSdkMessages);

    if (state.subagentData) {
      const { subagents, overlayIds } = expandCachedSubagents(state.subagentData);
      await enrichAsyncSubagents(
        subagents,
        merged,
        vaultPath,
        allSessionIds,
        relocatedSessionPaths,
        pathContext,
      );
      applySubagentData(merged, subagents, overlayIds);
    }

    conversation.messages = merged;
    if (complete) {
      this.hydratedConversationIds.add(conversation.id);
      if (liveSessionSignature !== null) {
        this.liveSessionSignaturesByConversation.set(conversation.id, liveSessionSignature);
      }
    }
  }

  private async getLiveSessionSignature(
    conversation: Conversation,
    vaultPath: string,
    isPendingFork: boolean,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    const state = getClaudeState(conversation.providerState);
    const sessionId = isPendingFork
      ? state.forkSource?.sessionId
      : (state.providerSessionId ?? conversation.sessionId);
    if (!sessionId) return null;

    const sessionPath = this.relocatedSessionPathsByConversation
      .get(conversation.id)
      ?.get(sessionId)
      ?? (() => {
        try {
          return getSDKSessionPath(vaultPath, sessionId, pathContext);
        } catch {
          return null;
        }
      })();
    return sessionPath ? getSDKSessionSignature(sessionPath) : null;
  }

  hasConversationModelRecoverySource(conversation: Conversation): boolean {
    return getClaudeConversationSessionIds(conversation).length > 0;
  }

  async recoverConversationModelSelection(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    if (!vaultPath) return null;

    const state = getClaudeState(conversation.providerState);
    const sessionIds = getClaudeConversationSessionIds(conversation);
    const latestSessionId = sessionIds.at(-1);
    if (latestSessionId === undefined) return null;

    const isPendingFork = this.isPendingForkConversation(conversation);
    const checkpointSessionId = isPendingFork
      ? state.forkSource!.sessionId
      : state.providerSessionId ?? conversation.sessionId ?? latestSessionId;
    const checkpointIndex = sessionIds.indexOf(checkpointSessionId);
    if (checkpointIndex < 0) return null;

    // Recovery requires a model from the checkpoint segment. Only newer segments can supersede it.
    const recoverySessionIds = sessionIds.slice(checkpointIndex);
    const locations = await (pathContext
      ? locateSDKSessions(vaultPath, recoverySessionIds, pathContext)
      : locateSDKSessions(vaultPath, recoverySessionIds));
    let model: string | null = null;

    for (const sessionId of recoverySessionIds) {
      const location = locations.get(sessionId);
      const resumeAt = sessionId === checkpointSessionId
        ? (isPendingFork ? state.forkSource!.resumeAt : conversation.resumeAtMessageId)
        : undefined;
      const recovered = await loadSDKSessionModel(
        vaultPath,
        sessionId,
        resumeAt,
        location?.sessionPath,
        pathContext,
        ...(isPendingFork && sessionId === checkpointSessionId ? ['exact' as const] : []),
      );
      if (sessionId === checkpointSessionId && !recovered) return null;
      if (recovered) model = recovered;
    }

    return model ? encodeProviderModelSelectionId('claude', model) : null;
  }
}
