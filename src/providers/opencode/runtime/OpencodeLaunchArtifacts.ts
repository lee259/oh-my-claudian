import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { CLAUDIAN_STORAGE_PATH } from '../../../core/bootstrap/storagePaths';
import { OBSIDIAN_WORKSPACE_MCP_SERVER_NAME } from '../../../core/obsidian/ObsidianWorkspaceTool';
import {
  buildSystemPrompt,
  computeSystemPromptKey,
  type SystemPromptSettings,
} from '../../../core/prompt/mainAgent';
import { replaceFile } from '../../../utils/fileReplace';
import { expandHomePath } from '../../../utils/path';
import {
  OPENCODE_BUILD_MODE_ID,
  OPENCODE_PLAN_MODE_ID,
} from '../modes';
import { AUX_AGENT_IDS } from './OpencodeExecutionAgents';
import { resolveOpencodeDatabasePath } from './OpencodePaths';

export interface OpencodeLaunchArtifacts {
  webPolicyPreserved: boolean;
  configPath: string;
  configContent: string;
  databasePath: string | null;
  launchKey: string;
  systemPromptPath: string;
}

export interface OpencodeManagedAgentConfig {
  definition?: Record<string, unknown>;
  id: string;
}

export type OpencodeSystemPrompt =
  | {
      readonly kind: 'none';
    }
  | {
      readonly kind: 'default';
      readonly settings: SystemPromptSettings;
    }
  | {
      readonly kind: 'explicit';
      readonly key: string;
      readonly text: string;
    };

const DEFAULT_OPENCODE_MANAGED_AGENT_CONFIGS: readonly OpencodeManagedAgentConfig[] = [
  { id: OPENCODE_BUILD_MODE_ID },
  { id: OPENCODE_PLAN_MODE_ID },
];

export interface PrepareOpencodeLaunchArtifactsParams {
  artifactsSubdir?: string;
  defaultAgentId?: string;
  managedAgents?: readonly OpencodeManagedAgentConfig[];
  runtimeEnv: NodeJS.ProcessEnv;
  systemPrompt: OpencodeSystemPrompt;
  userName?: string;
  obsidianWorkspaceToolEndpoint?: string;
  workspaceRoot: string;
}

export async function prepareOpencodeLaunchArtifacts(
  params: PrepareOpencodeLaunchArtifactsParams,
): Promise<OpencodeLaunchArtifacts> {
  const artifactsDir = path.join(
    params.workspaceRoot,
    CLAUDIAN_STORAGE_PATH,
    params.artifactsSubdir ?? 'opencode',
  );
  let systemPromptPath = path.join(artifactsDir, 'system.md');
  const systemPrompt = resolveSystemPrompt(
    params.systemPrompt,
    Boolean(params.obsidianWorkspaceToolEndpoint),
  );
  const promptKey = resolveSystemPromptKey(params.systemPrompt);
  const baseConfig = await loadOpencodeBaseConfig(
    params.runtimeEnv.OPENCODE_CONFIG,
    params.workspaceRoot,
  );
  const databasePath = resolveOpencodeDatabasePath(params.runtimeEnv);

  await fs.mkdir(artifactsDir, { recursive: true });
  await ensureOpencodeDatabaseDirectory(databasePath);
  if (systemPrompt) {
    systemPromptPath = await publishArtifact(systemPromptPath, systemPrompt);
  }
  const configContent = `${JSON.stringify(
    buildOpencodeManagedConfig(
      baseConfig ?? {},
      systemPrompt ? systemPromptPath : undefined,
      params.userName
        ?? (params.systemPrompt.kind === 'default'
          ? params.systemPrompt.settings.userName
          : undefined),
      params.managedAgents,
      params.defaultAgentId,
      params.obsidianWorkspaceToolEndpoint,
    ),
    null,
    2,
  )}\n`;
  const configPath = await publishArtifact(path.join(artifactsDir, 'config.json'), configContent);

  return {
    // The native catalog cannot report a policy overwritten by our managed config.
    webPolicyPreserved: baseConfig !== null && !params.runtimeEnv.OPENCODE_CONFIG_CONTENT?.trim()
      && !params.runtimeEnv.OPENCODE_PERMISSION?.trim()
      && !(isPlainObject(baseConfig.agent) && AUX_AGENT_IDS.readonly in baseConfig.agent),
    configPath,
    configContent,
    databasePath,
    launchKey: [
      promptKey,
      configContent,
      databasePath ?? '',
      params.runtimeEnv.XDG_DATA_HOME ?? '',
    ].join('::'),
    systemPromptPath,
  };
}

function resolveSystemPrompt(
  systemPrompt: OpencodeSystemPrompt,
  obsidianWorkspaceToolEnabled: boolean,
): string {
  switch (systemPrompt.kind) {
    case 'none':
      return '';
    case 'explicit':
      return normalizeSystemPrompt(systemPrompt.text);
    case 'default':
      return normalizeSystemPrompt(buildSystemPrompt(systemPrompt.settings, {
        capabilities: { obsidianVaultTool: obsidianWorkspaceToolEnabled },
      }));
  }
}

function resolveSystemPromptKey(systemPrompt: OpencodeSystemPrompt): string {
  switch (systemPrompt.kind) {
    case 'none':
      return 'none';
    case 'explicit':
      return systemPrompt.key;
    case 'default':
      return computeSystemPromptKey(systemPrompt.settings);
  }
}

async function ensureOpencodeDatabaseDirectory(databasePath: string | null): Promise<void> {
  if (!databasePath || databasePath === ':memory:') {
    return;
  }

  await fs.mkdir(path.dirname(databasePath), { recursive: true });
}

export function buildOpencodeManagedConfig(
  baseConfig: Record<string, unknown>,
  systemPromptPath?: string,
  userName?: string,
  managedAgents: readonly OpencodeManagedAgentConfig[] = DEFAULT_OPENCODE_MANAGED_AGENT_CONFIGS,
  defaultAgentId?: string,
  obsidianWorkspaceToolEndpoint?: string,
): Record<string, unknown> {
  const config: Record<string, unknown> = {
    ...baseConfig,
    $schema: typeof baseConfig.$schema === 'string'
      ? baseConfig.$schema
      : 'https://opencode.ai/config.json',
  };
  const existingAgents = isPlainObject(baseConfig.agent)
    ? { ...baseConfig.agent }
    : {};
  const nextAgents: Record<string, unknown> = { ...existingAgents };
  const agentConfigs = managedAgents.length > 0
    ? managedAgents
    : DEFAULT_OPENCODE_MANAGED_AGENT_CONFIGS;

  for (const agentConfig of agentConfigs) {
    const existingAgentValue = existingAgents[agentConfig.id];
    const existingAgent = isPlainObject(existingAgentValue)
      ? { ...existingAgentValue }
      : {};
    nextAgents[agentConfig.id] = {
      ...existingAgent,
      ...(isPlainObject(agentConfig.definition) ? agentConfig.definition : {}),
      ...(systemPromptPath ? { prompt: `{file:${systemPromptPath}}` } : {}),
    };
  }

  config.agent = nextAgents;
  const trimmedDefaultAgentId = defaultAgentId?.trim();
  if (trimmedDefaultAgentId) {
    config.default_agent = trimmedDefaultAgentId;
  }

  const trimmedUserName = userName?.trim();
  if (trimmedUserName) {
    config.username = trimmedUserName;
  }

  if (obsidianWorkspaceToolEndpoint) {
    const existingMcp = isPlainObject(baseConfig.mcp) ? baseConfig.mcp : {};
    config.mcp = {
      ...existingMcp,
      [OBSIDIAN_WORKSPACE_MCP_SERVER_NAME]: {
        type: 'remote',
        url: obsidianWorkspaceToolEndpoint,
        enabled: true,
        headers: {
          Authorization: 'Bearer {env:CLAUDIAN_OBSIDIAN_TOOL_TOKEN}',
        },
      },
    };
  }

  return config;
}

// Windows may refuse to replace a file until a previous session closes its reader.
// Keep the old snapshot intact and return the actual path used by this launch.
async function publishArtifact(filePath: string, content: string): Promise<string> {
  const { dir, name, ext } = path.parse(filePath);
  for (let slot = 0; ; slot++) {
    const target = slot ? path.join(dir, `.${name}.claudian-${slot}${ext}`) : filePath;
    const busy = await writeIfChanged(target, content, slot > 0);
    if (!busy) return target;
    if (slot === 3) throw busy;
  }
}

async function writeIfChanged(filePath: string, content: string, alternate: boolean): Promise<NodeJS.ErrnoException | undefined> {
  const stat = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (stat) {
    if (alternate && (!stat.isFile() || stat.nlink !== 1)) {
      throw new Error('Unsafe linked OpenCode fallback artifact');
    }
    if (await fs.readFile(filePath, 'utf8') === content) return;
    // Preserve the existing write-through behavior for linked files.
    if (!stat.isFile() || stat.nlink !== 1) {
      await fs.writeFile(filePath, content, 'utf8');
      return;
    }
  }

  const temporary = path.join(path.dirname(filePath), `.claudian-${randomUUID()}.tmp`);
  const handle = await fs.open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      if (stat) await handle.chmod(stat.mode);
    } finally {
      await handle.close();
    }
    try {
      await replaceFile(temporary, filePath);
    } catch (error) {
      // A concurrent launch may already have published the exact same artifact.
      if (await fs.readFile(filePath, 'utf8').catch(() => undefined) === content) return;
      const failure = error as NodeJS.ErrnoException;
      if (stat && process.platform === 'win32'
        && (failure.code === 'EPERM' || failure.code === 'EBUSY' || failure.code === 'EACCES')) {
        return failure;
      }
      throw error;
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function loadOpencodeBaseConfig(
  configuredPath: string | undefined,
  workspaceRoot: string,
): Promise<Record<string, unknown> | null> {
  const trimmedPath = configuredPath?.trim();
  if (!trimmedPath) {
    return {};
  }

  const expandedPath = expandHomePath(trimmedPath);
  const resolvedPath = path.isAbsolute(expandedPath)
    ? expandedPath
    : path.resolve(workspaceRoot, expandedPath);

  try {
    const rawConfig = await fs.readFile(resolvedPath, 'utf8');
    const parsedConfig = JSON.parse(rawConfig) as unknown;
    return isPlainObject(parsedConfig) ? parsedConfig : null;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSystemPrompt(systemPrompt: string): string {
  return systemPrompt.endsWith('\n') ? systemPrompt : `${systemPrompt}\n`;
}
