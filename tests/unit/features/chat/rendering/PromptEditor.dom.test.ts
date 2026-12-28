/** @jest-environment jsdom */

import { getByRole } from '@testing-library/dom';
import { Menu } from 'obsidian';

import { renderPromptActions } from '@/features/chat/rendering/PromptEditor';

it('keeps the original message and draft intact, cancels and sends only edited input', () => {
  const row = document.createElement('div');
  document.body.appendChild(row);
  const draft = document.createElement('textarea');
  draft.value = 'Unsent draft';
  document.body.appendChild(draft);
  const message = { id: 'm', role: 'user' as const, content: 'First', timestamp: 1 };
  row.createDiv({ cls: 'claudian-message-content', text: message.content });
  const onEdit = jest.fn();
  const navigate = jest.fn();
  renderPromptActions(row, 'First', { editable: true, edit: onEdit, navigate, versions: ['a', 'b'], current: 'b' });
  getByRole(row, 'button', { name: 'Previous branch' }).click();
  expect(navigate).toHaveBeenCalledWith('a');
  const edit = getByRole(row, 'button', { name: 'Edit' });
  edit.click();
  expect(row.querySelector('textarea')).toBeNull();
  expect(onEdit).toHaveBeenCalledWith('First');
  expect(draft.value).toBe('Unsent draft');
});

it('loads cold previews only when opening the version menu', async () => {
  const row = document.createElement('div');
  document.body.append(row);
  const preview = jest.fn(async (id: string) => 'Prompt ' + id);
  renderPromptActions(row, 'First', {
    editable: true, edit: jest.fn(), navigate: jest.fn(), versions: ['a', 'b'], current: 'b', preview,
  });
  expect(preview).not.toHaveBeenCalled();
  getByRole(row, 'button', { name: '2/2' }).click();
  await new Promise(resolve => setTimeout(resolve, 0));
  const menu = ((Menu as unknown as { instances: unknown }).instances as { items: { title: string }[] }[]).at(-1);
  expect(menu?.items.map(item => item.title)).toEqual(['1 · Prompt a', '2 · Prompt b']);
});

it('locks the picker immediately and stages feedback only for slow previews', async () => {
  jest.useFakeTimers();
  const row = document.createElement('div');
  document.body.append(row);
  try {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    renderPromptActions(row, 'First', {
      editable: false, edit: jest.fn(), navigate: jest.fn(), versions: ['a', 'b'], current: 'b',
      preview: async () => { await pending; return 'First'; },
    });
    const picker = getByRole<HTMLButtonElement>(row, 'button', { name: '2/2' });
    picker.click();
    expect(picker.disabled).toBe(true);
    await jest.advanceTimersByTimeAsync(999);
    expect(row.querySelector('[role="status"]')).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(getByRole(row, 'status').textContent).toBe('');
    await jest.advanceTimersByTimeAsync(2000);
    expect(getByRole(row, 'status').textContent).toBe('Loading');
    finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(row.querySelector('[role="status"]')).toBeNull();
    expect(getByRole(row, 'button', { name: '2/2' })).toBe(picker);
    expect(picker.disabled).toBe(false);
  } finally {
    row.remove();
    jest.useRealTimers();
  }
});
