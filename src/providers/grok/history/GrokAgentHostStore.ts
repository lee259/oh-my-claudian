import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

import type { ProviderHistoryPathContext } from '@/core/providers/types';
import { isPathWithinRoot } from '@/core/storage/pathContainment';

import { getTrustedGrokSessionRoots } from './GrokHistoryPathResolver';

export async function readGrokAgentHostMetadata(sessionId: string, context: ProviderHistoryPathContext): Promise<{
  cwd?: string;
  revision?: string;
} | null> {
  if (!/^[\w.-]+$/u.test(sessionId) || sessionId === '.' || sessionId === '..') return null;
  const [legacyRoot] = getTrustedGrokSessionRoots(context);
  if (!legacyRoot) return null;
  const root = path.join(path.dirname(legacyRoot), 'agent-host', 'sessions');
  const metadata = path.join(root, sessionId, 'meta.json');
  if (!isPathWithinRoot(metadata, root)) return null;
  try {
    const raw = JSON.parse(await readFile(metadata, 'utf8')) as {
      latestRootBlobIdHex?: unknown;
      workspacePaths?: unknown;
    } | null;
    const cwd: unknown = Array.isArray(raw?.workspacePaths) ? raw.workspacePaths[0] : undefined;
    return {
      ...(typeof cwd === 'string' && path.isAbsolute(cwd) ? { cwd } : {}),
      ...(typeof raw?.latestRootBlobIdHex === 'string' && raw.latestRootBlobIdHex
        ? { revision: `agent-host:${raw.latestRootBlobIdHex}` } : {}),
    };
  } catch {
    return null;
  }
}
