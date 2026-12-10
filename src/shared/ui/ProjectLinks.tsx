import { t } from '../../i18n/i18n';
import { ObsidianIcon } from './ObsidianIcon';

const PROJECT_URL = 'https://github.com/lee259/oh-my-claudian';
const DOCS_URL = `${PROJECT_URL}#readme`;
const FEEDBACK_URL = `${PROJECT_URL}/issues`;

export type ProjectLinksVariant = 'settings' | 'welcome';

export interface ProjectLinksProps {
  variant: ProjectLinksVariant;
}

export function ProjectLinks({ variant }: ProjectLinksProps) {
  return (
    <div className={`claudian-project-links claudian-project-links--${variant}`}>
      <a
        className="claudian-project-link"
        href={DOCS_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t('common.projectLinks.docs')}
      </a>
      <span className="claudian-project-links-separator" aria-hidden="true">·</span>
      <a
        className="claudian-project-link"
        href={FEEDBACK_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        {t('common.projectLinks.feedback')}
      </a>
      <span className="claudian-project-links-separator" aria-hidden="true">·</span>
      <a
        className="claudian-project-link claudian-project-link--star"
        href={PROJECT_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <ObsidianIcon className="claudian-project-link-icon" icon="star" />
        <span>{t('common.projectLinks.star')}</span>
      </a>
    </div>
  );
}
