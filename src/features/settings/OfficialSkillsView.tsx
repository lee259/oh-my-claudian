import { useEffect, useLayoutEffect, useState } from 'preact/hooks';

import type { ObsidianCliStatus } from '@/core/obsidian/ObsidianCliCheck';
import { bundledCatalog, catalogDigest, checkOfficialCatalog, type OfficialCatalog, officialNames, OfficialSkillRecoveryError, type SkillName } from '@/core/skills/OfficialSkills';
import { t } from '@/i18n/i18n';
import { type TranslationKey } from '@/i18n/types';
import { SkillSourceHeader } from '@/shared/settings/SkillSourceHeader';
import { ObsidianIcon } from '@/shared/ui/ObsidianIcon';

import { actionFor, type OfficialSkillManager, type SkillRow } from './OfficialSkillManager';

interface Props {
  manager: OfficialSkillManager;
  checkCli?: (signal: AbortSignal) => Promise<ObsidianCliStatus>;
  onChanged: (id: string) => Promise<void>;
}

type Key = Extract<TranslationKey, `settings.officialSkills.${string}`> extends `settings.officialSkills.${infer K}` ? K : never;
const label = (key: Key) => t(`settings.officialSkills.${key}`);

export function OfficialSkillsView(props: Props) {
  const [open, setOpen] = useState(false);
  const [provider, setProvider] = useState<string>();
  return (
    <details className="claudian-official-skills" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
      <SkillSourceHeader title={label('title')} icon="package" />
      {open && <SkillPanel {...props} provider={provider} remember={setProvider} />}
    </details>
  );
}

function SkillPanel({ manager, onChanged, checkCli, provider, remember }: Props & {
  provider?: string;
  remember: (id: string) => void;
}) {
  const [cli, setCli] = useState<ObsidianCliStatus>();
  const providers = manager.providers();
  const [id, setId] = useState(() => provider ?? manager.initialProvider());
  const [rows, setRows] = useState<SkillRow[]>([]);
  const [catalog, setCatalog] = useState<OfficialCatalog>(bundledCatalog);
  const [checked, setChecked] = useState(false);
  const [commands, setCommands] = useState<Map<string, string>>();
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState<SkillName>();
  const [progress, setProgress] = useState('');
  const [message, setMessage] = useState('');
  const [controller] = useState(() => new AbortController());

  const run = async (operation: () => Promise<void>) => {
    if (busy || controller.signal.aborted) return;
    setBusy(true);
    setMessage('');
    const timer = window.setTimeout(() => setProgress(label('working')), 250);
    try {
      await operation();
    } catch (error) {
      setMessage(error instanceof OfficialSkillRecoveryError
        ? t('settings.officialSkills.recovery', { path: error.backupPath })
        : label('failed'));
    } finally {
      window.clearTimeout(timer);
      setProgress('');
      setBusy(false);
      setInstalling(undefined);
    }
  };

  useEffect(() => {
    const lifetime = controller;
    return () => lifetime.abort();
  }, []);

  useLayoutEffect(() => {
    if (!id) return;
    setCommands(undefined);
    setRows([]);
    void run(async () => setRows(await manager.list(id)));
  }, [id]);

  const install = async (items: SkillRow[]) => {
    let completed = 0;
    try {
      for (const item of items) {
        setInstalling(item.name);
        await manager.install(id, item, catalog);
        completed++;
      }
    } finally {
      if (completed) {
        setCommands(undefined);
        try {
          await onChanged(id);
          setMessage(label('saved'));
        } catch {
          setMessage(t('settings.agentSkills.savedRefreshFailed'));
        }
      }
      setRows(await manager.list(id));
    }
  };

  const recommended = rows.filter(row => officialNames.indexOf(row.name) < 4
    && actionFor(row, catalog, checked) === 'install' && !commands?.has(row.name));
  const active = manager.activeProvider() === id;
  const source = 'https://github.com/obsidianmd/obsidian-skills/tree/' + catalog.revision + '/plugins/obsidian/skills';
  return (
    <div className="claudian-official-body" aria-busy={busy}>
      <div className="claudian-official-toolbar">
        <select className="dropdown" aria-label={label('provider')} value={id} disabled={busy}
          onChange={event => {
            setId(event.currentTarget.value);
            remember(event.currentTarget.value);
          }}>
          {providers.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const next = await checkOfficialCatalog();
          setRows(await manager.list(id));
          setCatalog(next);
          setChecked(true);
          setMessage(label('checked'));
        })}><ObsidianIcon icon="refresh-cw" />{label('check')}</button>
        {active && <button type="button" disabled={busy} onClick={() => void run(async () => {
          setCommands(undefined);
          const visible = await manager.discover(id, controller.signal);
          if (visible === null) setMessage(label('session'));
          else setCommands(visible);
          setRows(await manager.list(id));
        })}><ObsidianIcon icon="scan-eye" />{label('runtime')}</button>}
        {recommended.length > 0 && (
          <button type="button" className="claudian-official-recommended" disabled={busy}
            onClick={() => void run(() => install(recommended))}>
            <ObsidianIcon icon="download" />{label('recommended')} ({recommended.length})
          </button>
        )}
      </div>
      <div className="claudian-official-meta">
        <span>{label('scope')} <code>{rows[0]?.root}</code></span>
        <a href={source} target="_blank" rel="noopener noreferrer">
          {checked ? 'GitHub' : label('bundled')} · {catalog.revision.slice(0, 7)}
        </a>
      </div>
      <div className="claudian-official-feedback" role="status" aria-live="polite">
        {progress && <ObsidianIcon icon="loader" />}
        {progress ? [progress, installing].filter(Boolean).join(' ') : message}
      </div>
      <div className="claudian-official-list">
        {rows.map(row => {
          const token = commands?.get(row.name);
          const action = token && row.status === 'missing' ? null : actionFor(row, catalog, checked);
          const current = row.digest === catalogDigest(catalog, row.name);
          const status = action === 'install' || action === 'update' ? null : row.disabled ? label('disabled')
            : row.status !== 'missing' ? label(row.status)
            : row.users.length ? label('user') : token ?? label('missing');
          const missingTool = row.command && !row.found;
          return (
            <div className="claudian-official-row" key={id + '/' + row.name}>
              <details className="claudian-official-detail">
                <summary>
                  <ObsidianIcon icon="chevron-right" />
                  <span className="claudian-official-info">
                    <strong>{row.name}</strong>
                    <span>{label(row.name)}</span>
                    {commands && token !== status && <code>{token || label('unlisted')}</code>}
                    {missingTool && <span className="claudian-official-warning">{row.command} {label('absent')}</span>}
                  </span>
                </summary>
                <div className="claudian-official-extra">
                  <a href={source + '/' + row.name} target="_blank" rel="noopener noreferrer">
                    GitHub <ObsidianIcon icon="external-link" />
                  </a>
                  {row.revision && <code>{row.revision.slice(0, 7)}</code>}
                  {row.command && row.found && <span>PATH · {row.command} ✓</span>}
                  {row.users.map((path, index) => (
                    <div key={path}>{label('user')} · <code>{path}</code> {row.userHashes?.[index] === catalog.hashes.get(row.name)?.['SKILL.md'] ? '=' : '≠'} {catalog.revision.slice(0, 7)}</div>
                  ))}
                </div>
              </details>
              <div className="claudian-official-actions">
                {row.name === 'obsidian-cli' && checkCli && (
                  <button type="button" disabled={busy} onClick={() => void run(async () => {
                    setCli(undefined);
                    setCli(await checkCli(controller.signal));
                  })}>{label('verifyCli')}</button>
                )}
                {status && <span className={current && !row.disabled ? 'claudian-official-ok' : ''}>
                  {current && !row.disabled && <ObsidianIcon icon="check" />}{status}
                </span>}
                {action && <button type="button" className="claudian-official-install" disabled={busy} aria-label={label(action) + ' ' + row.name}
                  onClick={() => void run(() => install([row]))}>{label(action)}</button>}
              </div>
              {row.name === 'obsidian-cli' && cli && (
                <div className="claudian-official-check" role="status">{label(cli)}</div>
              )}
            </div>
          );
        })}
      </div>
      <div className="claudian-official-meta">
        {!active && <span>{label('active')}</span>}
        <span>{label('hint')}</span>
      </div>
    </div>
  );
}
