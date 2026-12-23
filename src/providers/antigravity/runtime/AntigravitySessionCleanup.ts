import { runProcessProbe } from '@/core/process/ProcessProbe';
import type { AcpSubprocessLaunchSpec } from '@/providers/acp';

/** agy takes about 0.1 s; a stuck one must not hold up shutdown. */
const CLEAN_TIMEOUT_MS = 5_000;

/**
 * Best effort: deletes a session and its subagents from the store `launch` selects. ACP has no session delete, so
 * this runs agy's own command, which keeps the transcript on disk. Pass one session at a time: agy 1.6.2 refuses the
 * whole request when it does not know one of the ids.
 */
export async function deleteAntigravitySession(launch: AcpSubprocessLaunchSpec, sessionId: string): Promise<void> {
  await runProcessProbe(
    { ...launch, args: ['conversations', 'clean', '--yes', sessionId] },
    CLEAN_TIMEOUT_MS,
  );
}
