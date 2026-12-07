import { JsonRpcErrorResponse } from '@/core/rpc/JsonRpcTransport';

import type { AcpLoadSessionResponse, AcpSessionNotification } from '../../acp';
import type { GrokExecutionNativeConnection } from '../execution/GrokExecutionBackend';

export interface GrokSessionReplay {
  readonly complete: boolean;
  readonly response: AcpLoadSessionResponse;
  readonly updates: readonly AcpSessionNotification[];
}

/** Capture only replay notifications for the session this request is loading. */
export async function loadGrokReplay(
  native: GrokExecutionNativeConnection,
  sessionId: string,
  load: () => Promise<AcpLoadSessionResponse>,
): Promise<GrokSessionReplay> {
  const updates: AcpSessionNotification[] = [];
  const unsubscribe = native.onNotification(notification => {
    if (notification.sessionId === sessionId && notification._meta?.isReplay === true) {
      updates.push(notification);
    }
  });
  try {
    const response = await load();
    const quality = response._meta?.['x.ai/resumeQuality'];
    const complete = typeof quality === 'object' && quality !== null
      && 'replay_disposition' in quality && quality.replay_disposition === 'full';
    return { complete, response, updates };
  } finally {
    unsubscribe();
  }
}

export function getGrokReplayErrorCode(error: unknown): unknown {
  if (!(error instanceof JsonRpcErrorResponse) || !error.data || typeof error.data !== 'object') return undefined;
  return 'code' in error.data ? error.data.code : undefined;
}
