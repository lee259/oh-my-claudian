/** @jest-environment jsdom */

import { fireEvent, waitFor, within } from '@testing-library/dom';
import { h, render } from 'preact';

import { bundledCatalog, catalogDigest, officialNames, OfficialSkillRecoveryError } from '@/core/skills/OfficialSkills';
import { actionFor, type OfficialSkillManager, type SkillRow } from '@/features/settings/OfficialSkillManager';
import { OfficialSkillsView } from '@/features/settings/OfficialSkillsView';

it('requires an explicit update check and protects disabled or modified packages', () => {
  const row: SkillRow = {
    name: 'knap', status: 'managed', root: '.agents/skills', users: [], disabled: false, digest: 'older',
  };
  expect(actionFor(row, bundledCatalog, false)).toBeNull();
  expect(actionFor(row, bundledCatalog, true)).toBe('update');
  expect(actionFor({ ...row, disabled: true }, bundledCatalog, true)).toBeNull();
  expect(actionFor({ ...row, status: 'modified' }, bundledCatalog, true)).toBeNull();
  expect(actionFor({ ...row, digest: catalogDigest(bundledCatalog, 'knap') }, bundledCatalog, true)).toBeNull();
});

it('opens lazily and recommends only missing, enabled skills outside user and runtime catalogs', async () => {
  const container = document.body.appendChild(document.createElement('div'));
  const rows: SkillRow[] = officialNames.map(name => ({
    name, status: 'missing', digest: null, root: '.agents/skills',
    users: name === 'obsidian-bases' ? ['/home/skills/obsidian-bases/SKILL.md'] : [],
    disabled: name === 'obsidian-cli',
  }));
  const list = jest.fn(async () => rows);
  const install = jest.fn(async () => {});
  const discover = jest.fn(async () => new Map([['json-canvas', '$json-canvas']]));
  const manager = {
    providers: () => [{ id: 'codex', label: 'Codex' }], activeProvider: () => 'codex',
    initialProvider: () => 'codex', list, install, discover,
  } as unknown as OfficialSkillManager;
  const onChanged = jest.fn(async () => {});
  try {
    render(h(OfficialSkillsView, { manager, onChanged }), container);
    expect(list).not.toHaveBeenCalled();
    fireEvent.click(container.querySelector('summary')!);
    const ui = within(container);
    const recommended = await ui.findByText('Install recommended (2)');
    const first = ui.getByText('obsidian-markdown');
    expect(recommended.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(ui.getByText('Markdown notes and wikilinks')).toBeTruthy();
    expect(ui.getByText('obsidian-bases').closest('details')?.open).toBe(false);
    expect(ui.getByRole('status').compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(discover).not.toHaveBeenCalled();
    fireEvent.click(ui.getByText('Check visibility'));
    const button = await ui.findByText<HTMLButtonElement>('Install recommended (1)');
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith('codex', rows[0], bundledCatalog);

    const backup = '.claudian/official-skills/obsidian-markdown-backup';
    install.mockRejectedValueOnce(new OfficialSkillRecoveryError(backup, new Error('private'), new Error('busy')));
    const retry = await ui.findByText<HTMLButtonElement>('Install recommended (2)');
    await waitFor(() => expect(retry.disabled).toBe(false));
    fireEvent.click(retry);
    await waitFor(() => expect(install).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(ui.getByRole('status').textContent).toContain(backup));
    expect(ui.getByRole('status').textContent).not.toContain('private');
  } finally { render(null, container); container.remove(); }
});
