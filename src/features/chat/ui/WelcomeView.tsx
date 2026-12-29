import { setIcon } from 'obsidian';

import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

import { ProviderRegistry } from '../../../core/providers/ProviderRegistry';
import type { ProviderCapabilities } from '../../../core/providers/types';
import type { ConversationMeta, ProviderId } from '../../../core/types';
import { t } from '../../../i18n/i18n';
import { createProviderIconSvg } from '../../../shared/icons';
import { IconButton } from '../../../shared/ui/IconButton';
import { ProjectLinks } from '../../../shared/ui/ProjectLinks';
import {
  ACTIVITIES, type Activity, activityIcons, activityLabels, type BackgroundAttentionSummary,
} from '../session-manager/SessionOrganization';
import { getFileBasename } from '../utils/activityFilePath';
import { formatActivity } from '../utils/formatActivity';

const WELCOME_BRAND_NAME = 'Oh My Claudian';

type WelcomeCapabilityKey = keyof Pick<
  ProviderCapabilities,
  | 'supportsPlanMode'
  | 'supportsRewind'
  | 'supportsFork'
  | 'supportsNativeHistory'
  | 'supportsProviderCommands'
  | 'supportsImageAttachments'
  | 'supportsMcpTools'
  | 'supportsTurnSteer'
  | 'supportsResponseThroughput'
>;

const WELCOME_CAPABILITIES: ReadonlyArray<{
  key: WelcomeCapabilityKey;
  label: 'settings.capabilityMatrix.rows.planMode'
    | 'settings.capabilityMatrix.rows.rewind'
    | 'settings.capabilityMatrix.rows.fork'
    | 'settings.capabilityMatrix.rows.nativeHistory'
    | 'settings.capabilityMatrix.rows.providerCommands'
    | 'settings.capabilityMatrix.rows.imageAttachments'
    | 'settings.capabilityMatrix.rows.mcpTools'
    | 'settings.capabilityMatrix.rows.turnSteer'
    | 'settings.capabilityMatrix.rows.responseThroughput';
}> = [
  { key: 'supportsPlanMode', label: 'settings.capabilityMatrix.rows.planMode' },
  { key: 'supportsRewind', label: 'settings.capabilityMatrix.rows.rewind' },
  { key: 'supportsFork', label: 'settings.capabilityMatrix.rows.fork' },
  { key: 'supportsNativeHistory', label: 'settings.capabilityMatrix.rows.nativeHistory' },
  { key: 'supportsProviderCommands', label: 'settings.capabilityMatrix.rows.providerCommands' },
  { key: 'supportsImageAttachments', label: 'settings.capabilityMatrix.rows.imageAttachments' },
  { key: 'supportsMcpTools', label: 'settings.capabilityMatrix.rows.mcpTools' },
  { key: 'supportsTurnSteer', label: 'settings.capabilityMatrix.rows.turnSteer' },
  { key: 'supportsResponseThroughput', label: 'settings.capabilityMatrix.rows.responseThroughput' },
];

export interface WelcomeProviderSummary {
  displayName: string;
  capabilities: ProviderCapabilities;
}

export interface WelcomeHomeOptions {
  getConversations: () => readonly ConversationMeta[];
  getConversationActivity?: (item: ConversationMeta) => Activity | undefined;
  hasTimedRequest?: () => boolean;
  getActivityCounts?: (items: ConversationMeta[]) => Record<Activity, number> | undefined;
  getBackgroundAttention?: (excludeConversationId?: string | null) => BackgroundAttentionSummary | undefined;
  onFilterHistory?: (activity: Activity) => void;
  getActiveNotePath?: () => string | null;
  isConversationRunning?: (conversationId: string) => boolean;
  onArchiveConversation?: (conversationId: string) => void;
  onStopConversation?: (conversationId: string) => void;
  onBack?: () => void;
  onOpenConversation?: (conversationId: string) => void;
  onHandoff?: () => void;
  onFind?: () => void;
  onOpenHistory?: () => void;
  onOpenSettings?: () => void;
  onNewConversation?: () => void;
  onRequestRenameConversation?: (conversationId: string, title: string) => void;
}

function mountLoadingIcon(element: HTMLSpanElement | null) {
  if (element) setIcon(element, 'loader-2');
}

function HomeConversationLoadingIndicator({ label, running }: { label: string; running: boolean }) {
  return (
    <span
      className={`claudian-home-conversation-loading${running ? ' claudian-home-conversation-loading--running' : ''}`}
      aria-label={label}
      role="img"
      ref={mountLoadingIcon}
    />
  );
}

function HomeConversationProviderIcon({ providerId }: { providerId: ProviderId }) {
  const icon = ProviderRegistry.getRegisteredProviderIds().includes(providerId)
    ? ProviderRegistry.getChatUIConfig(providerId).getProviderIcon?.()
    : null;
  if (!icon) return null;
  const name = ProviderRegistry.getProviderDisplayName(providerId);
  return (
    <span
      className="claudian-home-conversation-provider"
      role="img"
      aria-label={name}
      title={name}
      ref={element => {
        if (!element) return;
        element.replaceChildren();
        createProviderIconSvg(icon, { parent: element, dataProvider: providerId, width: 16, height: 16 });
      }}
    />
  );
}

function HomeConversationArchiveAction({
  conversationId,
  onArchive,
}: {
  conversationId: string;
  onArchive?: (conversationId: string) => void;
}) {
  return (
    <IconButton
      className="claudian-home-conversation-archive"
      icon="archive"
      label={t('chat.history.archive')}
      onClick={() => onArchive?.(conversationId)}
    />
  );
}

function CapabilitySummary({ providerSummary }: { providerSummary: WelcomeProviderSummary }) {
  const supported = WELCOME_CAPABILITIES
    .filter(({ key }) => providerSummary.capabilities[key])
    .map(({ label }) => t(label));
  const unsupported = WELCOME_CAPABILITIES
    .filter(({ key }) => !providerSummary.capabilities[key])
    .map(({ label }) => t(label));

  return (
    <div className="claudian-welcome-capability-summary">
      <div className="claudian-welcome-provider-name">{providerSummary.displayName}</div>
      <div className="claudian-welcome-capability-line claudian-welcome-capability-line--supported">
        {t('chat.welcome.availableCapabilities', { capabilities: supported.join(' · ') })}
      </div>
      {unsupported.length > 0 && (
        <div className="claudian-welcome-capability-line claudian-welcome-capability-line--unsupported">
          {t('chat.welcome.unavailableCapabilities', { capabilities: unsupported.join(' · ') })}
        </div>
      )}
    </div>
  );
}

function HomeConversationRow({
  conversation,
  options,
}: {
  conversation: ConversationMeta;
  options: WelcomeHomeOptions;
}) {
  const activity = options.getConversationActivity?.(conversation);
  const attention = activity === 'waiting' || activity === 'failed' ? t(activityLabels[activity]) : undefined;
  const hasRuntimeStatus = typeof options.isConversationRunning === 'function';
  const isLoading = hasRuntimeStatus
    ? options.isConversationRunning?.(conversation.id) === true
    : conversation.titleGenerationStatus === 'pending';

  return (
    <div
      key={conversation.id}
      className="claudian-home-conversation"
    >
      <button
        className="claudian-home-conversation-open"
        type="button"
        aria-label={[
          conversation.title,
          attention ?? (conversation.isUnread && t('chat.history.unread')),
          !attention && isLoading && t(hasRuntimeStatus ? 'chat.history.running' : 'chat.history.generatingTitle'),
        ].filter(Boolean).join(' · ')}
        onClick={(event) => {
          event.stopPropagation();
          options.onOpenConversation?.(conversation.id);
        }}
      >
        <HomeConversationProviderIcon providerId={conversation.providerId} />
        {!attention && conversation.isUnread && <span className="claudian-history-item-attention" aria-hidden="true">
          <ObsidianIcon icon="mail" />
        </span>}
        <span className="claudian-home-conversation-title">{conversation.title}</span>
        {(attention || !(isLoading && hasRuntimeStatus)) && (
          <span className="claudian-home-conversation-time" data-activity={activity}>
            {attention ?? formatActivity(conversation.lastActivityAt)}
          </span>
        )}
        {!attention && isLoading && (
          <HomeConversationLoadingIndicator
            running={hasRuntimeStatus}
            label={t(hasRuntimeStatus ? 'chat.history.running' : 'chat.history.generatingTitle')}
          />
        )}
      </button>
      {isLoading && hasRuntimeStatus && options.onStopConversation && (
        <IconButton
          className="claudian-home-conversation-archive claudian-home-conversation-stop"
          icon="square"
          label={t('chat.history.stop')}
          onClick={() => options.onStopConversation?.(conversation.id)}
        />
      )}
      {options.onArchiveConversation && !(isLoading && hasRuntimeStatus && options.onStopConversation) && (
        <HomeConversationArchiveAction
          conversationId={conversation.id}
          onArchive={options.onArchiveConversation}
        />
      )}
    </div>
  );
}

function HomeSurface({ greeting, options }: { greeting?: string; options: WelcomeHomeOptions }) {
  const conversations = [...options.getConversations()]
    .filter(conversation => !conversation.isArchived)
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt);

  const counts = options.getActivityCounts?.(conversations);
  const activeNotePath = options.getActiveNotePath?.() ?? null;
  const related = activeNotePath
    ? conversations.filter(conversation => conversation.currentNote === activeNotePath).slice(0, 2)
    : [];
  const relatedIds = new Set(related.map(conversation => conversation.id));
  const recent = conversations
    .filter(conversation => !relatedIds.has(conversation.id))
    .slice(0, related.length > 0 ? 2 : 3);

  return (
    <>
      <div className="claudian-home-recent">
        {counts && ACTIVITIES.some(key => counts[key]) && <div className="claudian-session-summary">
          {ACTIVITIES.map(key => counts[key] > 0 && <button key={key} type="button" data-activity={key}
            onClick={event => { event.stopPropagation(); options.onFilterHistory?.(key); }}>
            <ObsidianIcon icon={activityIcons[key]} />
            {t(activityLabels[key])} {counts[key]}
            {key === 'waiting' && options.hasTimedRequest?.() && ` · ${t('chat.timer.timed')}`}
          </button>)}
        </div>}
        {related.length > 0 && activeNotePath && (
          <div className="claudian-home-related" data-note-path={activeNotePath}>
            <div
              className="claudian-home-section-label"
              aria-label={activeNotePath}
              data-tooltip-position="top"
            >
              <span
                className="claudian-home-section-icon"
                aria-hidden="true"
                ref={element => {
                  if (element) setIcon(element, 'file-text');
                }}
              />
              <span className="claudian-home-section-name">{getFileBasename(activeNotePath)}</span>
            </div>
            {related.map(conversation => (
              <HomeConversationRow key={conversation.id} conversation={conversation} options={options} />
            ))}
            {recent.length > 0 && <div className="claudian-home-section-divider" aria-hidden="true" />}
          </div>
        )}
        {recent.map(conversation => (
          <HomeConversationRow key={conversation.id} conversation={conversation} options={options} />
        ))}
        <button
          className="claudian-home-all-conversations"
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            options.onOpenHistory?.();
          }}
        >
          {t('chat.home.viewAll', { count: conversations.length })}
        </button>
      </div>
      <div className="claudian-home-center">
        {greeting && <div className="claudian-home-greeting">{greeting}</div>}
        <ProjectLinks variant="welcome" />
      </div>
    </>
  );
}

export interface WelcomeViewProps {
  greeting?: string;
  providerSummary?: WelcomeProviderSummary;
  homeOptions?: WelcomeHomeOptions;
}

export function WelcomeView({ greeting, providerSummary, homeOptions }: WelcomeViewProps) {
  if (homeOptions) {
    return <HomeSurface greeting={greeting} options={homeOptions} />;
  }

  return (
    <>
      <div className="claudian-welcome-brand claudian-welcome-text">{WELCOME_BRAND_NAME}</div>
      {greeting && (
        <div className="claudian-welcome-greeting claudian-welcome-text">{greeting}</div>
      )}
      {providerSummary && <CapabilitySummary providerSummary={providerSummary} />}
      <ProjectLinks variant="welcome" />
    </>
  );
}
