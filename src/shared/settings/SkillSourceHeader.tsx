import { t } from '@/i18n/i18n';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

export function SkillSourceHeader({ title, icon }: { title: string; icon: string }) {
  return (
    <summary className="claudian-skill-source-header">
      <span className="claudian-skill-source-back"><ObsidianIcon icon="arrow-left" />{t('chat.header.back')}</span>
      <ObsidianIcon className="claudian-skill-source-icon" icon={icon} />
      <span>{title}</span>
      <ObsidianIcon className="claudian-skill-source-chevron" icon="chevron-right" />
    </summary>
  );
}
