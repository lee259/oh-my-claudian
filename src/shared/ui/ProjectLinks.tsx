import { t } from '../../i18n/i18n';

const PROJECT_URL = 'https://github.com/lee259/oh-my-claudian';
const DOCS_URL = `${PROJECT_URL}#readme`;

export type ProjectLinksVariant = 'settings' | 'welcome';

export interface ProjectLinksProps {
  variant: ProjectLinksVariant;
}

export function ProjectLinks({ variant }: ProjectLinksProps) {
  return (
    <div className={`claudian-project-links claudian-project-links--${variant}`}>
      <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
        {t('common.projectLinks.docs')}
      </a>
      <span aria-hidden="true">·</span>
      <a href={PROJECT_URL} target="_blank" rel="noopener noreferrer">
        {t('common.projectLinks.github')}
      </a>
      <span aria-hidden="true">·</span>
      <a href={PROJECT_URL} target="_blank" rel="noopener noreferrer">
        {t('common.projectLinks.star')}
      </a>
    </div>
  );
}
