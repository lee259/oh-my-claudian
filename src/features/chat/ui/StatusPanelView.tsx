import { useLayoutEffect, useRef } from 'preact/hooks';

import type { TodoItem } from '@/core/tools/todo';
import { getToolIcon } from '@/core/tools/toolIcons';
import { TOOL_TODO_WRITE } from '@/core/tools/toolNames';
import type { ToolActivityInfo } from '@/core/types';
import { t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

import type { OpenSubagentTranscriptDetail } from '../OpenSubagentTranscriptEvent';
import { getTodoDisplayText, getTodoStatusIcon } from '../rendering/todoUtils';

export interface PanelBashOutput {
  id: string;
  command: string;
  status: 'running' | 'completed' | 'error';
  output: string;
  exitCode?: number;
}

export interface StatusPanelViewProps {
  latestActivity: ToolActivityInfo | null;
  activityCount: number;
  canOpenSubagent: boolean;
  onOpenSubagentTranscript?: (detail: OpenSubagentTranscriptDetail) => void;
  bashOutputs: readonly PanelBashOutput[];
  isBashExpanded: boolean;
  bashEntryExpanded: ReadonlyMap<string, boolean>;
  bashScrollTick: number;
  onToggleBashSection: () => void;
  onToggleBashEntry: (id: string) => void;
  onCopyLatestBashOutput: (sourceEl: HTMLElement | null) => void;
  onClearBashOutputs: () => void;
  todos: readonly TodoItem[];
  isTodoExpanded: boolean;
  onToggleTodos: () => void;
}

function toTranscriptStatus(
  status: NonNullable<NonNullable<ToolActivityInfo['subagent']>['status']> | undefined,
): OpenSubagentTranscriptDetail['status'] {
  switch (status) {
    case 'completed': return 'completed';
    case 'error': return 'error';
    case 'orphaned': return 'orphaned';
    default: return 'running';
  }
}

function truncateDescription(description: string, maxLength = 60): string {
  if (description.length <= maxLength) return description;
  return `${description.substring(0, maxLength)}...`;
}

function isActivateKey(event: KeyboardEvent): boolean {
  return event.key === 'Enter' || event.key === ' ';
}

export function StatusPanelView({
  latestActivity,
  activityCount,
  canOpenSubagent,
  onOpenSubagentTranscript,
  bashOutputs,
  isBashExpanded,
  bashEntryExpanded,
  bashScrollTick,
  onToggleBashSection,
  onToggleBashEntry,
  onCopyLatestBashOutput,
  onClearBashOutputs,
  todos,
  isTodoExpanded,
  onToggleTodos,
}: StatusPanelViewProps) {
  const bashContentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = bashContentRef.current;
    if (el && isBashExpanded && bashScrollTick > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [bashScrollTick, isBashExpanded]);

  const hasActivity = latestActivity !== null && activityCount > 0;
  const hasBashOutputs = bashOutputs.length > 0;
  const hasTodos = todos.length > 0;
  const isVisible = hasActivity || hasBashOutputs || hasTodos;

  const latestBash = hasBashOutputs ? bashOutputs[bashOutputs.length - 1] : null;
  const completedTodos = todos.filter(item => item.status === 'completed').length;
  const totalTodos = todos.length;
  const currentTask = todos.find(item => item.status === 'in_progress');
  const todoPercent = totalTodos > 0 ? Math.min(100, Math.max(0, Math.round((completedTodos / totalTodos) * 100))) : 0;
  const todoAriaAction = isTodoExpanded ? 'Collapse' : 'Expand';

  const subagent = latestActivity?.kind === 'agent' ? latestActivity.subagent : undefined;
  const openableSubagent = Boolean(
    canOpenSubagent
    && onOpenSubagentTranscript
    && subagent?.agentId
    && subagent.taskToolId
    && subagent.description,
  );
  const activitySummary = latestActivity
    ? [latestActivity.name, latestActivity.summary].filter(Boolean).join(' · ')
    : '';
  const activityLabel = latestActivity
    ? [t('chat.bangBash.running'), latestActivity.name, latestActivity.summary].filter(Boolean).join(' · ')
    : '';

  const openTranscript = (): void => {
    if (!openableSubagent || !subagent?.agentId || !subagent.taskToolId || !subagent.description) return;
    onOpenSubagentTranscript?.({
      taskToolId: subagent.taskToolId,
      agentId: subagent.agentId,
      description: subagent.description,
      status: toTranscriptStatus(subagent.status),
    });
  };

  return (
    <div className={`claudian-status-panel${isVisible ? ' claudian-status-panel--visible' : ''}`}>
      <div
        className={`claudian-status-panel-activity${hasActivity ? '' : ' claudian-hidden'}`}
        role="status"
        aria-live="polite"
      >
        {hasActivity && latestActivity && (
          <div
            className={`claudian-status-panel-activity-row${openableSubagent ? ' claudian-status-panel-activity-row--openable' : ''}`}
            aria-label={openableSubagent ? `${activityLabel} · Open full conversation` : activityLabel}
            role={openableSubagent ? 'button' : undefined}
            tabIndex={openableSubagent ? 0 : undefined}
            onClick={openableSubagent ? openTranscript : undefined}
            onKeyDown={openableSubagent ? (event) => {
              if (!isActivateKey(event)) return;
              event.preventDefault();
              openTranscript();
            } : undefined}
          >
            <span className="claudian-status-panel-activity-icon" aria-hidden="true">
              <ObsidianIcon icon="loader-2" />
            </span>
            <span className="claudian-status-panel-activity-label">
              {activityCount > 1
                ? `${t('chat.bangBash.running')} (${activityCount})`
                : t('chat.bangBash.running')}
            </span>
            <span className="claudian-status-panel-activity-tool">{activitySummary}</span>
            {openableSubagent && (
              <span className="claudian-status-panel-activity-open" aria-hidden="true">
                <ObsidianIcon icon="external-link" />
              </span>
            )}
          </div>
        )}
      </div>

      <div className={`claudian-status-panel-bash${hasBashOutputs ? '' : ' claudian-hidden'}`}>
        <div
          className="claudian-tool-header claudian-status-panel-bash-header"
          tabIndex={0}
          role="button"
          aria-expanded={hasBashOutputs ? isBashExpanded : undefined}
          onClick={onToggleBashSection}
          onKeyDown={(event) => {
            if (!isActivateKey(event)) return;
            event.preventDefault();
            onToggleBashSection();
          }}
        >
          {hasBashOutputs && (
            <>
              <span className="claudian-tool-icon" aria-hidden="true">
                <ObsidianIcon icon="terminal" />
              </span>
              <span className="claudian-tool-label">
                {isBashExpanded
                  ? t('chat.bangBash.commandPanel')
                  : (latestBash ? truncateDescription(latestBash.command, 60) : t('chat.bangBash.commandPanel'))}
              </span>
              <span className={`claudian-tool-current${isBashExpanded ? '' : ' claudian-hidden'}`} />
              <span
                className={`claudian-tool-status${!isBashExpanded && latestBash ? ` status-${latestBash.status}` : ' claudian-hidden'}`}
                aria-label={!isBashExpanded && latestBash
                  ? t('chat.bangBash.statusLabel', { status: latestBash.status })
                  : undefined}
              >
                {!isBashExpanded && latestBash?.status === 'completed' && <ObsidianIcon icon="check" />}
                {!isBashExpanded && latestBash?.status === 'error' && <ObsidianIcon icon="x" />}
              </span>
              <span className="claudian-status-panel-bash-actions">
                <span
                  className="claudian-status-panel-bash-action claudian-status-panel-bash-action-copy"
                  role="button"
                  tabIndex={0}
                  aria-label={t('chat.bangBash.copyAriaLabel')}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCopyLatestBashOutput(bashContentRef.current);
                  }}
                  onKeyDown={(event) => {
                    if (!isActivateKey(event)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    onCopyLatestBashOutput(bashContentRef.current);
                  }}
                >
                  <ObsidianIcon icon="copy" />
                </span>
                <span
                  className="claudian-status-panel-bash-action claudian-status-panel-bash-action-clear"
                  role="button"
                  tabIndex={0}
                  aria-label={t('chat.bangBash.clearAriaLabel')}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClearBashOutputs();
                  }}
                  onKeyDown={(event) => {
                    if (!isActivateKey(event)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    onClearBashOutputs();
                  }}
                >
                  <ObsidianIcon icon="trash" />
                </span>
              </span>
            </>
          )}
        </div>

        <div
          ref={bashContentRef}
          className={`claudian-status-panel-bash-content${hasBashOutputs && isBashExpanded ? '' : ' claudian-hidden'}`}
        >
          {hasBashOutputs && isBashExpanded && bashOutputs.map((info) => {
            const isEntryExpanded = bashEntryExpanded.get(info.id) ?? true;
            const outputText = info.status === 'running' && !info.output
              ? t('chat.bangBash.running')
              : info.output;
            return (
              <div key={info.id} className="claudian-tool-call claudian-status-panel-bash-entry">
                <div
                  className="claudian-tool-header"
                  tabIndex={0}
                  role="button"
                  aria-expanded={isEntryExpanded}
                  aria-label={isEntryExpanded ? t('chat.bangBash.collapseOutput') : t('chat.bangBash.expandOutput')}
                  onClick={() => onToggleBashEntry(info.id)}
                  onKeyDown={(event) => {
                    if (!isActivateKey(event)) return;
                    event.preventDefault();
                    onToggleBashEntry(info.id);
                  }}
                >
                  <span className="claudian-tool-icon" aria-hidden="true">
                    <ObsidianIcon icon="dollar-sign" />
                  </span>
                  <span className="claudian-tool-label">
                    {t('chat.bangBash.commandLabel', { command: truncateDescription(info.command, 60) })}
                  </span>
                  <span
                    className={`claudian-tool-status status-${info.status}`}
                    aria-label={t('chat.bangBash.statusLabel', { status: info.status })}
                  >
                    {info.status === 'completed' && <ObsidianIcon icon="check" />}
                    {info.status === 'error' && <ObsidianIcon icon="x" />}
                  </span>
                </div>

                <div className={`claudian-tool-content${isEntryExpanded ? '' : ' claudian-hidden'}`}>
                  <div className="claudian-tool-result-row">
                    <span className="claudian-tool-result-text">{outputText}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className={`claudian-status-panel-todos${hasTodos ? '' : ' claudian-hidden'}`}>
        <div
          className="claudian-status-panel-header"
          tabIndex={0}
          role="button"
          aria-expanded={hasTodos ? isTodoExpanded : undefined}
          aria-label={hasTodos ? `${todoAriaAction} task list - ${completedTodos} of ${totalTodos} completed` : undefined}
          onClick={onToggleTodos}
          onKeyDown={(event) => {
            if (!isActivateKey(event)) return;
            event.preventDefault();
            onToggleTodos();
          }}
        >
          {hasTodos && (
            <>
              <ObsidianIcon className="claudian-status-panel-icon" icon={getToolIcon(TOOL_TODO_WRITE)} />
              <span className="claudian-status-panel-label">
                {t('chat.rendering.tasks', { completed: completedTodos, total: totalTodos })}
              </span>
              <span
                className={`claudian-status-panel-progress${completedTodos === totalTodos ? ' is-complete' : ''}`}
                aria-hidden="true"
              >
                <span className="claudian-status-panel-progress-fill" style={{ width: `${todoPercent}%` }} />
              </span>
              {!isTodoExpanded && completedTodos === totalTodos && (
                <ObsidianIcon className="claudian-status-panel-status status-completed" icon="check" />
              )}
              {!isTodoExpanded && currentTask && (
                <span className="claudian-status-panel-current">{currentTask.activeForm}</span>
              )}
            </>
          )}
        </div>

        <div
          className={`claudian-status-panel-content claudian-todo-list-container${hasTodos && isTodoExpanded ? '' : ' claudian-hidden'}`}
        >
          {hasTodos && todos.map((todo, index) => (
            <div key={`${index}:${todo.content}`} className={`claudian-todo-item claudian-todo-${todo.status}`}>
              <span className="claudian-todo-status-icon" aria-hidden="true">
                <ObsidianIcon icon={getTodoStatusIcon(todo.status)} />
              </span>
              <span className="claudian-todo-text">{getTodoDisplayText(todo)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
