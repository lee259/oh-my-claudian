import type { Ref } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';

import { VisibilityGatedPoller } from '@/features/chat/controllers/VisibilityGatedPoller';
import type { BackgroundTasksDisclosure } from '@/features/chat/ui/BackgroundTasksControl';
import { t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

import { useZenComposerLayout } from './useZenComposerLayout';
import type { ZenComposer, ZenPreview } from './ZenModeController';

interface ZenModePanelViewProps {
  activity: ZenPreview;
  composer?: ZenComposer;
  toolsOpen: boolean;
  onToggleTools: () => void;
  backgroundTasks: BackgroundTasksDisclosure | null;
  expanded: boolean;
  minimized: boolean;
  historyId: string;
  regionLabelId: string;
  conversationPickerId: string;
  conversationPickerOpen: boolean;
  surface: HTMLElement;
  surfaceId: string;
  disclosureRef: Ref<HTMLButtonElement>;
  taskRef: Ref<HTMLButtonElement>;
  resizerRef: Ref<HTMLButtonElement>;
  gripRef: Ref<HTMLButtonElement>;
  minimizeRef: Ref<HTMLButtonElement>;
  onToggleHistory: () => void;
  onToggleConversationPicker: (trigger: HTMLButtonElement) => void;
  onToggleBackgroundTasks: (trigger: HTMLButtonElement) => void;
  onToggleMinimized: () => void;
  onNewConversation?: () => void;
}

/** Owns Zen controls; the slot hosts the existing chat without reconciling its children. */
export function ZenModePanelView({
  activity, composer, toolsOpen, onToggleTools, backgroundTasks, expanded, minimized,
  historyId, regionLabelId, conversationPickerId, conversationPickerOpen, surface, surfaceId,
  disclosureRef, taskRef, resizerRef, gripRef, minimizeRef,
  onToggleHistory, onToggleConversationPicker, onToggleBackgroundTasks, onToggleMinimized,
  onNewConversation,
}: ZenModePanelViewProps) {
  const { stacked, bottom } = useZenComposerLayout(surface, minimized ? undefined : composer, toolsOpen);
  const hasHistory = activity.hasMessages || activity.requiresAction;
  const showHistory = expanded && hasHistory;
  const title = activity.title ?? (activity.text || t('chat.home.title'));
  const disclosureLabel = t(showHistory ? 'chat.zen.hideHistory' : 'chat.zen.showHistory');
  const status = activity.requiresAction ? t('chat.zen.actionRequired') : activity.working ? t('chat.zen.working') : '';
  const taskLabel = backgroundTasks
    ? t(backgroundTasks.finishedOnly ? 'chat.backgroundTasks.agents' : 'chat.backgroundTasks.count', { count: backgroundTasks.count })
    : '';
  const restoreStatus = status || taskLabel;
  const toggleLabel = t(minimized ? 'chat.zen.restore' : 'chat.zen.minimize');
  const toggleIcon = activity.requiresAction ? 'circle-alert' : activity.working ? 'loader-circle'
    : backgroundTasks ? 'list-todo' : 'messages-square';
  return (
    <>
      <span id={regionLabelId} className="claudian-sr-only">{t('chat.zen.regionLabel')}</span>
      <span id={`${historyId}-resize-label`} className="claudian-sr-only">{t('chat.timer.resize')}</span>
      <button type="button" ref={resizerRef} className="claudian-zen-resizer" hidden={minimized || !showHistory}
        role="slider" aria-orientation="vertical" aria-valuemin={80} aria-labelledby={`${historyId}-resize-label`}
        aria-controls={historyId} />
      <div className="claudian-zen-header"
        data-attention={activity.requiresAction}
        data-working={activity.working}
        data-background-tasks={!minimized && !!backgroundTasks}
        style={{ '--zen-input-bottom': bottom + 'px' }}>
        <button
          className="claudian-zen-conversation-picker"
          type="button"
          hidden={minimized}
          aria-controls={conversationPickerId}
          aria-expanded={conversationPickerOpen}
          aria-label={`${title} · ${t('chat.zen.switchConversation')}`}
          data-tooltip-position="top"
          onClick={event => {
            event.stopPropagation();
            onToggleConversationPicker(event.currentTarget);
          }}
        >
          <ObsidianIcon icon="history" />
        </button>
        {composer && !minimized && !activity.requiresAction && (
          <button type="button" className="claudian-zen-tools" aria-controls={surfaceId}
            aria-label={t('chat.followUp.more')} aria-expanded={toolsOpen}
            data-tooltip-position="top" onClick={onToggleTools}>
            <ObsidianIcon icon={toolsOpen ? 'x' : 'ellipsis'} />
          </button>
        )}
        {!minimized && status && (
          <span
            className="claudian-zen-status"
            role={showHistory ? 'img' : undefined}
            aria-label={showHistory ? status : undefined}
            data-tooltip-position={showHistory ? 'left' : undefined}
          >
            <ObsidianIcon icon={activity.requiresAction ? 'circle-alert' : 'loader-circle'} />
            {!showHistory && (activity.startedAt == null || activity.requiresAction
              ? <span className="claudian-zen-status-label">{status}</span>
              : <ZenElapsedTime startedAt={activity.startedAt} ownerDocument={surface.ownerDocument} />)}
          </span>
        )}
        {!minimized && backgroundTasks && (
          <button
            ref={taskRef}
            className="claudian-zen-status claudian-zen-background-tasks"
            type="button"
            aria-controls={backgroundTasks.id}
            aria-expanded={backgroundTasks.expanded}
            onClick={event => {
              event.stopPropagation();
              onToggleBackgroundTasks(event.currentTarget);
            }}
          >
            <ObsidianIcon icon="list-todo" />
            <span className="claudian-zen-status-label">{taskLabel}</span>
          </button>
        )}
        <button
          ref={disclosureRef}
          className="claudian-zen-disclosure"
          type="button"
          hidden={minimized || !hasHistory}
          disabled={activity.requiresAction}
          aria-controls={historyId}
          aria-expanded={showHistory}
          aria-label={disclosureLabel}
          aria-description={showHistory ? undefined : activity.text}
          data-failed={activity.failed || undefined}
          data-tooltip-position="top"
          onClick={onToggleHistory}
        >
          {!showHistory && <span className="claudian-zen-preview">{activity.text || title}</span>}
          <ObsidianIcon icon={showHistory ? 'chevron-down' : 'chevron-up'} />
        </button>
        {!minimized && hasHistory && !activity.requiresAction && onNewConversation && (
          <button
            className="claudian-zen-new-chat"
            type="button"
            aria-label={t('chat.header.newConversation')}
            data-tooltip-position="top"
            onClick={event => {
              event.stopPropagation();
              onNewConversation();
            }}
          >
            <ObsidianIcon icon="square-pen" />
          </button>
        )}
        <button
          ref={minimizeRef}
          className="claudian-zen-minimize"
          type="button"
          aria-controls={surfaceId}
          aria-expanded={!minimized}
          aria-label={minimized && restoreStatus ? `${toggleLabel}, ${restoreStatus}` : toggleLabel}
          data-tooltip-position="top"
          onClick={onToggleMinimized}
        >
          <ObsidianIcon icon={minimized ? toggleIcon : 'minimize-2'} />
        </button>
      </div>
      <ZenSurfaceSlot surface={surface} surfaceId={surfaceId} minimized={minimized}
        toolsOpen={toolsOpen} working={activity.working} stacked={stacked} attached={composer?.attached ?? false} />
      <button
        ref={gripRef}
        className="claudian-zen-grip"
        type="button"
        hidden={minimized}
        aria-label={t('chat.zen.move')}
        data-tooltip-position="top"
      >
        <span className="claudian-zen-grip-line" />
      </button>
    </>
  );
}

// The existing chat owns the editor, transcript and pending prompts for their entire lifetime.
function ZenSurfaceSlot({
  surface, surfaceId, minimized, toolsOpen, working, stacked, attached,
}: Pick<ZenModePanelViewProps, 'surface' | 'surfaceId' | 'minimized' | 'toolsOpen'> & {
  working: boolean;
  stacked: boolean;
  attached: boolean;
}) {
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    slot.current?.appendChild(surface);
  }, [surface]);
  return (
    <div id={surfaceId} className="claudian-zen-surface-slot" ref={slot} hidden={minimized}
      data-tools={toolsOpen} data-working={working} data-stacked={stacked} data-attached={attached} />
  );
}

function ZenElapsedTime({ startedAt, ownerDocument }: { startedAt: number; ownerDocument: Document }) {
  const [seconds, setSeconds] = useState(0);
  useLayoutEffect(() => {
    const ownerWindow = ownerDocument.defaultView;
    if (!ownerWindow) return;
    const update = () => setSeconds(Math.max(0, Math.floor((ownerWindow.performance.now() - startedAt) / 1_000)));
    const poller = new VisibilityGatedPoller({ ownerDocument, ownerWindow, intervalMs: 1_000, poll: update });
    update();
    poller.start();
    return () => poller.stop();
  }, [ownerDocument, startedAt]);
  const minutes = Math.floor(seconds / 60);
  return (
    <span className="claudian-zen-status-label" role="timer">
      {minutes > 0
        ? t('chat.completedWork.inProgressMinutes', { minutes, seconds: seconds % 60 })
        : t('chat.completedWork.inProgress', { seconds })}
    </span>
  );
}
