import type { WebGetAccess } from '@/core/obsidian/ObsidianWorkspaceToolBridge';

import type { readWebPage } from './SafeWebReader';

/** Discovery is session-scoped, but each URL is a single-use grant for one turn. */
export class WebGetSession implements WebGetAccess {
  private turn?: { controller: AbortController; signal: AbortSignal; urls: Set<string> };
  private disposed = false;

  constructor(private readonly read: typeof readWebPage, private readonly onDispose: () => void) {}

  beginTurn(instruction: string, signal: AbortSignal): void {
    this.endTurn();
    if (this.disposed || signal.aborted) return;
    const urls = new Set<string>();
    for (const token of instruction.split(/\s+/)) {
      const url = token.startsWith('<') && token.endsWith('>') ? token.slice(1, -1) : token;
      if (url.startsWith('https://') && url.length <= 2048) urls.add(url);
      if (urls.size === 3) break;
    }
    const controller = new AbortController();
    this.turn = { controller, signal: AbortSignal.any([signal, controller.signal]), urls };
  }

  /** Bind before the MCP transport starts reading an asynchronous request body. */
  captureRequest() {
    const turn = this.turn;
    return async (url: string, requestSignal: AbortSignal): Promise<string> => {
      if (!turn || turn !== this.turn || !turn.urls.delete(url)) throw new Error('URL not authorized.');
      const signal = AbortSignal.any([turn.signal, requestSignal]);
      signal.throwIfAborted();
      const text = await this.read(url, signal);
      signal.throwIfAborted();
      return text;
    };
  }

  endTurn(): void {
    this.turn?.controller.abort();
    this.turn = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.endTurn();
    this.onDispose();
  }
}
