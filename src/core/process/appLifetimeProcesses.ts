import type { ChildProcess } from 'node:child_process';

const liveProcesses = new Set<ChildProcess>();

export function endWithApp(child: ChildProcess): void {
  liveProcesses.add(child);
  const forget = () => { liveProcesses.delete(child); };
  child.once('exit', forget);
  child.once('close', forget);
}

export function terminateAppProcesses(): void {
  for (const child of liveProcesses) {
    liveProcesses.delete(child);
    try {
      child.kill('SIGTERM');
    } catch {
      // One failed signal must not prevent shutdown of other processes.
    }
  }
}
