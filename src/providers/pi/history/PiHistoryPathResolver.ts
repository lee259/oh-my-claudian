import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ProviderHistoryPathContext } from '../../../core/providers/types';
import { isPathWithinRoot } from '../../../core/storage/pathContainment';
import { findPiSessionFile, findPiSessionFileInRoot } from './PiHistoryStore';

function resolveLocalDirectory(value: string | undefined, home: string, cwd: string): string | null {
  let directory = value?.trim();
  if (!directory) return null;
  try {
    if (directory === '~') directory = home;
    else if (directory.startsWith('~/') || (process.platform === 'win32' && directory.startsWith('~\\'))) {
      directory = path.join(home, directory.slice(2));
    } else if (directory.startsWith('file://')) {
      directory = fileURLToPath(directory);
    }
    return path.resolve(cwd, directory);
  } catch {
    // Invalid native file URLs cannot establish a configured history root.
    return null;
  }
}

function readPackageConfigDirectory(packageFile: string): string {
  const pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as { piConfig?: { configDir?: unknown } };
  return typeof pkg.piConfig?.configDir === 'string' && pkg.piConfig.configDir ? pkg.piConfig.configDir : '.pi';
}

function getTrustedRoots(
  vaultPath: string | null,
  context: ProviderHistoryPathContext,
): string[] {
  const roots: string[] = [];
  const windows = (context.hostPlatform ?? process.platform) === 'win32';
  const home = (windows
    ? context.environment.USERPROFILE?.trim() || context.environment.HOME?.trim()
    : context.environment.HOME?.trim() || context.environment.USERPROFILE?.trim()) || os.homedir();
  const cwd = vaultPath ?? context.vaultPath ?? process.cwd();
  const configuredAgentDir = resolveLocalDirectory(context.environment.PI_CODING_AGENT_DIR, home, cwd);
  let configDir = '.pi';
  const packageDir = resolveLocalDirectory(context.environment.PI_PACKAGE_DIR, home, cwd);
  if (packageDir) {
    try { configDir = readPackageConfigDirectory(path.join(packageDir, 'package.json')); }
    catch { /* Unreadable package metadata cannot establish a custom history root. */ }
  }
  const defaultAgentDir = path.join(home, configDir, 'agent');
  // The session-directory variable, then `sessionDir` from project over user settings (Pi reads project settings
  // before project trust), then the agent store, which defaults to the home one.
  const configuredSessionDir = resolveLocalDirectory(
    context.environment.PI_CODING_AGENT_SESSION_DIR,
    home,
    cwd,
  );
  if (configuredSessionDir) {
    roots.push(configuredSessionDir);
  }
  const projectCwd = vaultPath ?? context.vaultPath;
  const settingsFiles = [
    ...(projectCwd ? [path.join(projectCwd, configDir, 'settings.json')] : []),
    path.join(configuredAgentDir ?? defaultAgentDir, 'settings.json'),
  ];
  for (const settingsFile of settingsFiles) {
    const sessionDir = resolveLocalDirectory(readSettingsSessionDir(settingsFile), home, cwd);
    if (sessionDir) roots.push(sessionDir);
  }
  roots.push(path.join(configuredAgentDir ?? defaultAgentDir, 'sessions'));
  // Stores Pi used before, for sessions that remain there.
  roots.push(path.join(defaultAgentDir, 'sessions'));
  if (vaultPath) {
    const vaultSessionRoot = path.join(vaultPath, '.pi', 'agent', 'sessions');
    if (isPathWithinRoot(vaultSessionRoot, vaultPath)) {
      roots.push(vaultSessionRoot);
    }
  }
  return [...new Set(roots)];
}

/** The `sessionDir` of a Pi settings file; a missing or unreadable file sets none. */
function readSettingsSessionDir(settingsFile: string): string | undefined {
  try {
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/u, '')) as { sessionDir?: unknown };
    return typeof settings.sessionDir === 'string' && settings.sessionDir.trim() ? settings.sessionDir : undefined;
  } catch {
    return undefined;
  }
}

function isLogicalSessionId(value: string | null | undefined): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && !isPiSessionPathReference(value);
}

export function isPiSessionPathReference(
  value: string | null | undefined,
): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && (
    trimmed.includes('/')
    || trimmed.includes('\\')
    || trimmed.endsWith('.jsonl')
  );
}

export function resolvePiSessionFileHint(
  persistedPath: string | null | undefined,
  logicalSessionId: string | null | undefined,
  vaultPath: string | null,
  context?: ProviderHistoryPathContext,
): string | null {
  if (!context) {
    const target = persistedPath ?? logicalSessionId;
    return target ? findPiSessionFile(target, vaultPath) : null;
  }

  const roots = getTrustedRoots(vaultPath, context);
  const pathReference = persistedPath?.trim()
    || (isPiSessionPathReference(logicalSessionId)
      ? logicalSessionId.trim()
      : null);
  const resolvedPathReference = pathReference
    ? path.resolve(vaultPath ?? process.cwd(), pathReference)
    : null;
  if (
    resolvedPathReference
    && roots.some(root => isPathWithinRoot(resolvedPathReference, root))
    && isFile(resolvedPathReference)
  ) {
    return resolvedPathReference;
  }
  if (!isLogicalSessionId(logicalSessionId)) {
    return null;
  }

  for (const root of roots) {
    const resolved = findPiSessionFileInRoot(logicalSessionId, root);
    if (resolved && isPathWithinRoot(resolved, root) && isFile(resolved)) {
      return resolved;
    }
  }
  return null;
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}
