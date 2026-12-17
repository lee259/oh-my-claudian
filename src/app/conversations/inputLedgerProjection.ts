import {
  computeConversationInputDigest,
  CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
  type ConversationInputLedger,
  type ConversationInputRecord,
} from '../../core/bootstrap/ConversationInputLedgerStorage';
import { ProviderRegistry } from '../../core/providers/ProviderRegistry';
import { type ChatMessage, type Conversation, isCanonicalUserMessage } from '../../core/types';
import { extractUserDisplayContent } from '../../utils/context';

interface InputLedgerCorrelationResult {
  ledgerChanged: boolean;
  lastAcceptedInputAt: number | null;
}

export function correlateInputLedger(
  conversation: Conversation,
  ledger: ConversationInputLedger,
): InputLedgerCorrelationResult {
  const usedRecordIds = new Set<string>();
  const nativeUserIds = new Set(conversation.messages.flatMap(message =>
    isCanonicalUserMessage(message) && message.userMessageId ? [message.userMessageId] : []));
  const nativeAssistantIds = new Set(conversation.messages.flatMap(message =>
    message.role === 'assistant' && message.assistantMessageId ? [message.assistantMessageId] : []));
  let ledgerChanged = false;
  let lastAcceptedInputAt: number | null = null;
  let userTurnOrdinal = 0;
  for (
    let messageIndex = 0;
    messageIndex < conversation.messages.length;
    messageIndex += 1
  ) {
    const message = conversation.messages[messageIndex];
    if (!isCanonicalUserMessage(message)) continue;
    userTurnOrdinal += 1;

    let candidates: ConversationInputRecord[] = [];
    let matchedLossy = false;
    if (message.userMessageId) {
      candidates = ledger.records.filter(
        (record) =>
          record.providerUserMessageId === message.userMessageId
          && !usedRecordIds.has(record.id),
      );
      if (candidates.length > 1) {
        candidates = candidates.filter(record => record.userTurnOrdinal === userTurnOrdinal);
      }
    }
    if (candidates.length === 0) {
      const visibleText = message.displayContent
        ?? extractUserDisplayContent(message.content)
        ?? message.content;
      const digest = computeConversationInputDigest({
        visibleText,
        images: message.images ?? [],
      });
      candidates = ledger.records.filter(
        (record) =>
          record.userTurnOrdinal === userTurnOrdinal
          && record.contentDigest === digest
          && !usedRecordIds.has(record.id),
      );
    }
    if (candidates.length === 0) {
      const history = ProviderRegistry.getConversationHistoryService(conversation.providerId);
      if (history.matchesLossyUserInput) {
        candidates = ledger.records.filter(record => record.state === 'accepted'
          && record.userTurnOrdinal === userTurnOrdinal
          && (!record.providerUserMessageId || !nativeUserIds.has(record.providerUserMessageId))
          && !usedRecordIds.has(record.id)
          && history.matchesLossyUserInput!(message, record));
        matchedLossy = candidates.length === 1;
      }
    }
    if (candidates.length !== 1) continue;

    const record = candidates[0];
    usedRecordIds.add(record.id);
    if (
      message.userMessageId
      && record.providerUserMessageId !== message.userMessageId
    ) {
      record.providerUserMessageId = message.userMessageId;
      ledgerChanged = true;
    }
    if (!record.providerAssistantMessageId
      || (matchedLossy && !nativeAssistantIds.has(record.providerAssistantMessageId))) {
      const assistant = findAssistantForCanonicalUserTurn(
        conversation.messages,
        messageIndex,
      );
      if (assistant?.assistantMessageId) {
        record.providerAssistantMessageId = assistant.assistantMessageId;
        ledgerChanged = true;
      }
    }
    attachRecordToMessage(message, record);
    if (record.state === 'staged') {
      record.state = 'accepted';
      ledgerChanged = true;
    }
    lastAcceptedInputAt = lastAcceptedInputAt === null
      ? record.timestamp
      : Math.max(lastAcceptedInputAt, record.timestamp);
  }
  return { ledgerChanged, lastAcceptedInputAt };
}

export function attachRecordToInMemoryMessages(
  conversation: Conversation,
  record: ConversationInputRecord,
): void {
  const userIndex = conversation.messages.findIndex(
    (message) =>
      message.role === 'user'
      && (
        message.id === record.localMessageId
        || (
          record.providerUserMessageId !== undefined
          && message.userMessageId === record.providerUserMessageId
        )
      ),
  );
  if (userIndex === -1) return;
  const userMessage = conversation.messages[userIndex];
  attachRecordToMessage(userMessage, record);
  if (record.providerUserMessageId) {
    userMessage.userMessageId = record.providerUserMessageId;
  }
  if (record.providerAssistantMessageId) {
    const assistant = findAssistantForCanonicalUserTurn(
      conversation.messages,
      userIndex,
    );
    if (assistant) {
      assistant.assistantMessageId = record.providerAssistantMessageId;
    }
  }
}

function attachRecordToMessage(
  message: ChatMessage,
  record: ConversationInputRecord,
): void {
  message.displayContent = record.rawDisplayText;
  message.images = cloneJson(record.images);
  message.executionInput = {
    schemaVersion: CONVERSATION_INPUT_LEDGER_SCHEMA_VERSION,
    canonicalText: record.canonicalText,
    ...(record.context ? { context: cloneJson(record.context) } : {}),
  };
}

function findAssistantForCanonicalUserTurn(
  messages: readonly ChatMessage[],
  userIndex: number,
): ChatMessage | undefined {
  for (let index = userIndex + 1; index < messages.length; index += 1) {
    const message = messages[index];
    if (isCanonicalUserMessage(message)) return undefined;
    if (message.role === 'assistant') return message;
  }
  return undefined;
}

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
