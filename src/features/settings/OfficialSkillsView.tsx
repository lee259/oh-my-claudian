import { useEffect, useLayoutEffect, useState } from 'preact/hooks';

import type { ObsidianCliStatus } from '@/core/obsidian/ObsidianCliCheck';
import { bundledCatalog, catalogDigest, checkOfficialCatalog, type OfficialCatalog, officialNames } from '@/core/skills/OfficialSkills';
import { t } from '@/i18n/i18n';
import { type TranslationKey } from '@/i18n/types';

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
  return (
    <details className="claudian-official-skills" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
      <summary>{label('title')}</summary>
      {open && <SkillPanel {...props} />}
    </details>
  );
}

function SkillPanel({ manager, onChanged, checkCli }: Props) {
  const [cli, setCli] = useState<ObsidianCliStatus>();
  const providers = manager.providers();
  const [id, setId] = useState(() => manager.initialProvider());
  const [rows, setRows] = useState<SkillRow[]>([]);
  const [catalog, setCatalog] = useState<OfficialCatalog>(bundledCatalog);
  const [checked, setChecked] = useState(false);
  const [commands, setCommands] = useState<Map<string, string>>();
  const [busy, setBusy] = useState(false);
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
    } catch {
      setMessage(label('failed'));
    } finally {
      window.clearTimeout(timer);
      setProgress('');
      setBusy(false);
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
    <div className="claudian-official-body">
      <div className="claudian-official-toolbar">
        <select className="dropdown" aria-label={label('provider')} value={id} disabled={busy} onChange={event => setId(event.currentTarget.value)}>
          {providers.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
        <a href={source} target="_blank" rel="noopener noreferrer">{checked ? 'GitHub' : label('bundled')} · {catalog.revision.slice(0, 7)}</a>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const next = await checkOfficialCatalog();
          setRows(await manager.list(id));
          setCatalog(next);
          setChecked(true);
          setMessage(label('checked'));
        })}>{label('check')}</button>
      </div>
      <p>{label('scope')} <code>{rows[0]?.root}</code></p>
      {rows.map(row => {
        const action = commands?.has(row.name) && row.status === 'missing' ? null : actionFor(row, catalog, checked);
        const current = row.digest === catalogDigest(catalog, row.name);
        const token = commands?.get(row.name);
        const detail = [
          row.status === 'missing' && (row.users.length || token) ? null : label(row.status),
          row.revision?.slice(0, 7),
          row.users.length ? label('user') : null,
          row.disabled ? label('disabled') : null,
          commands ? token || label('unlisted') : null,
          row.command ? row.command + ' ' + (row.found ? '✓' : label('absent')) : null,
        ].filter(Boolean).join(' · ');
        return (
          <div className="claudian-official-row" key={row.name}>
            <div>
              <a href={source + '/' + row.name} target="_blank" rel="noopener noreferrer">{row.name}</a>
              {row.users.length ? (
                <details className="claudian-official-detail">
                  <summary>{detail}</summary>
                  {row.users.map((path, index) => (
                    <div key={path}>
                      <code>{path}</code> {row.userHashes?.[index] === catalog.hashes.get(row.name)?.['SKILL.md'] ? '=' : '≠'} {catalog.revision.slice(0, 7)}
                    </div>
                  ))}
                </details>
              ) : <div className="claudian-official-detail">{detail}</div>}
              {row.name === 'obsidian-cli' && cli && (
                <div className="claudian-official-detail" role="status">{label(cli)}</div>
              )}
            </div>
            {row.name === 'obsidian-cli' && checkCli && (
              <button type="button" disabled={busy} onClick={() => void run(async () => {
                setCli(undefined);
                setCli(await checkCli(controller.signal));
              })}>{label('verifyCli')}</button>
            )}
            {action && <button type="button" disabled={busy} aria-label={label(action) + ' ' + row.name}
              onClick={() => void run(() => install([row]))}>{label(action)}</button>}
            {!action && current && !row.disabled && <span className="claudian-official-ok">✓</span>}
          </div>
        );
      })}
      <div className="claudian-official-toolbar">
        <button type="button" disabled={busy || !recommended.length} onClick={() => void run(() => install(recommended))}>
          {label('recommended')} ({recommended.length})
        </button>
        <button type="button" disabled={busy || !active} onClick={() => void run(async () => {
          setCommands(undefined);
          const visible = await manager.discover(id, controller.signal);
          if (visible === null) setMessage(label('session'));
          else setCommands(visible);
          setRows(await manager.list(id));
        })}>{label('runtime')}</button>
      </div>
      <p>{label('hint')}</p>
      {!active && <p>{label('active')}</p>}
      <div role="status" aria-live="polite">{progress || message}</div>
    </div>
  );
}
