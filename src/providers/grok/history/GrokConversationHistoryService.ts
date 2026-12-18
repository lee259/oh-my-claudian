import { getProviderAdditionalArguments } from '@/core/providers/ProviderAdditionalArguments';

import { mergePersistedProviderState } from '../../../core/providers/providerState';
import type {
  ProviderConversationHistoryService,
  ProviderHistoryPathContext,
} from '../../../core/providers/types';
import type { Conversation } from '../../../core/types';
import { computeGrokEnvironmentHash } from '../env/GrokSettingsReconciler';
import type { GrokExecutionNativeFactory } from '../execution/GrokExecutionBackend';
import { GrokExecutionNativeConnectionImpl } from '../execution/GrokExecutionNativeConnection';
import type { GrokSessionLeases } from '../execution/GrokSessionLeases';
import type { GrokCliBuildDetector } from '../runtime/GrokCliBuild';
import { GrokCliResolver } from '../runtime/GrokCliResolver';
import { buildGrokRuntimeEnv } from '../runtime/GrokRuntimeEnvironment';
import { projectGrokCliInputs } from '../settings';
import {
  buildPersistedGrokProviderState,
  parseGrokProviderState,
} from '../types';
import { readGrokAgentHostMetadata } from './GrokAgentHostStore';
import { resolveGrokSessionDirectory } from './GrokHistoryPathResolver';
import { loadGrokHistory, parseGrokReplayHistory } from './GrokHistoryStore';
import { getGrokReplayErrorCode, loadGrokReplay } from './GrokReplayReader';

const GROK_PROVIDER_STATE_KEYS = [
  'forkSource',
  'forkSourceSessionDirectory',
  'nativeBuild',
  'nativeConversationContextEstablished',
  'sessionDirectory',
] as const;

export class GrokConversationHistoryService implements ProviderConversationHistoryService {
  private readonly hydratedKeys = new Map<string, string>();
  private cliResolver?: GrokCliResolver;
  private readonly replayReads = new Map<string, Promise<Awaited<ReturnType<typeof loadGrokReplay>> | null>>();

  constructor(
    private readonly cliBuild?: Pick<GrokCliBuildDetector, 'detect'> & Partial<Pick<GrokCliBuildDetector, 'known'>>,
    private readonly getLeases?: () => GrokSessionLeases | undefined,
    private readonly nativeFactory: GrokExecutionNativeFactory = {
      create: options => new GrokExecutionNativeConnectionImpl(options),
    },
  ) {}

  async hydrateConversationHistory(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<void> {
    const state = parseGrokProviderState(conversation.providerState);
    const source = this.isPendingForkConversation(conversation) ? state.forkSource : undefined;
    const replaySessionId = source?.sessionId ?? conversation.sessionId;
    if (replaySessionId && vaultPath && pathContext && this.cliBuild) {
      const settings = pathContext.settings ?? {};
      const cli = this.resolveCli(settings);
      const build = await this.cliBuild.detect(cli, vaultPath, settings);
      if (build === null) {
        if (conversation.messages.length === 0) throw new Error('Could not identify the Grok Build CLI for history recovery.');
        return;
      }
      if (build === 'unified') {
        if (!source || conversation.messages.length === 0) {
          await this.hydrateUnified(conversation, replaySessionId, source?.resumeAt, cli, vaultPath, pathContext);
        }
        return;
      }
    }
    if (this.isPendingForkConversation(conversation)) {
      if (!pathContext) {
        this.hydratedKeys.delete(conversation.id);
        return;
      }
      const forkSource = state.forkSource!;
      const sourceSessionDirectory = resolveGrokSessionDirectory(
        state.forkSourceSessionDirectory,
        forkSource.sessionId,
        vaultPath,
        pathContext,
      );
      if (sourceSessionDirectory !== state.forkSourceSessionDirectory) {
        conversation.providerState = mergePersistedProviderState(
          conversation.providerState,
          GROK_PROVIDER_STATE_KEYS,
          buildPersistedGrokProviderState({
            ...state,
            forkSourceSessionDirectory: sourceSessionDirectory ?? undefined,
          }) as Record<string, unknown> | undefined,
        );
      }
      if (conversation.messages.length > 0) return;
      if (!sourceSessionDirectory) {
        this.hydratedKeys.delete(conversation.id);
        return;
      }
      const hydrationKey = `fork::${sourceSessionDirectory}::${forkSource.resumeAt}`;
      const parsed = await loadGrokHistory(
        sourceSessionDirectory,
        forkSource.sessionId,
        forkSource.resumeAt,
      );
      if (parsed.messages.length === 0) {
        this.hydratedKeys.delete(conversation.id);
        return;
      }
      conversation.messages = parsed.messages;
      this.hydratedKeys.set(conversation.id, hydrationKey);
      return;
    }

    const sessionId = conversation.sessionId;
    if (!sessionId || !pathContext) {
      this.hydratedKeys.delete(conversation.id);
      return;
    }
    const sessionDirectory = resolveGrokSessionDirectory(
      state.sessionDirectory,
      sessionId,
      vaultPath,
      pathContext,
    );
    if (sessionDirectory !== state.sessionDirectory) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        GROK_PROVIDER_STATE_KEYS,
        buildPersistedGrokProviderState({
          ...state,
          sessionDirectory: sessionDirectory ?? undefined,
        }) as Record<string, unknown> | undefined,
      );
    }
    if (!sessionDirectory) {
      this.hydratedKeys.delete(conversation.id);
      return;
    }

    const hydrationKey = `${sessionId}::${sessionDirectory}`;
    if (
      conversation.messages.length > 0
      && this.hydratedKeys.get(conversation.id) === hydrationKey
    ) {
      return;
    }
    const parsed = await loadGrokHistory(sessionDirectory, sessionId);
    if (parsed.messages.length === 0) {
      this.hydratedKeys.delete(conversation.id);
      return;
    }
    conversation.messages = parsed.messages;
    const hydratedState = parseGrokProviderState(conversation.providerState);
    if (hydratedState.nativeConversationContextEstablished === false) {
      conversation.providerState = mergePersistedProviderState(
        conversation.providerState,
        GROK_PROVIDER_STATE_KEYS,
        buildPersistedGrokProviderState({
          ...hydratedState,
          nativeConversationContextEstablished: true,
        }) as Record<string, unknown> | undefined,
      );
    }
    this.hydratedKeys.set(conversation.id, hydrationKey);
  }

  async readNativeHistoryRevision(
    conversation: Conversation,
    vaultPath: string | null,
    pathContext?: ProviderHistoryPathContext,
  ): Promise<string | null> {
    if (!conversation.sessionId || !pathContext || !vaultPath) return null;
    const settings = pathContext.settings ?? {};
    if (!this.cliBuild?.known) return null;
    const cli = this.resolveCli(settings);
    if (this.cliBuild?.known?.(cli, vaultPath, settings) !== 'unified') return null;
    return (await readGrokAgentHostMetadata(conversation.sessionId, pathContext))?.revision ?? null;
  }

  private resolveCli(settings: Record<string, unknown>): string {
    this.cliResolver ??= new GrokCliResolver();
    return this.cliResolver.resolveFromInputs(projectGrokCliInputs(settings)) ?? 'grok';
  }

  private async hydrateUnified(
    conversation: Conversation,
    sessionId: string,
    resumeAt: string | undefined,
    cli: string,
    vaultPath: string,
    context: ProviderHistoryPathContext,
  ): Promise<void> {
    const settings = context.settings ?? {};
    const key = JSON.stringify([sessionId, cli, vaultPath, computeGrokEnvironmentHash(settings)]);
    let read = this.replayReads.get(key);
    if (!read) {
      read = this.readUnified(sessionId, cli, vaultPath, settings);
      this.replayReads.set(key, read);
    }
    try {
      const result = await read;
      if (!result) return;
      if (!result.complete) throw new Error('Grok Build returned an incomplete history replay.');
      const parsed = parseGrokReplayHistory(sessionId, result.updates, resumeAt);
      if (parsed.messages.length > 0) {
        conversation.messages = parsed.messages;
        const state = parseGrokProviderState(conversation.providerState);
        if (conversation.sessionId && state.nativeConversationContextEstablished === false) {
          conversation.providerState = mergePersistedProviderState(
            conversation.providerState,
            GROK_PROVIDER_STATE_KEYS,
            buildPersistedGrokProviderState({
              ...state, nativeConversationContextEstablished: true,
            }) as Record<string, unknown> | undefined,
          );
        }
      }
    } catch (error) {
      if (conversation.messages.length === 0) throw error;
    } finally {
      if (this.replayReads.get(key) === read) this.replayReads.delete(key);
    }
  }

  private async readUnified(sessionId: string, cli: string, cwd: string, settings: Record<string, unknown>) {
    const native = this.nativeFactory.create({
      additionalArguments: getProviderAdditionalArguments(settings, 'grok'),
      command: cli, cwd, env: buildGrokRuntimeEnv(settings, cli),
      requestExtension: async () => null,
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      version: '0.0.0',
    });
    const load = () => loadGrokReplay(native, sessionId, cwd);
    let loaded = false;
    try {
      await native.initialize();
      try {
        const replay = await load();
        loaded = true;
        return replay;
      } catch (error) {
        if (getGrokReplayErrorCode(error) === 'held_by_other_process' && await this.getLeases?.()?.release(sessionId)) {
          const replay = await load();
          loaded = true;
          return replay;
        }
        throw error;
      }
    } catch (error) {
      if (getGrokReplayErrorCode(error) === 'FS_NOT_FOUND') return null;
      throw error;
    } finally {
      if (loaded) await native.closeSession?.(sessionId).catch(() => undefined);
      await native.shutdown().catch(() => undefined);
    }
  }

  resolveSessionIdForConversation(conversation: Conversation | null): string | null {
    const state = parseGrokProviderState(conversation?.providerState);
    return conversation?.sessionId ?? state.forkSource?.sessionId ?? null;
  }

  async resolveMissingConversationSession(
    conversation: Conversation,
    _vaultPath: string | null,
    missingProviderSessionId?: string,
  ): Promise<'delete' | 'reset' | 'preserve'> {
    if (
      !conversation.sessionId
      || !missingProviderSessionId
      || conversation.sessionId !== missingProviderSessionId
    ) {
      return 'preserve';
    }

    const providerState = { ...conversation.providerState };
    for (const key of GROK_PROVIDER_STATE_KEYS) delete providerState[key];
    conversation.sessionId = null;
    conversation.providerState = Object.keys(providerState).length > 0
      ? providerState
      : undefined;
    this.hydratedKeys.delete(conversation.id);
    return 'reset';
  }

  isPendingForkConversation(conversation: Conversation): boolean {
    const state = parseGrokProviderState(conversation.providerState);
    return Boolean(state.forkSource && !conversation.sessionId);
  }

  buildForkProviderState(
    sourceSessionId: string,
    resumeAt: string,
    sourceProviderState?: Record<string, unknown>,
  ): Record<string, unknown> {
    const sourceState = parseGrokProviderState(sourceProviderState);
    return (buildPersistedGrokProviderState({
      forkSource: { resumeAt, sessionId: sourceSessionId },
      ...(sourceState.sessionDirectory || sourceState.forkSourceSessionDirectory
        ? {
          forkSourceSessionDirectory: sourceState.sessionDirectory
            ?? sourceState.forkSourceSessionDirectory,
        }
        : {}),
    }) as Record<string, unknown> | undefined) ?? {};
  }

  buildPersistedProviderState(
    conversation: Conversation,
  ): Record<string, unknown> | undefined {
    return mergePersistedProviderState(
      conversation.providerState,
      GROK_PROVIDER_STATE_KEYS,
      buildPersistedGrokProviderState(
        parseGrokProviderState(conversation.providerState),
      ) as Record<string, unknown> | undefined,
    );
  }
}
