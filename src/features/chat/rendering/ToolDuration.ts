import { TOOL_BASH } from '@/core/tools/toolNames';
import type { ToolCallInfo } from '@/core/types';
import { VisibilityGatedPoller } from '@/features/chat/controllers/VisibilityGatedPoller';
import { formatDurationMmSs } from '@/utils/date';

const LIVE_TICK_INTERVAL_MS = 1000;

function formatRecordedDuration(durationMs: number): string {
  if (durationMs > 0 && durationMs < 1) return '<1ms';
  const milliseconds = Math.round(durationMs);
  if (milliseconds < 1000) return `${milliseconds}ms`;
  return formatDurationMmSs(Math.floor(milliseconds / 1000));
}

/**
 * Displays settled timing on hover/expansion, and ticks elapsed seconds live
 * for running shell commands so long-running commands do not feel stalled.
 */
export function attachToolDuration(header: HTMLElement, tool: ToolCallInfo): (tool: ToolCallInfo) => void {
  const label = header.createSpan({ cls: 'claudian-tool-duration' });
  let poller: VisibilityGatedPoller | null = null;
  let activeStartedAt: number | null = null;

  const stopLiveTimer = () => {
    poller?.stop();
    poller = null;
    activeStartedAt = null;
    label.classList.remove('claudian-tool-duration--live');
    label.removeAttribute('role');
  };

  const renderElapsed = (startedAt: number) => {
    if (!header.isConnected) {
      stopLiveTimer();
      return;
    }
    const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    label.setText(seconds >= 1 ? formatDurationMmSs(seconds) : '');
  };

  const startLiveTimer = (startedAt: number) => {
    if (poller && activeStartedAt === startedAt) {
      renderElapsed(startedAt);
      return;
    }
    stopLiveTimer();
    const ownerDocument = header.ownerDocument;
    const ownerWindow = ownerDocument?.defaultView;
    if (!ownerDocument || !ownerWindow) return;
    activeStartedAt = startedAt;
    label.classList.add('claudian-tool-duration--live');
    label.setAttribute('role', 'timer');
    poller = new VisibilityGatedPoller({
      ownerDocument,
      ownerWindow,
      intervalMs: LIVE_TICK_INTERVAL_MS,
      poll: () => renderElapsed(startedAt),
    });
    renderElapsed(startedAt);
    poller.start();
  };

  const update = (current: ToolCallInfo) => {
    if (current.status === 'running') {
      if (current.name === TOOL_BASH && current.startedAt !== undefined && Number.isFinite(current.startedAt)) {
        startLiveTimer(current.startedAt);
        return;
      }
      stopLiveTimer();
      label.setText('');
      return;
    }
    stopLiveTimer();
    if (current.durationMs !== undefined && Number.isFinite(current.durationMs) && current.durationMs >= 0) {
      label.setText(formatRecordedDuration(current.durationMs));
      return;
    }
    if (current.startedAt === undefined || current.completedAt === undefined) {
      label.setText('');
      return;
    }
    const seconds = Math.max(0, Math.floor((current.completedAt - current.startedAt) / 1000));
    label.setText(formatDurationMmSs(seconds));
  };
  update(tool);
  return update;
}
