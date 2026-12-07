import { runProcessProbe } from '@/core/process/ProcessProbe';
import { computeGrokEnvironmentHash } from '@/providers/grok/env/GrokSettingsReconciler';

import { buildGrokRuntimeEnv } from './GrokRuntimeEnvironment';

export type GrokCliBuild = 'legacy' | 'unified';

export function parseGrokCliBuild(output: string): GrokCliBuild | null {
  const version = output.match(/^(?:grok|agent-host) ([12])\.\d+\.\d+\b.*$/mu);
  if (!version) return null;
  return version[1] === '2' || /\[unified\]\s*$/u.test(version[0]) ? 'unified' : 'legacy';
}

export class GrokCliBuildDetector {
  private lastResult?: { key: string; expiresAt: number; build: GrokCliBuild };
  private pending?: { key: string; result: Promise<GrokCliBuild | null> };

  constructor(private readonly probe = runProcessProbe) {}

  known(command: string, cwd: string, settings: Record<string, unknown>): GrokCliBuild | null {
    return this.lastResult?.key === grokBuildKey(command, cwd, settings) ? this.lastResult.build : null;
  }

  async detect(command: string, cwd: string, settings: Record<string, unknown>): Promise<GrokCliBuild | null> {
    const key = grokBuildKey(command, cwd, settings);
    if (this.lastResult?.key === key && this.lastResult.expiresAt > Date.now()) {
      return this.lastResult.build;
    }
    if (this.pending?.key === key) return this.pending.result;
    const result = this.probe({
      args: ['--version'], command, cwd, env: buildGrokRuntimeEnv(settings, command),
    }, 5_000).then(output => output === null ? null : parseGrokCliBuild(output));
    this.pending = { key, result };
    try {
      const build = await result;
      if (this.pending?.result === result) {
        this.lastResult = build ? { key, build, expiresAt: Date.now() + 30_000 } : undefined;
      }
      return build;
    } finally {
      if (this.pending?.result === result) this.pending = undefined;
    }
  }
}

function grokBuildKey(command: string, cwd: string, settings: Record<string, unknown>): string {
  return JSON.stringify([command, cwd, computeGrokEnvironmentHash(settings)]);
}
