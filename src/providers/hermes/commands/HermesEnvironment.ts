import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';

interface ContainerProbe {
  exists(path: string): boolean;
  read(path: string): Promise<string>;
}

export function matchesHermesPlatform(platforms: readonly string[], current: string, environment: NodeJS.ProcessEnv): boolean {
  if (!platforms.length) return true;
  const termux = !!environment.TERMUX_VERSION || !!environment.PREFIX?.includes('com.termux/files/usr');
  return platforms.some(value => {
    const name = value.toLowerCase().trim();
    const mapped = ({ macos: 'darwin', windows: 'win32' } as Record<string, string>)[name] ?? name;
    return !!mapped && (current.startsWith(mapped) || (termux && ['linux', 'android', 'termux'].includes(mapped)));
  });
}

/** Mirrors the container signals used by Hermes for environment-gated skills. */
export async function isHermesContainer(environment: NodeJS.ProcessEnv, probe: ContainerProbe = {
  exists: existsSync,
  read: path => fs.readFile(path, 'utf8'),
}): Promise<boolean> {
  if (probe.exists('/.dockerenv') || probe.exists('/run/.containerenv') || environment.KUBERNETES_SERVICE_HOST) return true;
  for (const [file, markers] of [
    ['/proc/1/cgroup', ['docker', 'podman', '/lxc/', 'kubepods', 'containerd', 'crio']],
    ['/proc/self/mountinfo', ['kubepods', 'containerd', 'crio']],
  ] as const) {
    try {
      const contents = await probe.read(file);
      if (markers.some(marker => contents.includes(marker))) return true;
    } catch { /* The host may not expose Linux proc files. */ }
  }
  return false;
}
