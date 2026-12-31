import * as path from 'node:path';

import type { OmpProviderSettings } from '../settings';

export function buildOmpEnvironment(
  inheritedEnv: NodeJS.ProcessEnv,
  configuredEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const withoutPiEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^PI_/i.test(key)),
  );

  return {
    ...withoutPiEnvironment(inheritedEnv),
    ...withoutPiEnvironment(configuredEnv),
  };
}

export interface BuildOmpLaunchSpecParams {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  approvalMode?: OmpApprovalMode;
  additionalArguments?: readonly string[];
  modelSelector?: string;
  /** Stores native sessions here instead of the user's OMP session directory. */
  sessionDirectory?: string;
  settings: OmpProviderSettings;
}

export type OmpApprovalMode = 'always-ask' | 'write' | 'yolo';

export interface OmpLaunchSpec {
  args: string[];
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function buildOmpLaunchSpec(params: BuildOmpLaunchSpecParams): OmpLaunchSpec {
  const additionalArguments = [...(params.additionalArguments ?? [])];
  const terminatorIndex = additionalArguments.indexOf('--');
  const insertionIndex = terminatorIndex === -1 ? additionalArguments.length : terminatorIndex;
  const managedArguments = [
    ...(params.modelSelector ? ['--model', params.modelSelector] : []),
    ...(params.sessionDirectory ? ['--session-dir', params.sessionDirectory] : []),
    // Claudian owns opt-in titles. OMP 19.9.1+ otherwise sends an extra model request.
    '--no-title',
  ];
  return {
    args: [
      'acp', '--approval-mode', params.approvalMode ?? 'always-ask',
      ...additionalArguments.slice(0, insertionIndex),
      ...managedArguments,
      ...additionalArguments.slice(insertionIndex),
    ],
    command: params.command,
    cwd: params.cwd,
    env: withCommandDirectoryOnPath(params.command, params.env ?? process.env),
  };
}

function withCommandDirectoryOnPath(command: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const commandPath = command.trim();
  if (!path.isAbsolute(commandPath)) return env;

  const commandDirectory = path.dirname(commandPath);
  const existingPath = env.PATH ?? '';
  const entries = existingPath.split(path.delimiter).filter(Boolean);
  if (entries.includes(commandDirectory)) return env;
  return { ...env, PATH: [commandDirectory, ...entries].join(path.delimiter) };
}
